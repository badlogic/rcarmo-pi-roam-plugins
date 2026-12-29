// Server facet for `rcarmo.daisy`: serves the pane remote (`DaisyAdmin`) and the
// worker service (`DaisyService`). Every scan checks the machine rule first
// (`checkMachine`: Use for a person, Work for an agent), then reaches the machine
// through the keeper — one interface for This device, SSH hosts, Radius and Hydra
// machines, and any future machine kind. Scans are bounded, argv-only and
// cancellable; the last result per machine is kept in memory for read-only viewers.

import {
	allow,
	type Caller,
	type Context,
	type Ctx,
	constant,
	defineFacet,
	deny,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type ThingId,
	type Watchable,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Things } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	type MachineKeep,
	machineAccess,
	machineAnswer,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyPanePreference,
	DaisyPollPreference,
	type DaisyTarget,
	messages,
	type ScanArgs,
	type ScanProgress,
	type ScanResult,
	type ScanSummary,
} from "./contract.ts";
import { clampDepth, expandRoot, formatBytes, largestEntries, REACH_TIMEOUT_MS, validateRoot } from "./model.ts";
import { DaisyService } from "./own.ts";
import { scanHost } from "./scan.ts";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

const KIND_LABELS: Record<string, string> = {
	"pi.environments.this-device": "This device",
	"pi.ssh.host": "SSH host",
	"pi.radius.machine": "Radius machine",
	"rcarmo.hydra.machine": "Hydra machine",
};

export function kindLabel(kind: string): string {
	return KIND_LABELS[kind] ?? "Machine";
}

