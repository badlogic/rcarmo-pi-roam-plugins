// Server facet for `rcarmo.flint`: serves `FlintService` across local and remote `pi-env` machines,
// maintaining a 90s-lingering `WorkspaceSearchPool` (`openFileSearch` in-RAM fuzzy index), enforcing
// `placeReachNow` RBAC (`Use` required to save; `Read` receives `writable: false`), and guarding saves
// with SHA-256 optimistic concurrency.

import {
	allow,
	appendedPath,
	type Caller,
	type Context,
	type Ctx,
	constant,
	defineFacet,
	deny,
	forbidden,
	idOf,
	invalid,
	isFullPath,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	ThingsList,
	type Watchable,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Things } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	type MachineHost,
	type MachineKeep,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { PlaceFoldersOf, placeReachNow, reachablePath } from "@earendil-works/pi-roam/v1/server/files";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { WorkspaceSearchPool } from "../../shared/workspace-finder/file-search.ts";
import {
	FLINT_MAX_BYTES,
	FLINT_MAX_IMAGE_BYTES,
	FlintAttachmentFolderPreference,
	FlintAutosavePreference,
	FlintDefaultModePreference,
	FlintFontSizePreference,
	FlintLineWrapPreference,
	FlintPanePreference,
	FlintProseFontPreference,
	FlintReadableLinePreference,
	FlintService,
	FlintVimPreference,
	FlintWikilinksPreference,
	inferMarkdownImageMime,
} from "./contract.ts";
import { computeContentSha256, decodeEditableUtf8, readFlintSnapshot } from "./file-ops.ts";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

async function resolveDefaultMachineInWorkspace(
	workspace: WorkspaceId,
	callCtx: Ctx<PiRoamPrincipal>,
): Promise<MachineId | undefined> {
	for (const ws of [workspace, PI_WORKSPACE]) {
		try {
			const listRef = await callCtx.get(ThingsList, { workspace: ws, kind: Machine.name, from: "" });
			const listed = await valueOnce(listRef.list, callCtx);
			for (const row of listed.rows) {
				const machineId = idOf(Machine, row);
				if (machineId) return machineId;
			}
		} catch {
			// Try fallback workspace.
		}
	}
	return undefined;
}

async function connectMachineInWorkspace(
	things: Reference<typeof Things>,
	keep: MachineKeep,
	workspace: WorkspaceId,
	machine: MachineId,
	ctx: Context,
): Promise<MachineHost> {
	const host = await reachMachine(things, keep, workspace, machine, ctx);
	if (!host) {
		throw invalid("args", `rcarmo.flint: machine ${machine} cannot be reached in workspace ${workspace}`);
	}
	return host;
}

async function resolveWorkspaceRootFolder(
	workspace: WorkspaceId,
	machine: MachineId,
	explicitFolder: string | undefined,
	machineHost: MachineHost,
	callCtx: Ctx<PiRoamPrincipal>,
): Promise<string> {
	if (explicitFolder?.trim()) {
		return explicitFolder.trim();
	}
	try {
		const placeRef = await callCtx.get(PlaceFoldersOf, { workspace, machine });
		const folders = await valueOnce(placeRef.folders, callCtx);
		if (folders.length > 0 && folders[0]) {
			return folders[0];
		}
	} catch {
		// Fall back to machine home.
	}
	return machineHost.home;
}

