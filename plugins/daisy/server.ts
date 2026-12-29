// Server facet for `rcarmo.daisy`: serves the pane remote (`DaisyAdmin`), the
// session shared-state remote (`DaisySession`, multiplayer presence + shared
// view) and the worker service (`DaisyService`).
//
// Every scan checks the machine rule first (`checkMachine`: Use for a person,
// Work for an agent), then reaches the machine through the keeper — one
// interface for This device, SSH hosts, Radius and Hydra machines, and any
// future machine kind. Scans are bounded, argv-only and cancellable, and are
// shared: concurrent requests for the same machine+root+options join one scan,
// and live updates run one watcher (This device, via the machine env's watch)
// or one poller (remote machines) per key however many panes are looking.
// Snapshots are retained by scanId so the pane, presence and agent tools all
// refer to the same segments by the same ids.

import {
	allow,
	BACKGROUND_CONTEXT,
	type Caller,
	type Context,
	type Ctx,
	callerKeyOf,
	constant,
	defineFacet,
	deny,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type Reference,
	type ThingId,
	type Watchable,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine, Machines } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Gives, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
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
	DaisyLivePreference,
	DaisyPanePreference,
	DaisyPollPreference,
	DaisySession,
	type DaisyShared,
	type DaisyTarget,
	type DaisyView,
	type DaisyViewer,
	messages,
	type ScanArgs,
	type ScanProgress,
	type ScanResult,
	type ScanSummary,
	type SegmentDetailQueryArgs,
	type SegmentDetailResult,
	type SegmentPageResult,
	type SegmentQueryArgs,
	type SnapshotMeta,
} from "./contract.ts";
import {
	clampDepth,
	diffSnapshots,
	expandRoot,
	formatBytes,
	largestEntries,
	listSegments,
	REACH_TIMEOUT_MS,
	segmentDetail,
	segmentInfos,
	sizesByPath,
	validateRoot,
} from "./model.ts";
import { DaisyService } from "./own.ts";
import { scanHost } from "./scan.ts";
import {
	clampPollSeconds,
	LEASE_MS,
	nextPollDelayMs,
	WATCH_DEBOUNCE_MS,
	WATCH_SAFETY_POLL_MS,
	type WatchOptions,
	watchKey,
} from "./updates.ts";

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
const THIS_DEVICE_KIND = "pi.environments.this-device";
const MAX_SNAPSHOTS = 32;
const MAX_SESSIONS = 128;
const MAX_VIEWERS_PER_SESSION = 128;
const MAX_WATCH_KEYS = 64;

export function kindLabel(kind: string): string {
	return KIND_LABELS[kind] ?? "Machine";
}

type Trigger = ScanResult["trigger"];
type ThingsRef = Reference<typeof Things>;

interface ActiveScan {
	readonly scanId: string;
	readonly machine: string;
	readonly key: string;
	readonly ownerKey: string;
	readonly startedAt: string;
	phase: string;
	entries: number;
	readonly controller: AbortController;
	readonly promise: Promise<ScanResult>;
}

interface ViewerLease {
	/** Server-stamped identity: caller key + client tab, so tabs cannot be spoofed. */
	readonly id: string;
	readonly row: DaisyViewer;
	readonly expiresAt: number;
	readonly pollSeconds: number;
	readonly live: boolean;
	readonly accessUse: boolean;
	readonly caller: Caller;
	readonly options: WatchOptions;
}

interface SessionState {
	view: DaisyView | null;
	readonly viewers: Map<string, ViewerLease>;
	snapshot: SnapshotMeta | null;
	updating: boolean;
	watching: boolean;
	lastError: string | null;
	readonly listeners: Set<(value: DaisyShared) => void>;
}

interface WatchEntry {
	readonly key: string;
	readonly machine: string;
	readonly root: string;
	readonly options: WatchOptions;
	readonly workspace: WorkspaceId;
	/** Leases by session+tab; only Use leases drive scans. */
	readonly leases: Map<string, ViewerLease>;
	kind: string;
	failures: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	timerDueAt: number;
	debounce: ReturnType<typeof setTimeout> | undefined;
	watcherStop: (() => Promise<void>) | undefined;
	watcherPromise: Promise<void> | undefined;
	watching: boolean;
	watchFailed: boolean;
	lastError: string | null;
	lastScanAt: number;
}

