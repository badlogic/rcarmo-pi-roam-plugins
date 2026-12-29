// Shared wire schemas, spot helpers and `KanbanService` server contract for `rcarmo.kanban`.

import {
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
import { isKanbanBoardPath } from "./board-links.ts";
import { kanbanPlugin } from "./plugin.ts";

export {
	addCard,
	addLane,
	archiveCard,
	canDeleteLane,
	deleteCard,
	deleteLane,
	escapeCardLine,
	type KanbanBoardDocument,
	type KanbanCard,
	type KanbanLane,
	makeKanbanId,
	moveCard,
	moveLane,
	normalizeCardTitle,
	normalizeLaneTitle,
	parseKanbanMarkdown,
	renameLane,
	restoreArchivedCard,
	serializeKanbanMarkdown,
	toggleCardChecked,
	unescapeCardLine,
	updateCardTitle,
} from "./board-format.ts";
export {
	type BoardLinkResolution,
	type CardInlineToken,
	defaultBoardLinkLabel,
	isKanbanBoardPath,
	KANBAN_SUFFIX,
	type ParsedWikiLink,
	parseWikiLinkInner,
	resolveBoardLinkTargetPath,
	tokenizeCardInline,
} from "./board-links.ts";
export { messages } from "./messages.ts";

/** Maximum UTF-8 `.kanban.md` board size (2 MiB). */
export const KANBAN_MAX_BYTES = 2 * 1024 * 1024;

export const KANBAN_PANE_ID = kanbanPlugin.id("pane");

const RevisionSchema = str({ min: 64, max: 64 });

export const KanbanBoardSnapshotSchema = obj({
	machine: MachineId,
	path: str({ min: 1 }),
	content: str(),
	size: int({ min: 0 }),
	mtimeMs: num(),
	revision: RevisionSchema,
	writable: bool(),
	formatEditable: bool(),
	unsupportedReason: opt(str()),
});
export type KanbanBoardSnapshot = Static<typeof KanbanBoardSnapshotSchema>;

export const KanbanResolvedTargetSchema = union([
	obj({
		kind: oneOf("board", "directory", "missing"),
		machine: MachineId,
		resolvedPath: str({ min: 1 }),
	}),
	obj({
		kind: lit("invalid"),
		machine: MachineId,
		error: str(),
	}),
]);
export type KanbanResolvedTarget = Static<typeof KanbanResolvedTargetSchema>;

export const SaveBoardResultSchema = union([
	obj({
		ok: lit(true),
		path: str({ min: 1 }),
		size: int({ min: 0 }),
		mtimeMs: num(),
		revision: RevisionSchema,
	}),
	obj({
		ok: lit(false),
		reason: lit("conflict"),
		error: str(),
		remoteRevision: RevisionSchema,
		remoteMtimeMs: num(),
		remoteContent: opt(str()),
	}),
	obj({
		ok: lit(false),
		reason: oneOf("busy", "missing", "readonly"),
		error: str(),
	}),
]);
export type SaveBoardResult = Static<typeof SaveBoardResultSchema>;

export { FindFilesResultSchema as KanbanFindFilesResultSchema, TypeaheadItemSchema as KanbanTypeaheadItemSchema };
export type KanbanFindFilesResult = Static<typeof FindFilesResultSchema>;
export type KanbanTypeaheadItem = Static<typeof TypeaheadItemSchema>;

export const KanbanService = kanbanPlugin.remote("service", {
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
				baseBoardPath: opt(str({ min: 1, max: 4096 })),
				target: str({ min: 1, max: 4096 }),
			}),
			KanbanResolvedTargetSchema,
		),
		openBoard: method(
			obj({
				workspace: WorkspaceId,
				machine: MachineId,
				folder: opt(str({ max: 4096 })),
				path: str({ min: 1, max: 4096 }),
				expectedCanonicalPath: opt(str({ min: 1, max: 4096 })),
			}),
			KanbanBoardSnapshotSchema,
		),
		saveBoard: method(
			obj({
				workspace: WorkspaceId,
				machine: MachineId,
				path: str({ min: 1, max: 4096 }),
				content: str({ max: KANBAN_MAX_BYTES }),
				expectedRevision: RevisionSchema,
			}),
			SaveBoardResultSchema,
		),
	},
});

export interface KanbanSpot {
	readonly machine: MachineId;
	readonly path: string;
}

export const KanbanCloseTargetSchema = obj({
	machine: MachineId,
	path: str({ min: 1, max: 4096 }),
});
export type KanbanCloseTarget = Static<typeof KanbanCloseTargetSchema>;

// Live close request, not persisted layout state.
export const KanbanPaneCloseEvent = obj({
	id: int({ min: 1 }),
	target: opt(KanbanCloseTargetSchema),
});

export const KanbanPaneClose = kanbanPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: KanbanPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

/** Encodes a `KanbanSpot` into a single `Shows.showPart` wire value. */
export function encodeKanbanShowSpot(spot: KanbanSpot): string {
	return `${spot.machine}::${spot.path}`;
}

/** Decodes a single `Shows.showPart` wire value back into a validated `KanbanSpot`. */
export function decodeKanbanShowSpot(raw: string): KanbanSpot | undefined {
	if (!raw || !raw.includes("::")) return undefined;
	const sep = raw.indexOf("::");
	const machineRaw = raw.slice(0, sep);
	const pathRaw = raw.slice(sep + 2);
	if (checkValue(MachineId, machineRaw) !== undefined || !isFullPath(pathRaw) || !isKanbanBoardPath(pathRaw)) {
		return undefined;
	}
	return { machine: machineRaw as MachineId, path: pathRaw };
}