interface ActiveScan {
	readonly scanId: string;
	readonly machine: string;
	readonly root: string;
	readonly startedAt: string;
	phase: string;
	entries: number;
	readonly controller: AbortController;
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [DaisyPanePreference, DaisyDepthPreference, DaisyPollPreference]);

	const active = new Map<string, ActiveScan>();
	const lastResults = new Map<string, ScanResult>();
	const progressListeners = new Set<() => void>();
	const progress = (): ScanProgress => ({
		active: [...active.values()].map((scan) => ({
			scanId: scan.scanId,
			machine: scan.machine,
			root: scan.root,
			phase: scan.phase,
			entries: scan.entries,
			startedAt: scan.startedAt,
		})),
	});
	const notifyProgress = () => {
		for (const listener of progressListeners) listener();
	};

	/** Targets for the caller in a workspace, with kind labels for display only. */
	async function targets(
		workspace: WorkspaceId,
		ctx: Ctx<PiRoamPrincipal>,
		things: Awaited<ReturnType<typeof ctx.get<typeof Things>>>,
	): Promise<DaisyTarget[]> {
		const machines = await ctx.get(Machines, { workspace });
		try {
			const listed = await valueOnce(machines.machines, ctx);
			return await Promise.all(
				listed.rows.map(async (row) => {
					let kind = "";
					try {
						kind = (await things.kindOf({ thing: row.machine as ThingId }, ctx)) ?? "";
					} catch {
						kind = "";
					}
					return {
						machine: row.machine,
						name: row.name,
						kind,
						kindLabel: kindLabel(kind),
						access: row.access,
						agentsWork: row.agentsWork,
						status: row.status,
					};
				}),
			);
		} finally {
			machines.release();
		}
	}

	async function runScan(
		args: ScanArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: Awaited<ReturnType<typeof ctx.get<typeof Things>>>,
		keep: MachineKeep,
	): Promise<ScanResult> {
		const workspace = args.workspace as WorkspaceId;
		const machine = args.machine as ThingId;
		if ([...active.values()].some((scan) => scan.machine === args.machine)) {
			throw invalid("args", "daisy: a scan is already running on this machine", {
				message: messages.message("busyMachine"),
			});
		}
		// The machine rule first: reachMachine does not check the caller.
		const answer = await machineAnswer(things, workspace, machine, caller, ctx);
		checkMachine(machine, caller, answer);

		const reachCtx = withAbortSignal(
			ctx.abortSignal
				? AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(REACH_TIMEOUT_MS)])
				: AbortSignal.timeout(REACH_TIMEOUT_MS),
			ctx,
		);
		let machineHost: Awaited<ReturnType<typeof reachMachine>>;
		try {
			machineHost = await reachMachine(things, keep, workspace, machine, reachCtx);
		} catch (error) {
			ctx.abortSignal?.throwIfAborted();
			throw invalid(
				"args",
				`daisy: machine could not be reached (${error instanceof Error ? error.message : String(error)})`,
				{ message: messages.message("unreachable") },
			);
		}
		if (!machineHost) {
			throw invalid("args", "daisy: machine is not available here", {
				message: messages.message("notAvailableHere"),
			});
		}

		const rootError = validateRoot(args.root, machineHost.platform);
		if (rootError) {
			throw invalid("args", `daisy: ${rootError}`, { message: messages.message("invalidRoot") });
		}
		const root = expandRoot(args.root, machineHost.home, machineHost.platform);
		const depth = clampDepth(args.depth);

		const controller = new AbortController();
		const scan: ActiveScan = {
			scanId: args.scanId,
			machine: args.machine,
			root,
			startedAt: new Date().toISOString(),
			phase: "Connecting",
			entries: 0,
			controller,
		};
		active.set(args.scanId, scan);
		notifyProgress();
		try {
			const outcome = await scanHost(
				machineHost,
				{
					root,
					depth,
					ignoreDefaults: args.ignoreDefaults ?? true,
					extraIgnores: args.extraIgnores ?? [],
					oneFileSystem: args.oneFileSystem ?? false,
					signal: controller.signal,
					onProgress: (phase, entries) => {
						scan.phase = phase;
						scan.entries = entries;
						notifyProgress();
					},
				},
				withAbortSignal(
					ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, controller.signal]) : controller.signal,
					ctx,
				),
			);
			const rows = await targets(workspace, ctx, things).catch(() => []);
			const result: ScanResult = {
				scanId: args.scanId,
				machine: args.machine,
				machineName: rows.find((row) => row.machine === args.machine)?.name ?? args.machine,
				root,
				method: outcome.method,
				totalBytes: outcome.totalBytes,
				capacityBytes: outcome.capacity?.totalBytes ?? null,
				freeBytes: outcome.capacity?.freeBytes ?? null,
				scannedAt: new Date().toISOString(),
				depth,
				nodes: outcome.nodes.map((node) => ({ ...node })),
				truncated: outcome.truncated,
				skipped: outcome.skipped,
				warnings: outcome.warnings.slice(0, 20),
			};
			lastResults.set(args.machine, result);
			return result;
		} finally {
			active.delete(args.scanId);
			notifyProgress();
		}
	}

	function summarise(result: ScanResult): ScanSummary {
		return {
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			method: result.method,
			totalBytes: result.totalBytes,
			totalLabel: formatBytes(result.totalBytes),
			capacityBytes: result.capacityBytes,
			freeBytes: result.freeBytes,
			scannedAt: result.scannedAt,
			truncated: result.truncated,
			skipped: result.skipped,
			warnings: result.warnings,
			largest: largestEntries(result.nodes, 15).map((node) => ({
				path: node.path,
				sizeBytes: node.size,
				sizeLabel: formatBytes(node.size),
				sharePercent: result.totalBytes > 0 ? Math.round((node.size / result.totalBytes) * 1000) / 10 : 0,
			})),
		};
	}

	host.serve(
		DaisyAdmin,
		(_params, _principal, _admitted, adminSelf) => {
			const things = adminSelf.get(Things, {});
			const keep = adminSelf.registry(MachineConnections);
			const progressCell = adminSelf.writable(progress());
			const push = () => progressCell.set(progress());
			adminSelf.onLive(async (ctx) => {
				progressListeners.add(push);
				push();
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) resolve();
						else ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					progressListeners.delete(push);
				}
			});
			return {
				progress: adminSelf.derive([progressCell], ([value]) => value),
				targets: async ({ workspace }, ctx) => targets(workspace, ctx, things),
				scan: async (args, ctx) => {
					if (!ctx.principal) throw forbidden("daisy: sign-in required");
					return runScan(args, callerOfPrincipal(ctx.principal), ctx, things, keep.value);
				},
				cancel: async ({ scanId }) => {
					const scan = active.get(scanId);
					scan?.controller.abort();
					return { cancelled: scan !== undefined };
				},
				lastResult: async ({ workspace, machine }, ctx) => {
					if (!ctx.principal) throw forbidden("daisy: sign-in required");
					const caller = callerOfPrincipal(ctx.principal);
					const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
					if (machineAccess(caller, answer) === "none") {
						throw forbidden("daisy: no access to this machine here");
					}
					return lastResults.get(machine) ?? null;
				},
			};
		},
		{
			admit: (_params, principal) =>
				principal?.kind === "person" || principal?.kind === "server" || principal === undefined
					? constant(allow({}))
					: constant(deny("daisy: signed-in readers only")),
		},
	);

	host.serve(
		DaisyService,
		(_params, principal, { session }, svcSelf) => {
			const things = svcSelf.get(Things, {});
			const keep = svcSelf.registry(MachineConnections);
			const epochCell = svcSelf.writable(1);
			return {
				epoch: svcSelf.derive([epochCell], ([n]) => n),
				targets: async ({ workspace }, ctx) => targets(workspace as WorkspaceId, ctx, things),
				scanSummary: async (args, ctx) => {
					// The session is the workspace; an agent needs Work on the machine.
					const result = await runScan(
						{ ...args, workspace: session as WorkspaceId },
						callerOfPrincipal(principal),
						ctx,
						things,
						keep.value,
					);
					return summarise(result);
				},
				cancel: async ({ scanId }) => {
					const scan = active.get(scanId);
					scan?.controller.abort();
					return { cancelled: scan !== undefined };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal?.kind === "worker" || principal?.kind === "server"
						? allow({ session: principal.kind === "worker" ? principal.session : "server" })
						: deny("daisy: session workers only"),
				),
		},
	);
});