function expandPathAgainstRoot(rawPath: string, rootFolder: string, homeFolder: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homeFolder;
	if (trimmed.startsWith("~/")) return `${homeFolder.replace(/\/+$/, "")}/${trimmed.slice(2)}`;
	if (isFullPath(trimmed)) return trimmed;
	return appendedPath(rootFolder, trimmed) ?? `${rootFolder.replace(/\/+$/, "")}/${trimmed}`;
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [
		FlintPanePreference,
		FlintVimPreference,
		FlintFontSizePreference,
		FlintProseFontPreference,
		FlintDefaultModePreference,
		FlintAutosavePreference,
		FlintLineWrapPreference,
		FlintReadableLinePreference,
		FlintWikilinksPreference,
		FlintAttachmentFolderPreference,
	]);

	const searchPool = new WorkspaceSearchPool();
	// One guard across clients of this service, keyed by canonical machine and path.
	const saving = new Set<string>();

	host.serve(
		FlintService,
		(_params, _principal, _admitted, svcSelf) => {
			const things = svcSelf.get(Things, {});
			const keep = svcSelf.registry(MachineConnections);

			const resolveMachineAndReach = async (
				workspace: WorkspaceId,
				explicitMachine: MachineId | undefined,
				caller: Caller,
				callCtx: Ctx<PiRoamPrincipal>,
			) => {
				const machine = explicitMachine ?? (await resolveDefaultMachineInWorkspace(workspace, callCtx));
				if (!machine) {
					throw invalid("args", "rcarmo.flint: no reachable machine found for this workspace.");
				}
				const reach = await placeReachNow(things, { workspace, machine }, caller, callCtx);
				if (reach.kind === "none") {
					throw forbidden(reach.denial.text, { message: reach.denial.message });
				}
				const machineHost = await connectMachineInWorkspace(things, keep.value, workspace, machine, callCtx);
				return { machine, reach, machineHost };
			};

			const resolveVaultPath = async (
				workspace: WorkspaceId,
				explicitMachine: MachineId | undefined,
				folder: string | undefined,
				path: string,
				caller: Caller,
				callCtx: Ctx<PiRoamPrincipal>,
			) => {
				const { machine, reach, machineHost } = await resolveMachineAndReach(
					workspace,
					explicitMachine,
					caller,
					callCtx,
				);
				const rootFolder =
					isFullPath(path.trim()) && !path.trim().startsWith("~")
						? machineHost.home
						: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
				const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
				const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);
				return { machine, reach, machineHost, rootFolder, resolvedPath };
			};

			const requireUse = (reach: { kind: string }) => {
				if (reach.kind !== "use") throw forbidden("rcarmo.flint: machine Use access is required to write files.");
			};

			return {
				findFiles: async ({ workspace, machine: explicitMachine, folder, query, limit }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);

					const rootFolder = await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);

					const found = await searchPool.searchWorkspace({
						host: machineHost,
						reach,
						workspace,
						rootFolder,
						query,
						...(limit !== undefined ? { limit } : {}),
						context: callCtx,
					});

					return { machine, ...found };
				},

				readNote: async ({ workspace, machine: explicitMachine, folder, path }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);

					const rootFolder =
						isFullPath(path.trim()) && !path.trim().startsWith("~")
							? machineHost.home
							: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);

					const snapshot = await readFlintSnapshot(machineHost.env, resolvedPath, callCtx);
					if (!snapshot) throw invalid("args", `File not found: "${resolvedPath}".`);
					let content: string;
					try {
						content = decodeEditableUtf8(snapshot.bytes);
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}

					return {
						machine,
						path: resolvedPath,
						content,
						size: snapshot.bytes.byteLength,
						mtimeMs: snapshot.mtimeMs,
						sha256: computeContentSha256(snapshot.bytes),
						writable: reach.kind === "use",
					};
				},

				resolveTarget: async ({ workspace, machine: explicitMachine, folder, path }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);
					const rootFolder =
						isFullPath(path.trim()) && !path.trim().startsWith("~")
							? machineHost.home
							: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);

					const infoRes = await machineHost.env.fileInfo(resolvedPath, callCtx);
					if (!infoRes.ok) {
						if (infoRes.error.code === "not_found") {
							return { machine, resolvedPath, kind: "missing" as const };
						}
						throw invalid("args", `Cannot inspect "${resolvedPath}": ${infoRes.error.message}`);
					}
					if (infoRes.value.kind === "symlink") return { machine, resolvedPath, kind: "missing" as const };
					return {
						machine,
						resolvedPath,
						kind: infoRes.value.kind === "directory" ? ("directory" as const) : ("file" as const),
					};
				},

				readAsset: async ({ workspace, machine: explicitMachine, folder, path }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);
					const rootFolder =
						isFullPath(path.trim()) && !path.trim().startsWith("~")
							? machineHost.home
							: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);

					const mime = inferMarkdownImageMime(resolvedPath);
					if (!mime) {
						throw invalid("args", `Unsupported image extension for "${resolvedPath}".`);
					}

					const readerRes = await machineHost.env.openBinaryReader(resolvedPath, { noFollow: true }, callCtx);
					if (!readerRes.ok) {
						throw invalid("args", `Cannot open image "${resolvedPath}": ${readerRes.error.message}`);
					}
					const reader = readerRes.value;
					try {
						const infoRes = await reader.info(callCtx);
						if (!infoRes.ok) {
							throw invalid("args", `Cannot stat image "${resolvedPath}": ${infoRes.error.message}`);
						}
						const size = infoRes.value.size;
						if (size > FLINT_MAX_IMAGE_BYTES) {
							throw invalid("args", `Image "${resolvedPath}" (${size} bytes) exceeds 16 MiB image limit.`);
						}
						const chunks: Uint8Array[] = [];
						let offset = 0;
						while (offset < size) {
							const want = Math.min(256 * 1024, size - offset);
							const chunkRes = await reader.read(offset, want, callCtx);
							if (!chunkRes.ok) {
								throw invalid("args", `Failed reading image "${resolvedPath}": ${chunkRes.error.message}`);
							}
							if (chunkRes.value.byteLength === 0) break;
							chunks.push(chunkRes.value);
							offset += chunkRes.value.byteLength;
						}
						const merged = new Uint8Array(offset);
						let ptr = 0;
						for (const chunk of chunks) {
							merged.set(chunk, ptr);
							ptr += chunk.byteLength;
						}
						if (offset !== size)
							throw invalid("args", `Image "${resolvedPath}" changed while reading. Try again.`);
						return {
							machine,
							path: resolvedPath,
							mime,
							size: merged.byteLength,
							base64: Buffer.from(merged).toString("base64"),
						};
					} finally {
						await reader.close(callCtx).catch(() => {});
					}
				},

				saveNote: async ({ workspace, machine, path, content, expectedSha256 }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { reach, machineHost } = await resolveMachineAndReach(workspace, machine, caller, callCtx);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, path, callCtx);

					if (reach.kind !== "use") {
						throw forbidden("rcarmo.flint: machine Use access is required to save files.");
					}

					const encoded = new TextEncoder().encode(content);
					if (encoded.byteLength > FLINT_MAX_BYTES)
						throw invalid("args", "File exceeds the 4 MiB note size limit.");
					const key = `${machineHost.env.id}\0${resolvedPath}`;
					if (saving.has(key)) throw invalid("args", "A save is already in progress for this file. Try again.");
					saving.add(key);
					try {
						const current = await readFlintSnapshot(machineHost.env, resolvedPath, callCtx);
						if (!current) throw invalid("args", "The file was removed. The draft was not saved.");
						const currentSha256 = computeContentSha256(current.bytes);
						if (currentSha256 !== expectedSha256) {
							let remoteContent: string;
							try {
								remoteContent = decodeEditableUtf8(current.bytes);
							} catch {
								throw invalid(
									"args",
									"The file changed and is no longer editable UTF-8. The draft was not saved.",
								);
							}
							return {
								ok: false as const,
								conflict: true as const,
								error: "File changed on disk since it was opened.",
								remoteContent,
								remoteMtimeMs: current.mtimeMs,
								remoteSha256: currentSha256,
							};
						}

						// Environment writes have no compare-and-swap against processes outside this service.
						const writeRes = await machineHost.env.writeFile(resolvedPath, encoded, callCtx);
						if (!writeRes.ok) {
							throw invalid("args", `Failed to save "${resolvedPath}": ${writeRes.error.message}`);
						}

						const afterInfo = await machineHost.env.fileInfo(resolvedPath, callCtx);
						return {
							ok: true as const,
							path: resolvedPath,
							size: encoded.byteLength,
							mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now(),
							sha256: computeContentSha256(encoded),
						};
					} finally {
						saving.delete(key);
					}
				},

				resolveWikilink: async ({ workspace, machine: explicitMachine, folder, note }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);
					const rootFolder = await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const clean = note.trim().replace(/^\/+/, "");
					const withExt = /\.(?:md|markdown|mdx|mdown|mkd|png|jpe?g|gif|webp|svg|avif|bmp|ico|pdf)$/i.test(clean)
						? clean
						: `${clean}.md`;
					// Exact vault-relative path first, then Obsidian's shortest-path basename search.
					for (const candidate of [...new Set([withExt, `${clean}.md`, clean])]) {
						const candidatePath = expandPathAgainstRoot(candidate, rootFolder, machineHost.home);
						const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);
						const info = await machineHost.env.fileInfo(resolvedPath, callCtx);
						if (info.ok && info.value.kind !== "symlink") {
							return {
								machine,
								resolvedPath,
								kind: info.value.kind === "directory" ? ("directory" as const) : ("file" as const),
							};
						}
					}
					const base = withExt.split("/").at(-1)!.toLowerCase();
					const found = await searchPool.searchWorkspace({
						host: machineHost,
						reach,
						workspace,
						rootFolder,
						query: base.replace(/\.md$/i, ""),
						limit: 50,
						context: callCtx,
					});
					const items = (found as { items?: readonly { path: string }[] }).items ?? [];
					const exact = items
						.map((item) => item.path)
						.filter((path) => path.split("/").at(-1)?.toLowerCase() === base)
						.sort((a, b) => a.length - b.length);
					if (exact[0]) return { machine, resolvedPath: exact[0], kind: "file" as const };
					// Fuzzy search is capped at 50: walk (bounded) for an exact basename before
					// reporting the note missing and offering to create a duplicate.
					{
						const root = await reachablePath(machineHost, reach, workspace, rootFolder, callCtx);
						const queue: string[] = [root];
						let dirs = 0;
						let entriesSeen = 0;
						const matches: string[] = [];
						while (queue.length > 0 && dirs < 2000 && entriesSeen < 20000) {
							const dir = queue.shift()!;
							dirs++;
							const listed = await machineHost.env.listDir(dir, callCtx);
							if (!listed.ok) continue;
							for (const entry of listed.value) {
								entriesSeen++;
								if (entry.name.startsWith(".") || entry.kind === "symlink") continue;
								const child = `${dir.replace(/\/+$/, "")}/${entry.name}`;
								if (entry.kind === "directory") queue.push(child);
								else if (entry.name.toLowerCase() === base) matches.push(child);
							}
						}
						matches.sort((a, b) => a.length - b.length);
						if (matches[0]) return { machine, resolvedPath: matches[0], kind: "file" as const };
					}
					const candidatePath = expandPathAgainstRoot(withExt, rootFolder, machineHost.home);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);
					return { machine, resolvedPath, kind: "missing" as const };
				},

				writeAsset: async ({ workspace, machine, path, base64, overwrite }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { reach, machineHost } = await resolveMachineAndReach(workspace, machine, caller, callCtx);
					requireUse(reach);
					if (!inferMarkdownImageMime(path)) throw invalid("args", `Unsupported image extension for "${path}".`);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, path, callCtx);
					const bytes = Buffer.from(base64, "base64");
					if (bytes.byteLength === 0 || bytes.byteLength > FLINT_MAX_IMAGE_BYTES)
						throw invalid("args", "Image is empty or exceeds the 16 MiB limit.");
					const key = `${machineHost.env.id}\0${resolvedPath}`;
					if (saving.has(key)) throw invalid("args", "A write is already in progress for this file. Try again.");
					saving.add(key);
					try {
						const existing = await machineHost.env.fileInfo(resolvedPath, callCtx);
						if (existing.ok && !overwrite)
							throw invalid("args", `"${resolvedPath}" already exists. Refusing to overwrite it.`);
						const parent = resolvedPath.slice(0, resolvedPath.lastIndexOf("/")) || "/";
						await machineHost.env.createDir(parent, { recursive: true }, callCtx).catch(() => {});
						const recheck = await machineHost.env.fileInfo(resolvedPath, callCtx);
						if (recheck.ok && !overwrite)
							throw invalid("args", `"${resolvedPath}" already exists. Refusing to overwrite it.`);
						const writeRes = await machineHost.env.writeFile(resolvedPath, bytes, callCtx);
						if (!writeRes.ok)
							throw invalid("args", `Failed to write "${resolvedPath}": ${writeRes.error.message}`);
						return { path: resolvedPath, size: bytes.byteLength, sha256: computeContentSha256(bytes) };
					} finally {
						saving.delete(key);
					}
				},

				createNote: async ({ workspace, machine: explicitMachine, folder, path, content }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost, resolvedPath } = await resolveVaultPath(
						workspace,
						explicitMachine,
						folder,
						path,
						caller,
						callCtx,
					);
					requireUse(reach);
					if (!/\.(?:md|markdown|mdx|mdown|mkd)$/i.test(resolvedPath))
						throw invalid("args", "Flint only creates Markdown notes.");
					const text = content ?? "";
					const encoded = new TextEncoder().encode(text);
					if (encoded.byteLength > FLINT_MAX_BYTES) throw invalid("args", "Note exceeds the 4 MiB limit.");
					const key = `${machineHost.env.id}\0${resolvedPath}`;
					if (saving.has(key)) throw invalid("args", "A write is already in progress for this file. Try again.");
					saving.add(key);
					try {
						const existing = await machineHost.env.fileInfo(resolvedPath, callCtx);
						if (existing.ok) throw invalid("args", `"${resolvedPath}" already exists.`);
						const parent = resolvedPath.slice(0, resolvedPath.lastIndexOf("/")) || "/";
						await machineHost.env.createDir(parent, { recursive: true }, callCtx).catch(() => {});
						const recheck = await machineHost.env.fileInfo(resolvedPath, callCtx);
						if (recheck.ok) throw invalid("args", `"${resolvedPath}" already exists.`);
						const writeRes = await machineHost.env.writeFile(resolvedPath, encoded, callCtx);
						if (!writeRes.ok)
							throw invalid("args", `Failed to create "${resolvedPath}": ${writeRes.error.message}`);
						const afterInfo = await machineHost.env.fileInfo(resolvedPath, callCtx);
						return {
							machine,
							path: resolvedPath,
							content: text,
							size: encoded.byteLength,
							mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now(),
							sha256: computeContentSha256(encoded),
							writable: true,
						};
					} finally {
						saving.delete(key);
					}
				},

				listFolder: async ({ workspace, machine: explicitMachine, folder, path }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, machineHost, resolvedPath } = await resolveVaultPath(
						workspace,
						explicitMachine,
						folder,
						path || ".",
						caller,
						callCtx,
					);
					const listed = await machineHost.env.listDir(resolvedPath, callCtx);
					if (!listed.ok) throw invalid("args", `Cannot list "${resolvedPath}": ${listed.error.message}`);
					const entries = listed.value
						.filter((entry) => !entry.name.startsWith(".") && entry.kind !== "symlink")
						.map((entry) => ({
							name: entry.name,
							path: `${resolvedPath.replace(/\/+$/, "")}/${entry.name}`,
							kind: entry.kind === "directory" ? ("directory" as const) : ("file" as const),
						}))
						.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1))
						.slice(0, 2000);
					return { machine, path: resolvedPath, entries };
				},

				searchNotes: async ({ workspace, machine: explicitMachine, folder, query, limit }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost } = await resolveMachineAndReach(
						workspace,
						explicitMachine,
						caller,
						callCtx,
					);
					const rootFolder = await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const root = await reachablePath(machineHost, reach, workspace, rootFolder, callCtx);
					const maxHits = limit ?? 100;
					const needle = query.toLowerCase();
					const hits: { path: string; line: number; snippet: string }[] = [];
					let truncated = false;
					let filesScanned = 0;
					let bytesScanned = 0;
					const deadline = Date.now() + 10_000;
					const queue: string[] = [root];
					while (
						queue.length > 0 &&
						hits.length < maxHits &&
						filesScanned < 4000 &&
						bytesScanned < 64 * 1024 * 1024 &&
						Date.now() < deadline
					) {
						const dir = queue.shift()!;
						const listed = await machineHost.env.listDir(dir, callCtx);
						if (!listed.ok) continue;
						for (const entry of listed.value) {
							if (filesScanned >= 4000 || bytesScanned >= 64 * 1024 * 1024 || Date.now() >= deadline) {
								truncated = true;
								break;
							}
							if (entry.name.startsWith(".") || entry.kind === "symlink") continue;
							const child = `${dir.replace(/\/+$/, "")}/${entry.name}`;
							if (entry.kind === "directory") {
								if (queue.length < 2000) queue.push(child);
								else truncated = true;
								continue;
							}
							if (!/\.(?:md|markdown|mdx)$/i.test(entry.name) || entry.size > FLINT_MAX_BYTES) continue;
							filesScanned++;
							bytesScanned += entry.size;
							const snapshot = await readFlintSnapshot(machineHost.env, child, callCtx).catch(() => undefined);
							if (!snapshot) continue;
							let text: string;
							try {
								text = decodeEditableUtf8(snapshot.bytes);
							} catch {
								continue;
							}
							const lines = text.split(/\r\n|\r|\n/);
							for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
								if (lines[i]!.toLowerCase().includes(needle)) {
									hits.push({ path: child, line: i + 1, snippet: lines[i]!.trim().slice(0, 240) });
								}
							}
							if (hits.length >= maxHits) truncated = true;
						}
					}
					if (
						queue.length > 0 ||
						filesScanned >= 4000 ||
						bytesScanned >= 64 * 1024 * 1024 ||
						Date.now() >= deadline
					)
						truncated = true;
					return { machine, hits, truncated };
				},
			};
		},
		{
			admit: (_params, principal) =>
				principal !== undefined ? constant(allow({})) : constant(deny("rcarmo.flint: authentication required")),
		},
	);
});
