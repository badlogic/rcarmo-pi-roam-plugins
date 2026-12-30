import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
	allow,
	type Context,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	Connection,
	callerOfPrincipal,
	openProcess,
	piEnvDaemons,
	RemoteExecutionEnv,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineHost, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { placeAccess, placeReachNow, reachablePath } from "@earendil-works/pi-roam/v1/server/files";
import { EditorCopilotPreference } from "./contract.ts";
import { Copilot, canSuggest, type Status } from "./copilot.ts";
import { CopilotLsp, type Pipe } from "./copilot-lsp.ts";
import { canWriteEditorFile } from "./file-ops.ts";

// MachineHost has no generic process starter. Borrow only a public RemoteExecutionEnv
// connection. For verified This device only, own a local daemon (no worker/agent grant).
export async function launch(
	at: Pick<MachineHost, "home" | "platform" | "env">,
	local: boolean,
	path: string,
	profileKey: string,
	onStdout: (data: Uint8Array) => void,
	ctx: Context,
): Promise<Pipe> {
	const windows = at.platform === "windows";
	const paths = windows ? win32 : posix;
	const program = paths.join(at.home, ".local", "bin", `copilot-language-server${windows ? ".exe" : ""}`);
	const home = paths.join(
		at.home,
		".local",
		"share",
		"rcarmo-editor",
		"copilot",
		createHash("sha256").update(profileKey).digest("hex"),
	);
	const borrowed = at.env instanceof RemoteExecutionEnv ? at.env.connection : undefined;
	const daemon = !borrowed && local ? piEnvDaemons().local : undefined;
	if (!borrowed && !daemon) throw new Error("No machine process transport");
	const made = await at.env.createDir(home, { recursive: true }, ctx);
	if (!made.ok || ctx.abortSignal?.aborted) throw new Error("Profile unavailable");
	const owned = daemon ? new Connection({ command: [daemon] }) : undefined;
	const connection = borrowed ?? owned!;
	const release = () => {
		void owned?.close().catch(() => {});
	};
	try {
		const child = await openProcess(connection, {
			argv: [program, "--stdio"],
			cwd: paths.dirname(path),
			inheritEnv: false,
			env: {
				HOME: home,
				USERPROFILE: home,
				XDG_CONFIG_HOME: paths.join(home, ".config"),
				XDG_CACHE_HOME: paths.join(home, ".cache"),
				XDG_DATA_HOME: paths.join(home, ".local", "share"),
				APPDATA: paths.join(home, "AppData", "Roaming"),
				LOCALAPPDATA: paths.join(home, "AppData", "Local"),
				...(windows ? {} : { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }),
			},
			onStdout,
		});
		void child.exited.then(release, release);
		return child;
	} catch {
		release();
		throw new Error("Cannot start Copilot");
	}
}

