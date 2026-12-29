// Shared schemas and the `rcarmo.restic.repository` Thing contract.
// Plaintext credentials never enter the Thing's input, state, or worker memory: a person stages one
// through `ResticDraft`, the server seals it in `pi.secrets`, and only `credentialConfigured` is shown.

import {
	arr,
	bool,
	editor,
	type IdOf,
	int,
	map,
	method,
	nul,
	obj,
	oneOf,
	opt,
	participant,
	Server,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { resticPlugin } from "./plugin.ts";
import { MAX_BACKUP_OPTIONS, MAX_RESTORE_SELECTION, MAX_SNAPSHOT_ROWS } from "./validate.ts";

export { messages } from "./messages.ts";

/** One-time opaque handle referencing a credential staged in server memory by a signed-in person. */
export const CredentialHandle = str({ min: 16, max: 128 });
export type CredentialHandle = Static<typeof CredentialHandle>;

export const RetentionSchema = obj({
	keepLast: int({ min: 0, max: 10_000 }),
	keepDaily: int({ min: 0, max: 10_000 }),
	keepWeekly: int({ min: 0, max: 10_000 }),
	keepMonthly: int({ min: 0, max: 10_000 }),
});
export type Retention = Static<typeof RetentionSchema>;

export const SnapshotRowSchema = obj({
	id: str({ max: 64 }),
	shortId: str({ max: 64 }),
	time: str({ max: 64 }),
	hostname: str({ max: 256 }),
	paths: arr(str({ max: 4096 }), { max: 64 }),
	tags: arr(str({ max: 256 }), { max: 32 }),
});
export type SnapshotRow = Static<typeof SnapshotRowSchema>;

export const RunKindSchema = oneOf("init", "snapshots", "backup", "check", "forget", "restore", "browse", "diff");
export type RunKind = Static<typeof RunKindSchema>;

export const RunProgressSchema = obj({
	startedAt: int({ min: 0 }),
	percent: union([int({ min: 0, max: 100 }), nul()]),
	filesDone: union([int({ min: 0 }), nul()]),
	totalFiles: union([int({ min: 0 }), nul()]),
});
export type RunProgress = Static<typeof RunProgressSchema>;

const ConfigRevision = int({ min: 0 });

export const MAX_PRUNE_IDS = 200;
const FullId = str({ min: 64, max: 64 });
const SnapshotPath = str({ min: 1, max: 4096 });
const BackupOptionList = arr(str({ min: 1, max: 256 }), { max: MAX_BACKUP_OPTIONS });
const ReviewedPaths = arr(SnapshotPath, { min: 1, max: MAX_RESTORE_SELECTION });
const SelectionId = str({ min: 36, max: 36 });
const SnapshotEntrySchema = obj({
	path: SnapshotPath,
	kind: oneOf("file", "directory", "symlink", "other"),
	size: union([int({ min: 0 }), nul()]),
});
export type SnapshotEntry = Static<typeof SnapshotEntrySchema>;
const SnapshotChangeSchema = obj({ path: SnapshotPath, modifier: str({ min: 1, max: 6 }) });
export type SnapshotChange = Static<typeof SnapshotChangeSchema>;
const SnapshotListingSchema = obj({ entries: arr(SnapshotEntrySchema, { max: MAX_SNAPSHOT_ROWS }), partial: bool() });
export type SnapshotListing = Static<typeof SnapshotListingSchema>;
const SnapshotDiffSchema = obj({ changes: arr(SnapshotChangeSchema, { max: MAX_SNAPSHOT_ROWS }), partial: bool() });
export type SnapshotDiff = Static<typeof SnapshotDiffSchema>;
const RestoreSelectionSchema = obj({ selectionId: SelectionId, expiresAt: int({ min: 0 }), paths: ReviewedPaths });
export type RestoreSelection = Static<typeof RestoreSelectionSchema>;
const PrunePreviewId = str({ min: 36, max: 36 });
const PrunePreviewSchema = obj({
	previewId: union([PrunePreviewId, nul()]),
	expiresAt: int({ min: 0 }),
	snapshotIds: arr(str({ min: 64, max: 64 }), { max: MAX_PRUNE_IDS }),
});
export type PrunePreview = Static<typeof PrunePreviewSchema>;

export const RunRecordSchema = obj({
	kind: RunKindSchema,
	startedAt: int({ min: 0 }),
	finishedAt: int({ min: 0 }),
	ok: bool(),
	exitCode: int(),
	summary: str({ max: 512 }),
});
export type RunRecord = Static<typeof RunRecordSchema>;

export const RunResultSchema = obj({
	kind: RunKindSchema,
	ok: bool(),
	exitCode: int(),
	summary: str({ max: 512 }),
	snapshotId: opt(str({ max: 64 })),
});
export type RunResult = Static<typeof RunResultSchema>;

/** What every reader sees: where the repository is, what it backs up, and how runs went. No secrets. */
export const RepositorySummarySchema = obj({
	configRevision: ConfigRevision,
	repository: str({ max: 2048 }),
	machine: MachineId,
	paths: arr(str({ max: 4096 }), { max: 64 }),
	retention: RetentionSchema,
	excludes: BackupOptionList,
	tags: BackupOptionList,
	credentialConfigured: bool(),
	running: union([RunKindSchema, nul()]),
	progress: union([RunProgressSchema, nul()]),
	snapshots: arr(SnapshotRowSchema, { max: 200 }),
	snapshotsAt: union([int({ min: 0 }), nul()]),
	history: arr(RunRecordSchema, { max: 20 }),
});
export type RepositorySummary = Static<typeof RepositorySummarySchema>;

export const RepositoryInputSchema = obj({
	repository: str({ min: 1, max: 2048 }),
	machine: MachineId,
	paths: arr(str({ min: 1, max: 4096 }), { max: 64 }),
	retention: RetentionSchema,
	excludes: opt(BackupOptionList),
	tags: opt(BackupOptionList),
	credentialHandle: opt(CredentialHandle),
});
export type RepositoryInput = Static<typeof RepositoryInputSchema>;

export const SetRepositorySchema = obj({
	expectedRevision: ConfigRevision,
	repository: opt(str({ min: 1, max: 2048 })),
	machine: opt(MachineId),
	paths: opt(arr(str({ min: 1, max: 4096 }), { max: 64 })),
	retention: opt(RetentionSchema),
	excludes: opt(BackupOptionList),
	tags: opt(BackupOptionList),
});
export type SetRepository = Static<typeof SetRepositorySchema>;

/** The repository view (`rcarmo.restic.repository`). */
export const RepositoryView = resticPlugin.view("repository");

/**
 * An encrypted Restic repository run on a target machine (`rcarmo.restic.repository`).
 * - `Read` (Viewer+): summary, cached snapshots, run history.
 * - `Run backups` (Participant+, people and agents): list snapshots, back up, check.
 * - `Inspect snapshots` (Viewer+, people only): browse folders and compare snapshots.
 * - `Prune and restore` (Editor+, people only): review and remove exact snapshot IDs,
 *   or review and restore selected paths or a whole snapshot to a new folder.
 * - `Edit` (Editor+, people only): repository, machine, paths, excludes, tags, retention, credential, init.
 */
export const RepositoryKind = resticPlugin.thing("repository", {
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: {
		summary: RepositorySummarySchema,
	},
	methods: {
		listSnapshots: method(obj({}), obj({ snapshots: arr(SnapshotRowSchema, { max: 200 }) })),
		backup: method(obj({}), RunResultSchema),
		check: method(obj({}), RunResultSchema),
		previewPrune: method(obj({ expectedRevision: ConfigRevision }), PrunePreviewSchema),
		forgetPrune: method(
			obj({ confirm: str({ max: 64 }), expectedRevision: ConfigRevision, previewId: PrunePreviewId }),
			RunResultSchema,
		),
		browseSnapshot: method(
			obj({ snapshotId: FullId, directory: SnapshotPath, expectedRevision: ConfigRevision }),
			SnapshotListingSchema,
		),
		diffSnapshots: method(
			obj({ snapshotId: FullId, otherSnapshotId: FullId, expectedRevision: ConfigRevision }),
			SnapshotDiffSchema,
		),
		previewRestore: method(
			obj({ snapshotId: FullId, paths: ReviewedPaths, expectedRevision: ConfigRevision }),
			RestoreSelectionSchema,
		),
		restore: method(
			obj({
				snapshotId: FullId,
				selectionId: opt(SelectionId),
				expectedRevision: ConfigRevision,
				target: str({ min: 1, max: 4096 }),
				confirm: str({ max: 64 }),
			}),
			RunResultSchema,
		),
		init: method(obj({ confirm: str({ max: 64 }), expectedRevision: ConfigRevision }), RunResultSchema),
		setRepository: method(SetRepositorySchema, RepositorySummarySchema),
		setCredential: method(
			obj({ credentialHandle: CredentialHandle, expectedRevision: ConfigRevision }),
			RepositorySummarySchema,
		),
		clearCredential: method(obj({ expectedRevision: ConfigRevision }), RepositorySummarySchema),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["summary"],
			atLeast: viewer,
		},
		run: {
			label: messages.message("tickRun"),
			gives: ["read", "listSnapshots", "backup", "check"],
			atLeast: participant,
		},
		inspect: {
			label: messages.message("tickInspect"),
			for: "people",
			gives: ["read", "browseSnapshot", "diffSnapshots"],
			atLeast: viewer,
		},
		destructive: {
			label: messages.message("tickDestructive"),
			for: "people",
			gives: ["run", "inspect", "previewPrune", "forgetPrune", "previewRestore", "restore"],
			atLeast: editor,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["destructive", "init", "setRepository", "setCredential", "clearCredential"],
			atLeast: editor,
		},
	},
	input: RepositoryInputSchema,
});

export type RepositoryId = IdOf<typeof RepositoryKind>;
export const RepositoryId = str<RepositoryId>();

/**
 * Person-only credential staging on the server. The password and cloud env entries are held in
 * server memory under a short-lived one-time handle and sealed into `pi.secrets` when the
 * repository is made or its credential replaced; they never enter Thing input or state.
 */
export const ResticDraft = resticPlugin.remote("draft", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		stageCredential: method(
			obj({
				password: str({ min: 1, max: 4096 }),
				env: opt(map(str({ max: 8192 }))),
			}),
			obj({ credentialHandle: CredentialHandle }),
		),
		dropCredential: method(obj({ credentialHandle: CredentialHandle }), obj({ dropped: bool() })),
	},
});
