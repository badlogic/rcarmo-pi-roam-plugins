// Shared schemas, preferences and remotes for `rcarmo.daisy`: storage scans of any
// machine Pi Roam can connect to, drawn as a sunburst. Flat node wire format — the
// pane rebuilds the tree, so no recursive schema crosses the wire.

import {
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { DEFAULT_DEPTH, MAX_DEPTH, MAX_NODES } from "./model.ts";
import { daisyPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";
export {
	clampDepth,
	DEFAULT_DEPTH,
	DEFAULT_IGNORES,
	type FlatNode,
	flatToTree,
	formatBytes,
	largestEntries,
	MAX_DEPTH,
	MAX_NODES,
	type NodeKind,
	type TreeNode,
	validateRoot,
} from "./model.ts";

/** Personal preference toggling whether Daisy appears in session `+` menus. */
export const DaisyPanePreference = daisyPlugin.preference<boolean>("daisy-pane", {
	version: 1,
	schema: bool(),
	default: true,
});

/** Personal preference for the scan depth the pane starts with. */
export const DaisyDepthPreference = daisyPlugin.preference<number>("default-depth", {
	version: 1,
	schema: int({ min: 1, max: MAX_DEPTH }),
	default: DEFAULT_DEPTH,
});

/** Personal preference for pane rescan polling, in seconds (0 = off). */
export const DaisyPollPreference = daisyPlugin.preference<number>("poll-seconds", {
	version: 1,
	schema: union([lit(0), lit(30), lit(120)]),
	default: 0,
});

export const MachineAccessSchema = union([lit("use"), lit("read"), lit("none")]);
export type DaisyAccess = Static<typeof MachineAccessSchema>;

/** One scan target: a machine of any kind implementing `pi.environments.machine`. */
export const DaisyTargetSchema = obj({
	machine: str({ min: 1, max: 200 }),
	name: str({ max: 300 }),
	/** Machine kind, e.g. `pi.environments.this-device`; label only, never a gate. */
	kind: str({ max: 200 }),
	kindLabel: str({ max: 100 }),
	access: MachineAccessSchema,
	agentsWork: bool(),
	status: union([lit("ready"), lit("unavailable")]),
});
export type DaisyTarget = Static<typeof DaisyTargetSchema>;

export const FlatNodeSchema = obj({
	path: str({ max: 4096 }),
	name: str({ max: 1024 }),
	parent: int({ min: -1 }),
	size: num({ min: 0 }),
	kind: union([lit("dir"), lit("file"), lit("link"), lit("other")]),
	depth: int({ min: 0, max: 64 }),
	partial: bool(),
});

export const ScanResultSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	machine: str({ min: 1, max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	/** `du` = allocated disk usage; `walk` = apparent sizes from a bounded walk. */
	method: union([lit("du"), lit("walk")]),
	totalBytes: num({ min: 0 }),
	capacityBytes: union([num({ min: 0 }), nul()]),
	freeBytes: union([num({ min: 0 }), nul()]),
	scannedAt: str({ max: 40 }),
	depth: int({ min: 1, max: MAX_DEPTH }),
	nodes: arr(FlatNodeSchema, { max: MAX_NODES + 1024 }),
	truncated: bool(),
	skipped: int({ min: 0 }),
	warnings: arr(str({ max: 500 }), { max: 20 }),
});
export type ScanResult = Static<typeof ScanResultSchema>;

export const ScanArgsSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	workspace: WorkspaceId,
	machine: str({ min: 1, max: 200 }),
	root: str({ min: 1, max: 1024 }),
	depth: opt(int({ min: 1, max: MAX_DEPTH })),
	ignoreDefaults: opt(bool()),
	extraIgnores: opt(arr(str({ min: 1, max: 200 }), { max: 50 })),
	oneFileSystem: opt(bool()),
});
export type ScanArgs = Static<typeof ScanArgsSchema>;

/** Live progress for scans running on this server, whoever started them. */
export const ScanProgressSchema = obj({
	active: arr(
		obj({
			scanId: str({ max: 100 }),
			machine: str({ max: 200 }),
			root: str({ max: 1024 }),
			phase: str({ max: 100 }),
			entries: int({ min: 0 }),
			startedAt: str({ max: 40 }),
		}),
		{ max: 64 },
	),
});
export type ScanProgress = Static<typeof ScanProgressSchema>;

/** The pane's server remote. Admission is a signed-in person; machine access is
 * checked per call (`checkMachine` before any reach). */
export const DaisyAdmin = daisyPlugin.remote("admin", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({}),
	state: {
		progress: ScanProgressSchema,
	},
	methods: {
		targets: method(obj({ workspace: WorkspaceId }), arr(DaisyTargetSchema, { max: 500 })),
		scan: method(ScanArgsSchema, ScanResultSchema),
		cancel: method(obj({ scanId: str({ min: 1, max: 100 }) }), obj({ cancelled: bool() })),
		/** Last completed scan for a machine, for read-only viewers. Null when none. */
		lastResult: method(
			obj({ workspace: WorkspaceId, machine: str({ min: 1, max: 200 }) }),
			union([ScanResultSchema, nul()]),
		),
	},
});

/** Summary an agent tool returns: totals and the largest entries, not the whole tree. */
export const ScanSummarySchema = obj({
	machine: str({ max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	method: union([lit("du"), lit("walk")]),
	totalBytes: num({ min: 0 }),
	totalLabel: str({ max: 50 }),
	capacityBytes: union([num({ min: 0 }), nul()]),
	freeBytes: union([num({ min: 0 }), nul()]),
	scannedAt: str({ max: 40 }),
	truncated: bool(),
	skipped: int({ min: 0 }),
	warnings: arr(str({ max: 500 }), { max: 20 }),
	largest: arr(
		obj({
			path: str({ max: 4096 }),
			sizeBytes: num({ min: 0 }),
			sizeLabel: str({ max: 50 }),
			sharePercent: num({ min: 0, max: 100 }),
		}),
		{ max: 25 },
	),
});
export type ScanSummary = Static<typeof ScanSummarySchema>;

// A live request, not saved layout state. Reopening later cannot replay a close.
export const DaisyPaneCloseEvent = obj({});

export const DaisyPaneClose = daisyPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: DaisyPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});