export function serveCopilot(host: FacetHost<PiRoamPrincipal>) {
	// Authentication belongs to a machine profile, not to one tab. Retire sibling
	// processes on sign-out so they cannot keep using cached authorisation.
	const profiles = new Map<string, Set<() => void>>();
	host.serve(
		Copilot,
		(params, principal, { person }, self) => {
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const preference = self.get(MyPreferences, { key: EditorCopilotPreference.name });
			const status = self.writable<Status>({ kind: "idle" });
			const notice = self.writable("");
			const { workspace, machine, path } = params;
			const caller = callerOfPrincipal(principal);
			const profile = JSON.stringify([person, machine]);
			let generation = 0;
			let lsp: CopilotLsp | undefined;
			let environment: MachineHost["env"] | undefined;
			let pending: Promise<void> | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const stop = (kind: "error" | "idle" = "idle") => {
				generation++;
				const group = profiles.get(profile);
				group?.delete(stop);
				if (!group?.size) profiles.delete(profile);
				clearTimeout(timer);
				const old = lsp;
				lsp = undefined;
				environment = undefined;
				pending = undefined;
				old?.close();
				notice.set("");
				status.set({ kind });
			};
			self.onLive(async (ctx) => {
				const watch = await preference.current.watch(ctx);
				try {
					watch.start(async (call) => {
						if (call.kind !== "value" || !readPreferenceValue(EditorCopilotPreference, call.value)) stop();
					});
					await untilAborted(ctx);
				} finally {
					stop();
					await watch.stop();
				}
			});
			const checked = async (ctx: Ctx<PiRoamPrincipal>) => {
				const before = generation;
				try {
					const reach = await placeReachNow(things, params, caller, ctx);
					const watch = await preference.current.watch(ctx);
					const optedIn = readPreferenceValue(EditorCopilotPreference, watch.value);
					await watch.stop();
					if (reach.kind === "use" && canSuggest(path, "") && optedIn) {
						const at = await reachMachine(things, keep.value, workspace, machine, ctx);
						if (
							at &&
							(!environment || environment === at.env) &&
							(await reachablePath(at, reach, workspace, path, ctx)) === path &&
							(await canWriteEditorFile(at.env, path, ctx)) &&
							!ctx.abortSignal?.aborted &&
							before === generation
						) {
							clearTimeout(timer);
							timer = setTimeout(() => stop(), 16 * 60_000);
							return at;
						}
					}
				} catch {
					/* Fail closed, without exposing machine paths or process errors. */
				}
				if (!ctx.abortSignal?.aborted && generation === before) stop();
				throw forbidden("Copilot requires opt-in and a writable file on the selected machine");
			};
			async function connect(ctx: Ctx<PiRoamPrincipal>) {
				const before = generation;
				const at = await checked(ctx);
				if (!lsp || lsp.stopped) {
					const windows = at.platform === "windows";
					const local = (await things.kindOf({ thing: machine }, ctx)) === ThisDevice.name;
					if (ctx.abortSignal?.aborted || generation !== before) return;
					if (!lsp || lsp.stopped) {
						const session = new CopilotLsp(
							pathToFileURL(path, { windows }).href,
							(state) => {
								if (lsp === session) status.set(state);
							},
							(message) => {
								if (lsp === session) notice.set(message);
							},
						);
						const group = profiles.get(profile) ?? new Set<() => void>();
						group.add(stop);
						profiles.set(profile, group);
						lsp = session;
						environment = at.env;
						status.set({ kind: "starting" });
						pending = session
							.start((stdout) => launch(at, local, path, profile, stdout, ctx))
							.catch(() => {
								if (lsp === session) stop("error");
							});
					}
				}
				await pending;
				return ctx.abortSignal?.aborted || generation !== before ? undefined : lsp;
			}
			return {
				status: self.derive([status], ([value]) => value),
				notice: self.derive([notice], ([value]) => value),
				control: async ({ action }, ctx) => {
					if (action === "stop") {
						stop();
						return null;
					}
					if (action === "dismiss") {
						notice.set("");
						return null;
					}
					if (action === "start" && status.value.kind === "error") stop();
					const session = await connect(ctx);
					if (!session || action === "start") return null;
					try {
						await session.auth(action);
						if (action === "signOut" && lsp === session) for (const end of profiles.get(profile) ?? []) end();
					} catch {
						if (lsp === session) stop("error");
					}
					return null;
				},
				suggest: async ({ source, cursor, language, tabSize }, ctx) => {
					if (!canSuggest(path, source) || cursor > source.length) return null;
					const session = await connect(ctx);
					return (await session?.complete(source, cursor, language, tabSize, ctx.abortSignal)) ?? null;
				},
				feedback: async ({ id, event }, ctx) => {
					await checked(ctx);
					await lsp?.feedback(id, event).catch(() => {});
					return null;
				},
			};
		},
		{
			admit: (params, principal, self) => {
				if (principal.kind !== "person") return constant(deny("People only"));
				return self.derive([placeAccess(params, callerOfPrincipal(principal), self)], ([access]) =>
					access.kind === "use" ? allow({ person: principal.person }) : deny("Machine Use required"),
				);
			},
		},
	);
}