function optionsOf(args: {
	depth?: number | undefined;
	ignoreDefaults?: boolean | undefined;
	extraIgnores?: readonly string[] | undefined;
	oneFileSystem?: boolean | undefined;
}): WatchOptions {
	return {
		depth: clampDepth(args.depth),
		ignoreDefaults: args.ignoreDefaults ?? true,
		extraIgnores: [...(args.extraIgnores ?? [])].slice(0, 50),
		oneFileSystem: args.oneFileSystem ?? false,
	};
}

function snapshotMeta(result: ScanResult): SnapshotMeta {
	return {
		scanId: result.scanId,
		machine: result.machine,
		machineName: result.machineName,
		root: result.root,
		method: result.method,
		totalBytes: result.totalBytes,
		scannedAt: result.scannedAt,
		trigger: result.trigger,
		changedCount: result.changedCount,
		totalDeltaBytes: result.totalDeltaBytes,
		truncated: result.truncated,
	};
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [DaisyPanePreference, DaisyDepthPreference, DaisyPollPreference, DaisyLivePreference]);

	const active = new Map<string, ActiveScan>();
	const inFlightByKey = new Map<string, ActiveScan>();
	const snapshots = new Map<string, ScanResult>();
	const latestByMachine = new Map<string, string>();
	const latestByKey = new Map<string, string>();
	const sessions = new Map<string, SessionState>();
	const watches = new Map<string, WatchEntry>();
	const progressListeners = new Set<() => void>();
	let thingsRef: ThingsRef | undefined;
	let keepRef: MachineKeep | undefined;

	const progress = (): ScanProgress => ({
		active: [...active.values()].map((scan) => ({
			scanId: scan.scanId,
			phase: scan.phase,
			entries: scan.entries,
			startedAt: scan.startedAt,
		})),
	});
	const notifyProgress = () => {
		for (const listener of progressListeners) listener();
	};

	function sessionState(session: string): SessionState {
		let state = sessions.get(session);
		if (!state) {
			if (sessions.size >= MAX_SESSIONS) {
				const oldest = sessions.keys().next().value;
				if (oldest) sessions.delete(oldest);
			}
			state = {
				view: null,
				viewers: new Map(),
				snapshot: null,
				updating: false,
				watching: false,
				lastError: null,
				listeners: new Set(),
			};
			sessions.set(session, state);
		}
		return state;
	}

	function watchEntryFor(session: string, state: SessionState): WatchEntry | undefined {
		if (state.view?.machine) {
			const entry = watches.get(
				`${session}:${watchKey(state.view.machine, state.view.root, optionsOf(state.view))}`,
			);
			if (entry) return entry;
		}
		for (const lease of state.viewers.values()) {
			if (!lease.row.machine || !lease.row.root) continue;
			const entry = watches.get(`${session}:${watchKey(lease.row.machine, lease.row.root, lease.options)}`);
			if (entry) return entry;
		}
		return undefined;
	}

	function sharedOf(session: string, state: SessionState): DaisyShared {
		const entry = watchEntryFor(session, state);
		return {
			view: state.view,
			here: [...state.viewers.values()].map((lease) => lease.row),
			snapshot: state.snapshot,
			updating: state.updating,
			watching: entry?.watching ?? state.watching,
			lastError: entry ? entry.lastError : state.lastError,
		};
	}

	function sessionMatches(session: string, state: SessionState, workspace: WorkspaceId, key: string): boolean {
		if (session !== workspace) return false;
		if (state.view && watchKey(state.view.machine, state.view.root, optionsOf(state.view)) === key) return true;
		return [...state.viewers.values()].some(
			(lease) =>
				lease.row.machine && lease.row.root && watchKey(lease.row.machine, lease.row.root, lease.options) === key,
		);
	}

	function publishSession(session: string): void {
		const state = sessions.get(session);
		if (!state) return;
		const value = sharedOf(session, state);
		for (const listener of state.listeners) listener(value);
	}

	function publishAllSessions(): void {
		for (const session of sessions.keys()) publishSession(session);
	}

	/** Targets for the caller in a workspace, with kind labels for display only. */
	async function targets(
		workspace: WorkspaceId,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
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

	function retain(result: ScanResult, key: string): void {
		snapshots.delete(result.scanId);
		snapshots.set(result.scanId, result);
		while (snapshots.size > MAX_SNAPSHOTS) {
			const oldest = snapshots.keys().next().value;
			if (!oldest) break;
			snapshots.delete(oldest);
		}
		latestByMachine.set(result.machine, result.scanId);
		latestByKey.set(key, result.scanId);
	}

	function publishSnapshot(result: ScanResult, workspace: WorkspaceId, key: string): void {
		const meta = snapshotMeta(result);
		for (const [session, state] of sessions) {
			if (sessionMatches(session, state, workspace, key)) {
				state.snapshot = meta;
				state.updating = false;
				state.lastError = null;
				publishSession(session);
			}
		}
	}

	async function runScan(
		args: ScanArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
		keep: MachineKeep,
		trigger: Trigger = "manual",
	): Promise<ScanResult> {
		const options = optionsOf(args);
		const key = watchKey(args.machine, args.root, options);
		const workspace = args.workspace as WorkspaceId;
		const machine = args.machine as ThingId;
		// The machine rule first, even for joiners: reachMachine does not check
		// the caller, and a shared scan must not leak to someone without access.
		const answer = await machineAnswer(things, workspace, machine, caller, ctx);
		checkMachine(machine, caller, answer);
		const joined = inFlightByKey.get(key);
		if (joined) return joined.promise;
		if ([...active.values()].some((scan) => scan.machine === args.machine)) {
			throw invalid("args", "daisy: a scan is already running on this machine", {
				message: messages.message("busyMachine"),
			});
		}

		const controller = new AbortController();
		let resolveScan!: (result: ScanResult) => void;
		let rejectScan!: (error: unknown) => void;
		const promise = new Promise<ScanResult>((resolve, reject) => {
			resolveScan = resolve;
			rejectScan = reject;
		});
		// Joiners await the same promise; a rejection with no joiner is still
		// delivered to the first caller, so silence the duplicate channel.
		promise.catch(() => {});
		const scan: ActiveScan = {
			scanId: args.scanId,
			machine: args.machine,
			key,
			ownerKey: callerKeyOf(caller),
			startedAt: new Date().toISOString(),
			phase: "Connecting",
			entries: 0,
			controller,
			promise,
		};
		active.set(args.scanId, scan);
		inFlightByKey.set(key, scan);
		notifyProgress();
		for (const [session, state] of sessions) {
			if (sessionMatches(session, state, workspace, key)) {
				state.updating = true;
				publishSession(session);
			}
		}
		try {
			const reachCtx = withAbortSignal(
				AbortSignal.any([
					...(ctx.abortSignal ? [ctx.abortSignal] : []),
					controller.signal,
					AbortSignal.timeout(REACH_TIMEOUT_MS),
				]),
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
			const outcome = await scanHost(
				machineHost,
				{
					root,
					depth: options.depth,
					ignoreDefaults: options.ignoreDefaults,
					extraIgnores: options.extraIgnores,
					oneFileSystem: options.oneFileSystem,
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
			const previousId = latestByKey.get(key);
			const previous = previousId ? snapshots.get(previousId) : undefined;
			const diff = previous
				? diffSnapshots(previous.nodes, outcome.nodes)
				: { changed: [], changedCount: 0, totalDeltaBytes: 0 };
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
				depth: options.depth,
				nodes: outcome.nodes.map((node) => ({ ...node })),
				truncated: outcome.truncated,
				skipped: outcome.skipped,
				warnings: outcome.warnings.slice(0, 20),
				trigger,
				previousScanId: previous?.scanId ?? null,
				changedCount: diff.changedCount,
				totalDeltaBytes: diff.totalDeltaBytes,
				changed: diff.changed,
			};
			retain(result, key);
			publishSnapshot(result, workspace, key);
			resolveScan(result);
			return result;
		} catch (error) {
			rejectScan(error);
			for (const [session, state] of sessions) {
				if (sessionMatches(session, state, workspace, key)) {
					state.updating = false;
					state.lastError = error instanceof Error ? error.message : String(error);
					publishSession(session);
				}
			}
			throw error;
		} finally {
			active.delete(args.scanId);
			if (inFlightByKey.get(key) === scan) inFlightByKey.delete(key);
			notifyProgress();
		}
	}

	function previousSizes(result: ScanResult): Map<string, number> | undefined {
		const previous = result.previousScanId ? snapshots.get(result.previousScanId) : undefined;
		return previous ? sizesByPath(previous.nodes) : undefined;
	}

	function summarise(result: ScanResult): ScanSummary {
		const infos = segmentInfos(result.nodes, previousSizes(result));
		return {
			scanId: result.scanId,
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
			changedCount: result.changedCount,
			totalDeltaBytes: result.totalDeltaBytes,
			largest: largestEntries(result.nodes, 15).map((node) => {
				const info = infos.get(node.path)!;
				return {
					id: info.id,
					path: info.path,
					name: info.name,
					kind: info.kind,
					depth: info.depth,
					sizeBytes: info.sizeBytes,
					sizeLabel: info.sizeLabel,
					sharePercent: info.shareRootPercent,
					shareParentPercent: info.shareParentPercent,
					childrenCount: info.childrenCount,
					...(info.deltaBytes !== undefined ? { deltaBytes: info.deltaBytes } : {}),
				};
			}),
		};
	}

	/** A retained snapshot the caller may read, or null. Read access is enough. */
	async function readableSnapshot(
		workspace: WorkspaceId,
		machine: string,
		scanId: string | undefined,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<ScanResult | null> {
		const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
		if (machineAccess(caller, answer) === "none") {
			throw forbidden("daisy: no access to this machine here");
		}
		const id = scanId ?? latestByMachine.get(machine);
		const result = id ? snapshots.get(id) : undefined;
		return result && result.machine === machine ? result : null;
	}

	async function segmentsFor(
		args: SegmentQueryArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<SegmentPageResult | null> {
		const result = await readableSnapshot(
			args.workspace as WorkspaceId,
			args.machine,
			args.scanId,
			caller,
			ctx,
			things,
		);
		if (!result) return null;
		const page = listSegments(
			result.nodes,
			{
				parentPath: args.parentPath,
				query: args.query,
				sort: args.sort,
				offset: args.offset,
				limit: args.limit,
				includeRoot: args.includeRoot,
			},
			previousSizes(result),
		);
		return {
			scanId: result.scanId,
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			scannedAt: result.scannedAt,
			total: page.total,
			offset: page.offset,
			segments: page.segments.map((segment) => ({ ...segment })),
		};
	}

	async function segmentFor(
		args: SegmentDetailQueryArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<SegmentDetailResult | null> {
		const result = await readableSnapshot(
			args.workspace as WorkspaceId,
			args.machine,
			args.scanId,
			caller,
			ctx,
			things,
		);
		if (!result) return null;
		const detail = segmentDetail(result.nodes, args.segmentId, previousSizes(result), args.limit);
		if (!detail) return null;
		return {
			scanId: result.scanId,
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			scannedAt: result.scannedAt,
			totalBytes: result.totalBytes,
			capacityBytes: result.capacityBytes,
			freeBytes: result.freeBytes,
			segment: { ...detail.segment },
			parent: detail.parent ? { ...detail.parent } : null,
			children: detail.children.map((segment) => ({ ...segment })),
			largestDescendants: detail.largestDescendants.map((segment) => ({ ...segment })),
		};
	}

	// --- Live updates: one watcher or poller per watch key, driven by leases. ---

	function liveLeases(entry: WatchEntry, now = Date.now()): ViewerLease[] {
		return [...entry.leases.values()].filter((lease) => lease.expiresAt > now && lease.live && lease.row.visible);
	}

	function stopWatch(entry: WatchEntry): void {
		clearTimeout(entry.timer);
		clearTimeout(entry.debounce);
		entry.timer = undefined;
		entry.debounce = undefined;
		const stop = entry.watcherStop;
		entry.watcherStop = undefined;
		entry.watching = false;
		if (stop) void stop().catch(() => {});
	}

	async function updateCycle(entry: WatchEntry, trigger: Trigger): Promise<void> {
		const leases = liveLeases(entry).filter((lease) => lease.accessUse);
		if (leases.length === 0 || !thingsRef || !keepRef) return;
		if ([...active.values()].some((scan) => scan.machine === entry.machine)) {
			// A manual/agent scan is running; retry shortly so a watch change that
			// landed during it is not lost until the safety poll.
			clearTimeout(entry.debounce);
			entry.debounce = setTimeout(() => void updateCycle(entry, trigger), WATCH_DEBOUNCE_MS);
			entry.debounce.unref?.();
			return;
		}
		const lease = leases[0]!;
		// Access is rechecked every cycle: a revoked Use stops updates.
		const answer = await machineAnswer(
			thingsRef,
			entry.workspace,
			entry.machine as ThingId,
			lease.caller,
			BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>,
		).catch(() => undefined);
		if (machineAccess(lease.caller, answer) !== "use") {
			entry.lastError = "Live updates paused: no viewer with Use access is watching.";
			scheduleWatch(entry, true);
			publishAllSessions();
			return;
		}
		try {
			await runScan(
				{
					scanId: `${trigger}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
					workspace: entry.workspace,
					machine: entry.machine,
					root: entry.root,
					depth: entry.options.depth,
					ignoreDefaults: entry.options.ignoreDefaults,
					extraIgnores: [...entry.options.extraIgnores],
					oneFileSystem: entry.options.oneFileSystem,
				},
				lease.caller,
				BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>,
				thingsRef,
				keepRef,
				trigger,
			);
			entry.failures = 0;
			entry.lastError = null;
			entry.lastScanAt = Date.now();
		} catch (error) {
			entry.failures += 1;
			entry.lastError = error instanceof Error ? error.message : String(error);
		} finally {
			scheduleWatch(entry, true);
			publishAllSessions();
		}
	}

	function scheduleWatch(entry: WatchEntry, force = false): void {
		const leases = liveLeases(entry);
		if (leases.length === 0 || !leases.some((lease) => lease.accessUse)) {
			stopWatch(entry);
			if (entry.leases.size === 0) watches.delete(entry.key);
			return;
		}
		const delay = entry.watching
			? WATCH_SAFETY_POLL_MS
			: nextPollDelayMs({
					requestedSeconds: leases.map((lease) => lease.pollSeconds),
					consecutiveFailures: entry.failures,
					liveLeases: leases.length,
				});
		if (delay === undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
			return;
		}
		// Heartbeats reconcile often; keep the existing due time unless forced
		// (after a cycle) or a shorter interval was newly requested.
		const dueAt = Date.now() + delay;
		if (!force && entry.timer && entry.timerDueAt <= dueAt) return;
		clearTimeout(entry.timer);
		entry.timerDueAt = dueAt;
		entry.timer = setTimeout(
			() => {
				entry.timer = undefined;
				void updateCycle(entry, entry.watching ? "watch" : "poll");
			},
			Math.max(0, dueAt - Date.now()),
		);
		entry.timer.unref?.();
	}

	/** Starts a filesystem watch for This device; remote machines poll instead. */
	async function ensureWatcher(entry: WatchEntry): Promise<void> {
		if (entry.watcherStop || entry.watchFailed || entry.kind !== THIS_DEVICE_KIND) return;
		if (!thingsRef || !keepRef) return;
		if (liveLeases(entry).filter((lease) => lease.accessUse).length === 0) return;
		if (entry.watcherPromise) return entry.watcherPromise;
		entry.watcherPromise = startWatcher(entry).finally(() => {
			entry.watcherPromise = undefined;
			// A start that was abandoned because leases lapsed mid-flight retries
			// once if viewers have since returned.
			if (
				!entry.watcherStop &&
				!entry.watchFailed &&
				entry.kind === THIS_DEVICE_KIND &&
				liveLeases(entry).some((lease) => lease.accessUse)
			) {
				void ensureWatcher(entry);
			}
		});
		return entry.watcherPromise;
	}

	async function startWatcher(entry: WatchEntry): Promise<void> {
		if (!thingsRef || !keepRef) return;
		try {
			const host = await reachMachine(
				thingsRef,
				keepRef,
				entry.workspace,
				entry.machine as ThingId,
				BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>,
			);
			if (!host) throw new Error("machine not available");
			const root = expandRoot(entry.root, host.home, host.platform);
			const exactIgnores = entry.options.ignoreDefaults
				? ["node_modules", ".git", ".svn", "__pycache__", "dist", ".next", ".turbo", "coverage"]
				: [];
			const watched = await host.env.watch(
				[{ path: root, recursive: true, exclude: { names: exactIgnores } }],
				(change) => {
					if (change.kind === "failed") {
						entry.watchFailed = true;
						entry.watching = false;
						entry.watcherStop = undefined;
						entry.lastError = "Filesystem watch stopped; polling instead.";
						scheduleWatch(entry);
						publishAllSessions();
						return;
					}
					clearTimeout(entry.debounce);
					entry.debounce = setTimeout(() => void updateCycle(entry, "watch"), WATCH_DEBOUNCE_MS);
					entry.debounce.unref?.();
				},
				BACKGROUND_CONTEXT,
			);
			if (!watched.ok) throw new Error(watched.error.message);
			if (watches.get(entry.key) !== entry || !liveLeases(entry).some((lease) => lease.accessUse)) {
				// Everyone left while the watcher was starting; do not leak it.
				await watched.value.stop(BACKGROUND_CONTEXT).catch(() => {});
				entry.watching = false;
				return;
			}
			entry.watcherStop = () => watched.value.stop(BACKGROUND_CONTEXT);
			entry.watching = true;
			entry.lastError = null;
		} catch (error) {
			entry.watchFailed = true;
			entry.watching = false;
			entry.lastError = `Filesystem watch unavailable (${error instanceof Error ? error.message : String(error)}); polling instead.`;
		}
		scheduleWatch(entry);
		publishAllSessions();
	}

	function reconcileWatch(entry: WatchEntry): void {
		const now = Date.now();
		for (const [id, lease] of entry.leases) {
			if (lease.expiresAt <= now) entry.leases.delete(id);
		}
		if (entry.leases.size === 0) {
			stopWatch(entry);
			watches.delete(entry.key);
			return;
		}
		void ensureWatcher(entry).then(() => scheduleWatch(entry));
	}

	/** Registers/renews a viewer's update lease from its presence look. */
	function registerLease(session: string, lease: ViewerLease, workspace: WorkspaceId): boolean {
		const { row } = lease;
		if (!row.machine || !row.root) {
			dropLease(session, lease.id);
			return true;
		}
		const key = `${workspace}:${watchKey(row.machine, row.root, lease.options)}`;
		for (const other of [...watches.values()]) {
			if (other.key !== key && other.leases.delete(lease.id)) reconcileWatch(other);
		}
		let entry = watches.get(key);
		if (!entry) {
			if (watches.size >= MAX_WATCH_KEYS) return false;
			entry = {
				key,
				machine: row.machine,
				root: row.root,
				options: lease.options,
				workspace,
				leases: new Map(),
				kind: "",
				failures: 0,
				timer: undefined,
				timerDueAt: 0,
				debounce: undefined,
				watcherStop: undefined,
				watcherPromise: undefined,
				watching: false,
				watchFailed: false,
				lastError: null,
				lastScanAt: 0,
			};
			watches.set(key, entry);
			if (thingsRef) {
				void thingsRef
					.kindOf({ thing: row.machine as ThingId }, BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>)
					.then((kind) => {
						if (entry) {
							entry.kind = kind ?? "";
							reconcileWatch(entry);
						}
					})
					.catch(() => {});
			}
		}
		entry.leases.set(lease.id, lease);
		reconcileWatch(entry);
		return true;
	}

	function dropLease(_session: string, leaseId: string): void {
		for (const entry of [...watches.values()]) {
			if (entry.leases.delete(leaseId)) reconcileWatch(entry);
		}
	}

	// Lease sweeper: expired presence stops costing scans.
	const sweeper = setInterval(() => {
		const now = Date.now();
		let changed = false;
		for (const [session, state] of sessions) {
			for (const [id, lease] of state.viewers) {
				if (lease.expiresAt <= now) {
					state.viewers.delete(id);
					dropLease(session, id);
					changed = true;
				}
			}
			if (changed) publishSession(session);
		}
		for (const entry of [...watches.values()]) reconcileWatch(entry);
	}, 5_000);
	sweeper.unref?.();

	host.serve(
		DaisyAdmin,
		(_params, _principal, _admitted, adminSelf) => {
			const things = adminSelf.get(Things, {});
			const keep = adminSelf.registry(MachineConnections);
			thingsRef = things;
			keepRef = keep.value;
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
			const personCaller = (ctx: Ctx<PiRoamPrincipal>): Caller => {
				if (!ctx.principal) throw forbidden("daisy: sign-in required");
				return callerOfPrincipal(ctx.principal);
			};
			return {
				progress: adminSelf.derive([progressCell], ([value]) => value),
				targets: async ({ workspace }, ctx) => targets(workspace, ctx, things),
				scan: async (args, ctx) => runScan(args, personCaller(ctx), ctx, things, keep.value),
				cancel: async ({ workspace, machine, scanId }, ctx) => {
					const caller = personCaller(ctx);
					const scan = active.get(scanId);
					if (!scan || scan.machine !== machine) return { cancelled: false };
					if (scan.ownerKey !== callerKeyOf(caller)) {
						const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
						if (machineAccess(caller, answer) !== "use") return { cancelled: false };
					}
					scan.controller.abort();
					return { cancelled: true };
				},
				lastResult: async ({ workspace, machine }, ctx) =>
					readableSnapshot(workspace, machine, undefined, personCaller(ctx), ctx, things),
				result: async ({ workspace, machine, scanId }, ctx) =>
					readableSnapshot(workspace, machine, scanId, personCaller(ctx), ctx, things),
				segments: async (args, ctx) => {
					const page = await segmentsFor(args, personCaller(ctx), ctx, things);
					if (!page) {
						throw invalid("args", "daisy: no retained scan snapshot for that machine", {
							message: messages.message("noSnapshot"),
						});
					}
					return page;
				},
				segment: async (args, ctx) => segmentFor(args, personCaller(ctx), ctx, things),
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
		DaisySession,
		({ session }, principal, _admitted, sessionSelf) => {
			const things = sessionSelf.get(Things, {});
			const keep = sessionSelf.registry(MachineConnections);
			thingsRef = things;
			keepRef = keep.value;
			const state = sessionState(session);
			const caller = callerOfPrincipal(principal);
			const selfKey = callerKeyOf(caller);
			const answers = sessionSelf.get(Gives, { workspace: session, callerKey: selfKey }).answers;
			const cell = sessionSelf.writable(sharedOf(session, state));
			sessionSelf.onLive(async (ctx) => {
				const listener = (value: DaisyShared) => {
					if (!ctx.abortSignal?.aborted) cell.set(value);
				};
				state.listeners.add(listener);
				listener(sharedOf(session, state));
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) resolve();
						else ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					state.listeners.delete(listener);
				}
			});
			const accessFor = (given: Record<string, { implements?: string } | undefined>, machine: string): string => {
				if (!machine) return "none";
				const answer = given[machine];
				return machineAccess(caller, answer?.implements === Machine.name ? (answer as never) : undefined);
			};
			return {
				shared: sessionSelf.derive([cell, answers], ([value, given]) => {
					const viewAccess = value.view ? accessFor(given, value.view.machine) : "none";
					const snapshotAccess = value.snapshot ? accessFor(given, value.snapshot.machine) : "none";
					return {
						view:
							value.view && viewAccess !== "none"
								? value.view
								: value.view
									? { ...value.view, machine: "", root: "", zoomPath: [], selectedPath: null }
									: null,
						here: value.here.map((row) =>
							callerKeyOf(row.by) === selfKey || accessFor(given, row.machine) !== "none"
								? row
								: { ...row, machine: "", root: "", zoomPath: [], selectedPath: null, hoverPath: null },
						),
						snapshot: value.snapshot && snapshotAccess !== "none" ? value.snapshot : null,
						updating: value.updating,
						watching: value.watching,
						lastError: viewAccess !== "none" ? value.lastError : null,
					};
				}),
				look: async (args, ctx) => {
					if (ctx.principal?.kind !== "person") throw forbidden("daisy: signed-in people only");
					const person = callerOfPrincipal(ctx.principal);
					let accessUse = false;
					if (args.machine) {
						const answer = await machineAnswer(
							things,
							session as WorkspaceId,
							args.machine as ThingId,
							person,
							ctx,
						).catch(() => undefined);
						accessUse = machineAccess(person, answer) === "use";
					}
					const row: DaisyViewer = {
						tab: args.tab,
						by: person,
						name: ctx.principal.name ?? "",
						machine: args.machine,
						root: args.root,
						zoomPath: args.zoomPath,
						selectedPath: args.selectedPath,
						hoverPath: args.hoverPath,
						following: args.following,
						visible: args.visible,
						updatedAt: new Date().toISOString(),
					};
					const lease: ViewerLease = {
						id: `${callerKeyOf(person)}:${args.tab}`,
						row,
						expiresAt: Date.now() + LEASE_MS,
						pollSeconds: clampPollSeconds(args.pollSeconds),
						live: args.live,
						accessUse,
						caller: person,
						options: optionsOf(args),
					};
					if (state.viewers.size >= MAX_VIEWERS_PER_SESSION && !state.viewers.has(lease.id)) {
						return { ok: false };
					}
					state.viewers.set(lease.id, lease);
					if (!registerLease(session, lease, session as WorkspaceId)) {
						state.lastError = "Live updates unavailable: too many watched folders on this server.";
					}
					publishSession(session);
					return { ok: true };
				},
				leave: async ({ tab }, ctx) => {
					if (ctx.principal?.kind !== "person") return { ok: false };
					const id = `${callerKeyOf(callerOfPrincipal(ctx.principal))}:${tab}`;
					state.viewers.delete(id);
					dropLease(session, id);
					publishSession(session);
					return { ok: true };
				},
				setView: async (args, ctx) => {
					if (ctx.principal?.kind !== "person") throw forbidden("daisy: signed-in people only");
					const person = callerOfPrincipal(ctx.principal);
					const answer = await machineAnswer(things, session as WorkspaceId, args.machine as ThingId, person, ctx);
					if (machineAccess(person, answer) !== "use") {
						throw forbidden("daisy: changing the shared view needs Use access on the machine");
					}
					const current = state.view?.revision ?? 0;
					if (args.revision !== current) return { revision: current, applied: false };
					state.view = {
						revision: current + 1,
						machine: args.machine,
						root: args.root,
						depth: args.depth,
						ignoreDefaults: args.ignoreDefaults,
						extraIgnores: args.extraIgnores,
						oneFileSystem: args.oneFileSystem,
						zoomPath: args.zoomPath,
						selectedPath: args.selectedPath,
						byName: ctx.principal.name ?? "",
						updatedAt: new Date().toISOString(),
					};
					const latestId = latestByKey.get(watchKey(args.machine, args.root, optionsOf(args)));
					const latest = latestId ? snapshots.get(latestId) : undefined;
					state.snapshot = latest ? snapshotMeta(latest) : null;
					state.updating = false;
					state.lastError = null;
					publishSession(session);
					return { revision: state.view.revision, applied: true };
				},
			};
		},
		{
			admit: ({ session }, principal, admitSelf) => {
				const admitted = allow({});
				const denied = deny("daisy: no access to this session");
				if (!principal) return constant(denied);
				if (principal.kind === "server") return constant(admitted);
				if (principal.kind === "worker") {
					return constant(principal.session === session ? admitted : denied);
				}
				const caller = callerOfPrincipal(principal);
				const { answer } = admitSelf.get(SessionAccess, { session, callerKey: callerKeyOf(caller) });
				return admitSelf.derive([answer], ([given]) => (given?.ticks.includes("read") ? admitted : denied));
			},
		},
	);

	host.serve(
		DaisyService,
		(_params, principal, { session }, svcSelf) => {
			const things = svcSelf.get(Things, {});
			const keep = svcSelf.registry(MachineConnections);
			thingsRef = things;
			keepRef = keep.value;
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
				segments: async (args, ctx) =>
					segmentsFor({ ...args, workspace: session as WorkspaceId }, callerOfPrincipal(principal), ctx, things),
				segment: async (args, ctx) =>
					segmentFor({ ...args, workspace: session as WorkspaceId }, callerOfPrincipal(principal), ctx, things),
				cancel: async ({ scanId }) => {
					const scan = active.get(scanId);
					if (!scan || scan.ownerKey !== callerKeyOf(callerOfPrincipal(principal))) {
						return { cancelled: false };
					}
					scan.controller.abort();
					return { cancelled: true };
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
