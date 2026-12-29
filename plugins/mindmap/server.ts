import {
	allow,
	appendedPath,
	type Context,
	type Ctx,
	constant,
	defineFacet,
	deny,
	forbidden,
	invalid,
	isChordError,
	isFullPath,
	type PiRoamPrincipal,
	type Reference,
	type Watchable,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Things } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	type MachineHost,
	type MachineKeep,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { PlaceFoldersOf, placeReachNow, reachablePath } from "@earendil-works/pi-roam/v1/server/files";
import {
	createFileRevisionGuard,
	decodeStrictUtf8,
	fileRevision,
	readRevisionText,
} from "../../shared/file-revision/server.ts";
import { WorkspaceSearchPool } from "../../shared/workspace-finder/file-search.ts";
import { isMindmapPath, MINDMAP_MAX_BYTES, MindmapService, parseMindmapYaml } from "./contract.ts";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

/**
 * True only when `reachablePath` converted an in-folder `not_found` file error (`pi.files.notFound`).
 * Never inspect unverified paths directly after `reachablePath` denies access (`forbidden`), so
 * missing and existing paths outside authorized folders produce identical denials.
 */
function isReachablePathNotFound(err: unknown): boolean {
	if (!isChordError(err) || err.code !== "invalid") return false;
	const details = err.details as
		| { readonly message?: { readonly namespace?: string; readonly key?: string } }
		| undefined;
	return details?.message?.namespace === "pi.files" && details?.message?.key === "notFound";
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
		if (folders[0]) return folders[0];
	} catch {
		// Fall back to machine home when place folders are unconfigured.
	}
	return machineHost.home;
}

function expandPathAgainstRoot(rawPath: string, rootFolder: string, homeFolder: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homeFolder;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return appendedPath(homeFolder, trimmed.slice(2)) ?? `${homeFolder}/${trimmed.slice(2)}`;
	}
	if (isFullPath(trimmed)) return trimmed;
	if (trimmed === "." || trimmed === "./") return rootFolder;
	const cleanRel = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
	return appendedPath(rootFolder, cleanRel) ?? `${rootFolder}/${cleanRel}`;
}

async function authorizeMachine(
	things: Reference<typeof Things>,
	keep: MachineKeep,
	workspace: WorkspaceId,
	machine: MachineId,
	ctx: Ctx<PiRoamPrincipal>,
	requireWrite = false,
) {
	if (ctx.principal?.kind !== "person") {
		throw forbidden("Mindmap requires a signed-in person.");
	}
	const caller = callerOfPrincipal(ctx.principal);
	const reach = await placeReachNow(things, { workspace, machine }, caller, ctx);
	if (reach.kind === "none") {
		throw forbidden(reach.denial.text, { message: reach.denial.message });
	}
	if (requireWrite && reach.kind !== "use") {
		throw forbidden("Saving a mind map requires Use access on the machine.");
	}
	const host = await reachMachine(things, keep, workspace, machine, ctx);
	if (!host) {
		throw forbidden("Mindmap could not reach the requested machine.");
	}
	return { reach, host, writable: reach.kind === "use" };
}

