// Server facet for `rcarmo.flint`: serves `FlintService` across local and remote `pi-env` machines,
// maintaining a 90s-lingering `WorkspaceSearchPool` (`openFileSearch` in-RAM fuzzy index), enforcing
// `placeReachNow` RBAC (`Use` required to save; `Read` receives `writable: false`), and guarding saves
// with SHA-256 optimistic concurrency.

import {
	allow,
	appendedPath,
	BACKGROUND_CONTEXT,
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
	FlintCalloutsPreference,
	FlintDefaultModePreference,
	FlintFontSizePreference,
	FlintLineWrapPreference,
	FlintPanePreference,
	FlintProseFontPreference,
	FlintReadableLinePreference,
	FlintService,
	FlintTemplateFolderPreference,
	FlintTrashPreference,
	FlintUpdateLinksPreference,
	FlintVimPreference,
	FlintWikilinksPreference,
	inferMarkdownImageMime,
} from "./contract.ts";
import { computeContentSha256, decodeEditableUtf8, readFlintSnapshot } from "./file-ops.ts";
import { planLinkRewrite } from "./link-rewrite.ts";
import { folderOf, uniqueFileName } from "./note-model.ts";
import { type ObsidianPropertyType, parseTypesJson, serializeTypesJson } from "./obsidian-model.ts";
import { VaultIndex } from "./vault-index.ts";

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
		FlintTemplateFolderPreference,
		FlintTrashPreference,
		FlintUpdateLinksPreference,
		FlintCalloutsPreference,
	]);

	const searchPool = new WorkspaceSearchPool();
	// Vault indexes (#353), partitioned by machine + root + workspace + reach
	// kind so a `use`-built index is never served to a narrower `read` caller.
	interface PooledIndex {
		readonly index: VaultIndex;
		readonly root: string;
		readonly hasObsidian: boolean;
		lastUsedMs: number;
		dirty: boolean;
		refreshing: Promise<void> | null;
		stopWatch: (() => Promise<void>) | null;
	}
	const indexPool = new Map<string, PooledIndex>();
	const MAX_INDEXES = 4;
	const INDEX_MAX_FILES = 20_000;
	const INDEX_MAX_BYTES = 128 * 1024 * 1024;
	const INDEX_REFRESH_MS = 30_000;
	const markIndexesDirty = () => {
		for (const pooled of indexPool.values()) pooled.dirty = true;
	};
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

			/** Walk up from `start` looking for a `.obsidian/` vault marker (bounded, confined). */
			const detectVaultRoot = async (
				workspace: WorkspaceId,
				reach: Exclude<Awaited<ReturnType<typeof placeReachNow>>, { readonly kind: "none" }>,
				machineHost: MachineHost,
				start: string,
				callCtx: Ctx<PiRoamPrincipal>,
			): Promise<{ root: string; hasObsidian: boolean }> => {
				let dir = start.replace(/\/+$/, "") || "/";
				for (let depth = 0; depth < 12; depth++) {
					try {
						const marker = await reachablePath(machineHost, reach, workspace, `${dir}/.obsidian`, callCtx);
						const info = await machineHost.env.fileInfo(marker, callCtx);
						if (info.ok && info.value.kind === "directory") return { root: dir, hasObsidian: true };
					} catch {
						break;
					}
					const parent = folderOf(dir);
					if (!parent || parent === dir) break;
					dir = parent;
				}
				return { root: start.replace(/\/+$/, "") || "/", hasObsidian: false };
			};

			const refreshIndex = async (
				pooled: PooledIndex,
				machineHost: MachineHost,
				callCtx: Ctx<PiRoamPrincipal>,
			): Promise<void> => {
				const { index, root } = pooled;
				const seen = new Set<string>();
				let truncated = false;
				let bytes = 0;
				const deadline = Date.now() + 60_000;
				const queue: string[] = [root];
				const files: { path: string; size: number; mtimeMs: number }[] = [];
				while (queue.length > 0) {
					if (files.length >= INDEX_MAX_FILES || Date.now() > deadline) {
						truncated = true;
						break;
					}
					const dir = queue.shift()!;
					const listed = await machineHost.env.listDir(dir, callCtx);
					if (!listed.ok) continue;
					for (const entry of listed.value) {
						if (entry.kind === "symlink") continue;
						if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
						const child = `${dir.replace(/\/+$/, "")}/${entry.name}`;
						if (entry.kind === "directory") {
							if (queue.length < 4000) queue.push(child);
							else truncated = true;
						} else if (/\.(?:md|markdown|mdx|mdown|mkd)$/i.test(entry.name) && entry.size <= FLINT_MAX_BYTES) {
							files.push({ path: child, size: entry.size, mtimeMs: entry.mtimeMs });
						}
					}
				}
				// Bounded-parallel reads; unchanged notes (size+mtime) are not re-read.
				let cursor = 0;
				const worker = async () => {
					while (cursor < files.length) {
						const file = files[cursor++]!;
						seen.add(file.path);
						if (index.isCurrent(file.path, file.size, file.mtimeMs)) continue;
						if (bytes + file.size > INDEX_MAX_BYTES || Date.now() > deadline) {
							truncated = true;
							continue;
						}
						bytes += file.size;
						const snapshot = await readFlintSnapshot(machineHost.env, file.path, callCtx).catch(() => undefined);
						if (!snapshot) continue;
						try {
							index.upsert(file.path, decodeEditableUtf8(snapshot.bytes), file.size, file.mtimeMs);
						} catch {
							// Binary/invalid UTF-8 notes are skipped, never fatal.
						}
					}
				};
				await Promise.all(Array.from({ length: 8 }, () => worker()));
				index.retainOnly(seen);
				index.truncated = truncated;
				index.builtAtMs = Date.now();
				pooled.dirty = false;
			};

			const getIndex = async (
				workspace: WorkspaceId,
				explicitMachine: MachineId | undefined,
				folder: string | undefined,
				caller: Caller,
				callCtx: Ctx<PiRoamPrincipal>,
			) => {
				const { machine, reach, machineHost } = await resolveMachineAndReach(
					workspace,
					explicitMachine,
					caller,
					callCtx,
				);
				const startFolder = await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
				const start = await reachablePath(machineHost, reach, workspace, startFolder, callCtx);
				const { root, hasObsidian } = await detectVaultRoot(workspace, reach, machineHost, start, callCtx);
				const key = `${machineHost.env.id}\0${workspace}\0${reach.kind}\0${root}`;
				let pooled = indexPool.get(key);
				if (!pooled) {
					pooled = {
						index: new VaultIndex(root),
						root,
						hasObsidian,
						lastUsedMs: Date.now(),
						dirty: true,
						refreshing: null,
						stopWatch: null,
					};
					indexPool.set(key, pooled);
					// Watch before the first scan so no change is missed; overflow
					// or failure simply marks the index dirty for a rescan.
					const created = pooled;
					void machineHost.env
						.watch(
							[{ path: root, recursive: true, exclude: { hidden: true, names: ["node_modules"] } }],
							() => {
								created.dirty = true;
							},
							BACKGROUND_CONTEXT,
						)
						.then((res) => {
							if (res.ok) created.stopWatch = () => res.value.stop(BACKGROUND_CONTEXT);
						})
						.catch(() => {});
					while (indexPool.size > MAX_INDEXES) {
						const oldestKey = [...indexPool.entries()].sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs)[0]![0];
						const evicted = indexPool.get(oldestKey);
						indexPool.delete(oldestKey);
						void evicted?.stopWatch?.().catch(() => {});
					}
				}
				pooled.lastUsedMs = Date.now();
				if (pooled.dirty || Date.now() - pooled.index.builtAtMs > INDEX_REFRESH_MS) {
					pooled.refreshing ??= refreshIndex(pooled, machineHost, callCtx).finally(() => {
						if (pooled) pooled.refreshing = null;
					});
					await pooled.refreshing;
				}
				return { machine, reach, machineHost, pooled, root, hasObsidian };
			};

			const readVaultConfigText = async (
				machineHost: MachineHost,
				root: string,
				name: string,
				callCtx: Ctx<PiRoamPrincipal>,
			): Promise<string | null> => {
				const snapshot = await readFlintSnapshot(machineHost.env, `${root}/.obsidian/${name}`, callCtx).catch(
					() => undefined,
				);
				if (!snapshot) return null;
				try {
					return decodeEditableUtf8(snapshot.bytes);
				} catch {
					return null;
				}
			};

			const vaultConfig = async (machineHost: MachineHost, root: string, callCtx: Ctx<PiRoamPrincipal>) => {
				const parse = (text: string | null): Record<string, unknown> => {
					if (!text) return {};
					try {
						const data = JSON.parse(text) as unknown;
						return data && typeof data === "object" && !Array.isArray(data)
							? (data as Record<string, unknown>)
							: {};
					} catch {
						return {};
					}
				};
				const templates = parse(await readVaultConfigText(machineHost, root, "templates.json", callCtx));
				const daily = parse(await readVaultConfigText(machineHost, root, "daily-notes.json", callCtx));
				const str = (value: unknown) => (typeof value === "string" ? value : "");
				return {
					templateFolder: str(templates.folder),
					dailyFolder: str(daily.folder),
					dailyFormat: str(daily.format) || "YYYY-MM-DD",
					dailyTemplate: str(daily.template),
				};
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
						markIndexesDirty();
					}
				},

				resolveWikilink: async ({ workspace, machine: explicitMachine, folder, note }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					// Index first: titles and aliases (#350/#353) resolve without a walk.
					if (!/\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|pdf)$/i.test(note.trim())) {
						const indexed = await getIndex(workspace, explicitMachine, folder, caller, callCtx).catch(() => null);
						const hit = indexed?.pooled.index.resolveNote(note);
						if (indexed && hit) return { machine: indexed.machine, resolvedPath: hit, kind: "file" as const };
					}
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
						markIndexesDirty();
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
						markIndexesDirty();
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
					const { machine, pooled } = await getIndex(workspace, explicitMachine, folder, caller, callCtx);
					const { hits, truncated } = pooled.index.search(query, limit ?? 100);
					return { machine, hits, truncated };
				},

				vaultIndex: async ({ workspace, machine: explicitMachine, folder }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, machineHost, pooled, root, hasObsidian } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					const typesText = hasObsidian
						? await readVaultConfigText(machineHost, root, "types.json", callCtx)
						: null;
					const registry = typesText ? parseTypesJson(typesText) : {};
					const config = hasObsidian
						? await vaultConfig(machineHost, root, callCtx)
						: { templateFolder: "", dailyFolder: "", dailyFormat: "YYYY-MM-DD", dailyTemplate: "" };
					return {
						machine,
						root,
						hasObsidian,
						entries: pooled.index.entries().map((entry) => ({
							path: entry.path,
							title: entry.title,
							aliases: [...entry.aliases],
							tags: [...entry.tags],
							headings: [...entry.headings],
							cssclasses: [...entry.cssclasses],
						})),
						tags: pooled.index.tags(),
						propertyTypes: Object.entries(registry).map(([key, type]) => ({ key, type })),
						inferredTypes: Object.entries(pooled.index.inferredPropertyTypes()).map(([key, kind]) => ({
							key,
							kind,
						})),
						...config,
						fileCount: pooled.index.size,
						truncated: pooled.index.truncated,
						builtAtMs: pooled.index.builtAtMs,
					};
				},

				backlinks: async ({ workspace, machine: explicitMachine, folder, path, limit }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost, pooled } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					const resolvedPath = await reachablePath(machineHost, reach, workspace, path, callCtx);
					const { hits, truncated } = pooled.index.backlinks(resolvedPath, limit ?? 200);
					return { machine, hits, truncated };
				},

				setPropertyType: async ({ workspace, machine: explicitMachine, folder, key, type }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { reach, machineHost, root, hasObsidian } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					requireUse(reach);
					if (!hasObsidian) {
						return {
							ok: false,
							root,
							error: "No .obsidian vault was found above this folder, so the property type was not persisted vault-wide.",
						};
					}
					const typesPath = await reachablePath(
						machineHost,
						reach,
						workspace,
						`${root}/.obsidian/types.json`,
						callCtx,
					);
					const lockKey = `${machineHost.env.id}\0${typesPath}`;
					if (saving.has(lockKey)) return { ok: false, root, error: "A write is already in progress. Try again." };
					saving.add(lockKey);
					try {
						const existing = await readFlintSnapshot(machineHost.env, typesPath, callCtx).catch(() => undefined);
						const existingText = existing ? decodeEditableUtf8(existing.bytes) : null;
						if (existingText !== null && existingText.trim() !== "") {
							try {
								JSON.parse(existingText);
							} catch {
								return {
									ok: false,
									root,
									error: ".obsidian/types.json is not valid JSON; Flint will not rewrite it.",
								};
							}
						}
						const registry: Record<string, ObsidianPropertyType> = existingText
							? parseTypesJson(existingText)
							: {};
						registry[key] = type;
						// Re-check the file did not change under us before writing.
						const recheck = await readFlintSnapshot(machineHost.env, typesPath, callCtx).catch(() => undefined);
						if (computeContentSha256(recheck?.bytes ?? "") !== computeContentSha256(existing?.bytes ?? "")) {
							return { ok: false, root, error: ".obsidian/types.json changed on disk. Try again." };
						}
						const written = await machineHost.env.writeFile(
							typesPath,
							new TextEncoder().encode(serializeTypesJson(existingText, registry)),
							callCtx,
						);
						if (!written.ok) return { ok: false, root, error: written.error.message };
						return { ok: true, root };
					} finally {
						saving.delete(lockKey);
					}
				},

				renameEntry: async (
					{ workspace, machine: explicitMachine, folder, from, to, updateLinks, planOnly },
					callCtx,
				) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost, pooled, root } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					requireUse(reach);
					const resolveEntryPath = async (raw: string) => {
						const candidate = isFullPath(raw.trim()) ? raw.trim() : `${root}/${raw.trim().replace(/^\.\//, "")}`;
						return reachablePath(machineHost, reach, workspace, candidate, callCtx);
					};
					const fromPath = await resolveEntryPath(from);
					const toPath = await resolveEntryPath(to);
					if (!fromPath.startsWith(`${root}/`) || !toPath.startsWith(`${root}/`))
						throw invalid("args", "Flint only renames or moves entries inside the vault.");
					if (fromPath === toPath) throw invalid("args", "The new name is the same as the old name.");
					if (toPath.startsWith(`${fromPath}/`)) throw invalid("args", "A folder cannot be moved inside itself.");
					const fromInfo = await machineHost.env.fileInfo(fromPath, callCtx);
					if (!fromInfo.ok) throw invalid("args", `Cannot rename "${fromPath}": ${fromInfo.error.message}`);
					if (fromInfo.value.kind === "symlink") throw invalid("args", "Flint does not rename symlinks.");
					const kind = fromInfo.value.kind === "directory" ? ("directory" as const) : ("file" as const);
					const destInfo = await machineHost.env.fileInfo(toPath, callCtx);
					const caseOnly = destInfo.ok && fromPath.toLowerCase() === toPath.toLowerCase() && fromPath !== toPath;
					if (destInfo.ok && !caseOnly)
						throw invalid("args", `"${toPath}" already exists. Refusing to overwrite it.`);

					const mapPath = (path: string): string | null => {
						if (path === fromPath) return toPath;
						if (kind === "directory" && path.startsWith(`${fromPath}/`))
							return `${toPath}${path.slice(fromPath.length)}`;
						return null;
					};
					const plan = updateLinks
						? planLinkRewrite(
								pooled.index.entries().map((entry) => ({ path: entry.path, content: entry.content })),
								{
									vaultRoot: root,
									mapPath,
									resolveNote: (note) => pooled.index.resolveNoteStrict(note),
									isAlias: (note, path) => pooled.index.isAliasFor(note, path),
								},
							)
						: { changes: [], totalReplacements: 0 };
					const preview = {
						machine,
						from: fromPath,
						to: toPath,
						kind,
						changes: plan.changes.map((change) => ({
							path: change.path,
							replacements: change.replacements,
							samples: [...change.samples],
						})),
						skipped: [] as { path: string; reason: string }[],
						totalReplacements: plan.totalReplacements,
						truncated: pooled.index.truncated,
						applied: false,
					};
					if (planOnly) return preview;
					if (updateLinks && pooled.index.truncated) {
						throw invalid(
							"args",
							"The vault index is truncated, so link updating would be incomplete. Rename refused; nothing was changed.",
						);
					}

					const locks = [`${machineHost.env.id}\0${fromPath}`, `${machineHost.env.id}\0${toPath}`];
					for (const lock of locks) {
						if (saving.has(lock))
							throw invalid("args", "A write is already in progress for this file. Try again.");
					}
					for (const lock of locks) saving.add(lock);
					const skipped: { path: string; reason: string }[] = [];
					try {
						const parent = folderOf(toPath) || "/";
						await machineHost.env.createDir(parent, { recursive: true }, callCtx).catch(() => {});
						const recheck = await machineHost.env.fileInfo(toPath, callCtx);
						if (recheck.ok && !caseOnly)
							throw invalid("args", `"${toPath}" already exists. Refusing to overwrite it.`);
						let renamed = await machineHost.env.renameFile(fromPath, toPath, callCtx);
						if (!renamed.ok && caseOnly) {
							// Case-only rename on a case-insensitive filesystem: hop via a temp name.
							const temp = `${toPath}.flint-rename-${Date.now()}`;
							const hop = await machineHost.env.renameFile(fromPath, temp, callCtx);
							renamed = hop.ok ? await machineHost.env.renameFile(temp, toPath, callCtx) : hop;
							if (!renamed.ok && hop.ok)
								await machineHost.env.renameFile(temp, fromPath, callCtx).catch(() => {});
						}
						if (!renamed.ok && kind === "file") {
							// Cross-device fallback: copy, verify hash, then remove the source.
							const snapshot = await readFlintSnapshot(machineHost.env, fromPath, callCtx).catch(
								() => undefined,
							);
							if (snapshot) {
								const written = await machineHost.env.writeFile(toPath, snapshot.bytes, callCtx);
								if (written.ok) {
									const verify = await readFlintSnapshot(machineHost.env, toPath, callCtx).catch(
										() => undefined,
									);
									if (verify && computeContentSha256(verify.bytes) === computeContentSha256(snapshot.bytes)) {
										const removed = await machineHost.env.remove(fromPath, { force: false }, callCtx);
										if (removed.ok) renamed = { ok: true, value: undefined };
										else
											skipped.push({
												path: fromPath,
												reason: `Copied, but removing the original failed: ${removed.error.message}`,
											});
									}
								}
							}
						}
						if (!renamed.ok) throw invalid("args", `Failed to rename "${fromPath}": ${renamed.error.message}`);

						// Apply link rewrites, each re-read and hash-checked so an
						// external edit mid-operation is skipped, never clobbered.
						for (const change of plan.changes) {
							const effectivePath = mapPath(change.path) ?? change.path;
							const lock = `${machineHost.env.id}\0${effectivePath}`;
							if (saving.has(lock)) {
								skipped.push({ path: change.path, reason: "A save was already in progress." });
								continue;
							}
							saving.add(lock);
							try {
								const current = await readFlintSnapshot(machineHost.env, effectivePath, callCtx).catch(
									() => undefined,
								);
								if (!current) {
									skipped.push({ path: change.path, reason: "File disappeared during rename." });
									continue;
								}
								const currentText = decodeEditableUtf8(current.bytes);
								const indexed = pooled.index.get(change.path)?.content;
								let nextContent = change.content;
								if (indexed !== undefined && currentText !== indexed) {
									const replanned = planLinkRewrite([{ path: change.path, content: currentText }], {
										vaultRoot: root,
										mapPath,
										resolveNote: (note) => pooled.index.resolveNoteStrict(note),
										isAlias: (note, path) => pooled.index.isAliasFor(note, path),
									});
									if (replanned.changes.length === 0) {
										skipped.push({ path: change.path, reason: "Changed on disk; links no longer match." });
										continue;
									}
									nextContent = replanned.changes[0]!.content;
								}
								const written = await machineHost.env.writeFile(
									effectivePath,
									new TextEncoder().encode(nextContent),
									callCtx,
								);
								if (!written.ok) skipped.push({ path: change.path, reason: written.error.message });
							} catch (err) {
								skipped.push({
									path: change.path,
									reason: err instanceof Error ? err.message : String(err),
								});
							} finally {
								saving.delete(lock);
							}
						}
					} finally {
						for (const lock of locks) saving.delete(lock);
						markIndexesDirty();
					}
					return { ...preview, skipped, applied: true };
				},

				deleteEntry: async ({ workspace, machine: explicitMachine, folder, path, mode, recursive }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost, root } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					requireUse(reach);
					const candidate = isFullPath(path.trim()) ? path.trim() : `${root}/${path.trim().replace(/^\.\//, "")}`;
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidate, callCtx);
					if (resolvedPath === root || !resolvedPath.startsWith(`${root}/`))
						throw invalid("args", "Flint only deletes entries inside the vault.");
					const info = await machineHost.env.fileInfo(resolvedPath, callCtx);
					if (!info.ok) throw invalid("args", `Cannot delete "${resolvedPath}": ${info.error.message}`);
					if (info.value.kind === "symlink") throw invalid("args", "Flint does not delete symlinks.");
					if (info.value.kind === "directory" && !recursive)
						throw invalid("args", "Deleting a folder needs explicit recursive confirmation.");
					const lock = `${machineHost.env.id}\0${resolvedPath}`;
					if (saving.has(lock)) throw invalid("args", "A write is already in progress for this file. Try again.");
					saving.add(lock);
					try {
						if (mode === "trash") {
							const trashDir = `${root}/.trash`;
							await machineHost.env.createDir(trashDir, { recursive: true }, callCtx).catch(() => {});
							const listed = await machineHost.env.listDir(trashDir, callCtx);
							const taken = new Set(listed.ok ? listed.value.map((entry) => entry.name) : []);
							const name = uniqueFileName(resolvedPath.split("/").at(-1) ?? "note", taken);
							const trashedTo = `${trashDir}/${name}`;
							const moved = await machineHost.env.renameFile(resolvedPath, trashedTo, callCtx);
							if (!moved.ok) throw invalid("args", `Failed to trash "${resolvedPath}": ${moved.error.message}`);
							return { machine, path: resolvedPath, trashedTo };
						}
						const removed = await machineHost.env.remove(
							resolvedPath,
							{ recursive: info.value.kind === "directory", force: false },
							callCtx,
						);
						if (!removed.ok)
							throw invalid("args", `Failed to delete "${resolvedPath}": ${removed.error.message}`);
						return { machine, path: resolvedPath };
					} finally {
						saving.delete(lock);
						markIndexesDirty();
					}
				},

				createFolder: async ({ workspace, machine: explicitMachine, folder, path }, callCtx) => {
					if (!callCtx.principal) throw forbidden("rcarmo.flint: authentication required");
					const caller = callerOfPrincipal(callCtx.principal);
					const { machine, reach, machineHost, root } = await getIndex(
						workspace,
						explicitMachine,
						folder,
						caller,
						callCtx,
					);
					requireUse(reach);
					const candidate = isFullPath(path.trim()) ? path.trim() : `${root}/${path.trim().replace(/^\.\//, "")}`;
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidate, callCtx);
					if (!resolvedPath.startsWith(`${root}/`))
						throw invalid("args", "Flint only creates folders inside the vault.");
					const existing = await machineHost.env.fileInfo(resolvedPath, callCtx);
					if (existing.ok) throw invalid("args", `"${resolvedPath}" already exists.`);
					const created = await machineHost.env.createDir(resolvedPath, { recursive: true }, callCtx);
					if (!created.ok) throw invalid("args", `Failed to create folder: ${created.error.message}`);
					markIndexesDirty();
					return { machine, path: resolvedPath };
				},
			};
		},
		{
			admit: (_params, principal) =>
				principal !== undefined ? constant(allow({})) : constant(deny("rcarmo.flint: authentication required")),
		},
	);
});
