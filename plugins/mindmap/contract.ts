import {
	arr,
	bool,
	checkValue,
	int,
	isFullPath,
	lit,
	method,
	num,
	obj,
	oneOf,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	FindFilesInputSchema,
	FindFilesResultSchema,
	TypeaheadItemSchema,
} from "../../shared/workspace-finder/schema.ts";
import { mindmapPlugin } from "./plugin.ts";
import { MINDMAP_MAX_BYTES } from "./yaml-codec.ts";

export { messages } from "./messages.ts";
export {
	isMindmapPath,
	MINDMAP_LAYOUTS,
	MINDMAP_MAX_BYTES,
	MINDMAP_MAX_COORD,
	MINDMAP_MAX_DEPTH,
	MINDMAP_MAX_LINKS,
	MINDMAP_MAX_NODES,
	type MindmapDiagnostic,
	type MindmapDocument,
	type MindmapLayout,
	type MindmapLink,
	type MindmapNode,
	type MindmapParseResult,
	type MindmapPosition,
	type MindmapSide,
	parseMindmapYaml,
	serializeMindmapYaml,
	validateMindmapDocument,
} from "./yaml-codec.ts";

export { FindFilesInputSchema, FindFilesResultSchema, TypeaheadItemSchema };

const revisionSchema = str({ min: 64, max: 64 });

export const MindmapDiagnosticSchema = obj({
	severity: lit("error"),
	message: str(),
	line: opt(int({ min: 1 })),
	column: opt(int({ min: 1 })),
	path: opt(str()),
});

export const MindmapFileSnapshotSchema = obj({
	machine: MachineId,
	path: str({ min: 1 }),
	content: str(),
	size: int({ min: 0 }),
	mtimeMs: num(),
	revision: revisionSchema,
	writable: bool(),
	valid: bool(),
	diagnostics: arr(MindmapDiagnosticSchema),
});
export type MindmapFileSnapshot = Static<typeof MindmapFileSnapshotSchema>;

export const MindmapResolvedTargetSchema = obj({
	machine: MachineId,
	resolvedPath: str(),
	kind: oneOf("mindmap", "other-file", "directory", "missing"),
});
export type MindmapResolvedTarget = Static<typeof MindmapResolvedTargetSchema>;

export const MindmapSaveResultSchema = union([
	obj({
		ok: lit(true),
		path: str(),
		size: int({ min: 0 }),
		mtimeMs: num(),
		revision: revisionSchema,
	}),
	obj({
		ok: lit(false),
		conflict: lit(true),
		reason: oneOf("busy", "missing", "stale"),
		error: str(),
		remoteContent: opt(str()),
		remoteMtimeMs: opt(num()),
		remoteRevision: opt(revisionSchema),
		remoteValid: opt(bool()),
	}),
]);
export type MindmapSaveResult = Static<typeof MindmapSaveResultSchema>;

export const MindmapService = mindmapPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		findFiles: method(FindFilesInputSchema, FindFilesResultSchema),
		resolveTarget: method(
			obj({
				workspace: WorkspaceId,
				machine: MachineId,
				folder: opt(str({ max: 4096 })),
				path: str({ min: 1, max: 4096 }),
				expectedCanonicalPath: opt(str({ min: 1, max: 4096 })),
			}),
			MindmapResolvedTargetSchema,
		),
		readFile: method(
			obj({
				workspace: WorkspaceId,
				machine: MachineId,
				folder: opt(str({ max: 4096 })),
				path: str({ min: 1, max: 4096 }),
				expectedCanonicalPath: opt(str({ min: 1, max: 4096 })),
			}),
			MindmapFileSnapshotSchema,
		),
		saveFile: method(
			obj({
				workspace: WorkspaceId,
				machine: MachineId,
				path: str({ min: 1, max: 4096 }),
				content: str({ max: MINDMAP_MAX_BYTES }),
				expectedRevision: revisionSchema,
				expectedCanonicalPath: opt(str({ min: 1, max: 4096 })),
			}),
			MindmapSaveResultSchema,
		),
	},
});

export const MindmapPaneCloseEvent = obj({
	id: int({ min: 1 }),
	machine: opt(MachineId),
	path: opt(str({ min: 1, max: 2048 })),
});
export type MindmapPaneCloseEvent = Static<typeof MindmapPaneCloseEvent>;

export const MindmapPaneClose = mindmapPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: MindmapPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

export interface MindmapSpot {
	readonly machine: MachineId;
	readonly path: string;
}

export const MINDMAP_PANE_ID = mindmapPlugin.id("pane");

export function encodeMindmapShowSpot(spot: MindmapSpot): string {
	return `${spot.machine}:${spot.path}`;
}

export function decodeMindmapShowSpot(raw: string): MindmapSpot | undefined {
	const sep = raw.indexOf(":");
	if (sep <= 0) return undefined;
	const machine = raw.slice(0, sep);
	const path = raw.slice(sep + 1);
	if (checkValue(MachineId, machine) !== undefined || !isFullPath(path)) {
		return undefined;
	}
	return { machine: machine as MachineId, path };
}