export default defineFacet((host) => {
	const saves = createFileRevisionGuard();
	const searchPool = new WorkspaceSearchPool();

	host.serve(
		MindmapService,
		(_params, _principal, _admitted, svc) => {
			const things = svc.get(Things, {});
			const keep = svc.registry(MachineConnections);

			return {
				findFiles: async ({ workspace, machine, folder, query, limit }, callCtx) => {
					if (!machine) {
						throw invalid("args", "Mindmap file search requires an explicit target machine.");
					}
					const { reach, host: machineHost } = await authorizeMachine(
						things,
						keep.value,
						workspace,
						machine,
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
					return {
						machine,
						rootFolder: found.rootFolder,
						items: found.items.filter((item) => item.kind === "directory" || isMindmapPath(item.path)),
						truncated: found.truncated,
					};
				},

				resolveTarget: async ({ workspace, machine, folder, path, expectedCanonicalPath }, callCtx) => {
					const { reach, host: machineHost } = await authorizeMachine(
						things,
						keep.value,
						workspace,
						machine,
						callCtx,
					);
					const rootFolder =
						isFullPath(path.trim()) && !path.trim().startsWith("~")
							? machineHost.home
							: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
					let resolvedPath: string;
					try {
						resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);
					} catch (err) {
						if (isReachablePathNotFound(err)) {
							return { machine, resolvedPath: candidatePath, kind: "missing" as const };
						}
						throw err;
					}
					if (expectedCanonicalPath !== undefined && resolvedPath !== expectedCanonicalPath) {
						throw invalid(
							"args",
							"Mind map target changed on disk (symbolic link or path replacement); refusing to retarget open tab.",
						);
					}
					const infoRes = await machineHost.env.fileInfo(resolvedPath, callCtx);
					if (!infoRes.ok) {
						if (infoRes.error.code === "not_found") {
							return { machine, resolvedPath, kind: "missing" as const };
						}
						throw invalid("args", `Cannot inspect "${resolvedPath}": ${infoRes.error.message}`);
					}
					if (infoRes.value.kind === "directory") {
						return { machine, resolvedPath, kind: "directory" as const };
					}
					const bothMindmap = isMindmapPath(candidatePath) && isMindmapPath(resolvedPath);
					return {
						machine,
						resolvedPath,
						kind: bothMindmap ? ("mindmap" as const) : ("other-file" as const),
					};
				},

				readFile: async ({ workspace, machine, folder, path, expectedCanonicalPath }, callCtx) => {
					const {
						reach,
						host: machineHost,
						writable,
					} = await authorizeMachine(things, keep.value, workspace, machine, callCtx);
					const rootFolder =
						isFullPath(path.trim()) && !path.trim().startsWith("~")
							? machineHost.home
							: await resolveWorkspaceRootFolder(workspace, machine, folder, machineHost, callCtx);
					const candidatePath = expandPathAgainstRoot(path, rootFolder, machineHost.home);
					if (!isMindmapPath(candidatePath)) {
						throw invalid("args", "Mindmap opens only .mindmap.yaml and .mindmap.yml files.");
					}
					const resolvedPath = await reachablePath(machineHost, reach, workspace, candidatePath, callCtx);
					if (!isMindmapPath(resolvedPath)) {
						throw invalid("args", "Mind map path resolves through a symbolic link to a non-mindmap file.");
					}
					if (expectedCanonicalPath !== undefined && resolvedPath !== expectedCanonicalPath) {
						throw invalid(
							"args",
							"Mind map target changed on disk (symbolic link or path replacement); refusing to retarget open tab.",
						);
					}

					const snapshot = await readRevisionText(machineHost.env, resolvedPath, MINDMAP_MAX_BYTES, callCtx);
					if (!snapshot) {
						throw invalid("args", `Mind map was not found: "${resolvedPath}".`);
					}

					const parsed = parseMindmapYaml(snapshot.content);
					return {
						machine,
						path: resolvedPath,
						content: snapshot.content,
						size: snapshot.size,
						mtimeMs: snapshot.mtimeMs,
						revision: snapshot.revision,
						writable,
						valid: parsed.ok,
						diagnostics: parsed.ok ? [] : [...parsed.diagnostics],
					};
				},

				saveFile: async (
					{ workspace, machine, path, content, expectedRevision, expectedCanonicalPath },
					callCtx,
				) => {
					if (!isFullPath(path)) {
						throw invalid("args", "Mindmap save requires a canonical full file path.");
					}
					if (!isMindmapPath(path)) {
						throw invalid("args", "Mindmap saves only .mindmap.yaml and .mindmap.yml files.");
					}

					const { reach, host: machineHost } = await authorizeMachine(
						things,
						keep.value,
						workspace,
						machine,
						callCtx,
						true,
					);

					let resolvedPath: string;
					try {
						resolvedPath = await reachablePath(machineHost, reach, workspace, path, callCtx);
					} catch (err) {
						if (isReachablePathNotFound(err)) {
							return {
								ok: false as const,
								conflict: true as const,
								reason: "missing" as const,
								error: "Mind map file was removed before saving.",
							};
						}
						throw err;
					}

					if (!isMindmapPath(resolvedPath)) {
						throw invalid("args", "Mind map path resolves through a symbolic link to a non-mindmap file.");
					}
					// Reject any symlink or directory swap where `resolvedPath` diverges from the pinned canonical target
					// BEFORE reading remote conflict snapshots or offering Overwrite.
					const pinnedPath = expectedCanonicalPath ?? path;
					if (resolvedPath !== pinnedPath) {
						throw invalid(
							"args",
							"Mind map target changed on disk (symbolic link or path replacement); refusing to write to a different file.",
						);
					}

					// Outbound byte, UTF-8/NUL, and domain schema validation before acquiring save guard or writing.
					const encoded = new TextEncoder().encode(content);
					if (encoded.byteLength > MINDMAP_MAX_BYTES) {
						throw invalid("args", `Mind map exceeds the ${MINDMAP_MAX_BYTES}-byte size limit.`);
					}
					const verifiedText = decodeStrictUtf8(encoded, MINDMAP_MAX_BYTES);
					const parsed = parseMindmapYaml(verifiedText);
					if (!parsed.ok) {
						const summary = parsed.diagnostics[0]?.message ?? "Invalid mind map YAML.";
						throw invalid("args", `Refusing to save invalid mind map YAML: ${summary}`);
					}

					const guarded = await saves.checkAndWrite({
						env: machineHost.env,
						path: resolvedPath,
						expectedRevision,
						maxBytes: MINDMAP_MAX_BYTES,
						ctx: callCtx,
						write: async (current) => {
							// Never overwrite malformed, unsupported, or lossy YAML currently on disk,
							// even when a caller supplies its matching revision token.
							const currentText = decodeStrictUtf8(current.bytes, MINDMAP_MAX_BYTES);
							const currentParsed = parseMindmapYaml(currentText);
							if (!currentParsed.ok) {
								const why = currentParsed.diagnostics[0]?.message ?? "Unsupported mind map YAML.";
								throw invalid(
									"args",
									`Refusing to overwrite malformed or unsupported mind map YAML on disk: ${why}`,
								);
							}

							// Note: pi-env writeFile is not an OS-level atomic compare-and-swap against external writers.
							const written = await machineHost.env.writeFile(resolvedPath, encoded, callCtx);
							if (!written.ok) {
								throw invalid("args", `Could not save mind map: ${written.error.message}`);
							}
							const info = await machineHost.env.fileInfo(resolvedPath, callCtx);
							const mtimeMs = info.ok ? info.value.mtimeMs : Date.now();
							return {
								revision: fileRevision(resolvedPath, encoded),
								mtimeMs,
							};
						},
					});

					if (guarded.ok) {
						return {
							ok: true as const,
							path: resolvedPath,
							size: encoded.byteLength,
							mtimeMs: guarded.value.mtimeMs,
							revision: guarded.value.revision,
						};
					}

					if (guarded.reason === "busy") {
						return {
							ok: false as const,
							conflict: true as const,
							reason: "busy" as const,
							error: "Another save is already in progress for this mind map.",
						};
					}

					if (guarded.reason === "missing") {
						return {
							ok: false as const,
							conflict: true as const,
							reason: "missing" as const,
							error: "Mind map file was removed on disk.",
						};
					}

					let remoteContent: string | undefined;
					let remoteValid = false;
					try {
						remoteContent = decodeStrictUtf8(guarded.current.bytes, MINDMAP_MAX_BYTES);
						remoteValid = parseMindmapYaml(remoteContent).ok;
					} catch {
						remoteContent = undefined;
						remoteValid = false;
					}
					return {
						ok: false as const,
						conflict: true as const,
						reason: "stale" as const,
						error: "Mind map changed on disk since it was opened.",
						...(remoteContent !== undefined ? { remoteContent } : {}),
						remoteMtimeMs: guarded.current.mtimeMs,
						remoteRevision: guarded.current.revision,
						remoteValid,
					};
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal?.kind === "person" ? allow({}) : deny("Mindmap requires a signed-in person.")),
		},
	);
});
