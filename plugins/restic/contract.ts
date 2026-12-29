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
	PersonId,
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

export const RunKindSchema = oneOf("init", "snapshots", "backup", "check", "forget", "restore");
export type RunKind = Static<typeof RunKindSchema>;

export const RunProgressSchema = obj({
	startedAt: int({ min: 0 }),
	percent: union([int({ min: 0, max: 100 }), nul()]),
	filesDone: union([int({ min: 0 }), nul()]),
	totalFiles: union([int({ min: 0 }), nul()]),
});
export type RunProgress = Static<typeof RunProgressSchema>;

const ConfigRevision = int({ min: 0 });

const ScheduleRevision = str({ min: 36, max: 36 });
const ScheduleTimestamp = int({ min: 0 });
const ScheduleOutcomeSchema = oneOf("missed", "interrupted", "busy", "blocked", "succeeded", "failed");
const ScheduleAuditSchema = arr(
	obj({ at: ScheduleTimestamp, outcome: ScheduleOutcomeSchema, authorizer: union([PersonId, nul()]) }),
	{ max: 20 },
);
export type ScheduleAudit = Static<typeof ScheduleAuditSchema>;
export const ScheduleStatusSchema = obj({
	cron: str({ min: 1, max: 128 }),
	timezone: str({ min: 1, max: 100 }),
	revision: ScheduleRevision,
	configRevision: ConfigRevision,
	nextAt: union([ScheduleTimestamp, nul()]),
	running: bool(),
	last: union([obj({ at: ScheduleTimestamp, outcome: ScheduleOutcomeSchema }), nul()]),
});
export type ScheduleStatus = Static<typeof ScheduleStatusSchema>;

export const MAX_PRUNE_IDS = 200;
const PrunePreviewId = str({ min: 36, max: 36 });
const PrunePreviewSchema = obj({
	previewId: union([PrunePreviewId, nul()]),
	expiresAt: int({ min: 0 }),
	snapshotIds: arr(str({ min: 64, max: 64 }), { max: MAX_PRUNE_IDS }),
});
export type PrunePreview = Static<typeof PrunePreviewSchema>;

const RunRecordFields = {
	kind: RunKindSchema,
	startedAt: int({ min: 0 }),
	finishedAt: int({ min: 0 }),
	ok: bool(),
	exitCode: int(),
	summary: str({ max: 512 }),
};
const RunRecordV1Schema = obj(RunRecordFields);
// Earlier records did not distinguish background and manual runs. Never infer attribution.
export const RunRecordSchema = obj({ ...RunRecordFields, trigger: opt(oneOf("manual", "scheduled")) });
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
const RepositorySummaryFields = {
	configRevision: ConfigRevision,
	repository: str({ max: 2048 }),
	machine: MachineId,
	paths: arr(str({ max: 4096 }), { max: 64 }),
	retention: RetentionSchema,
	credentialConfigured: bool(),
	running: union([RunKindSchema, nul()]),
	progress: union([RunProgressSchema, nul()]),
	snapshots: arr(SnapshotRowSchema, { max: 200 }),
	snapshotsAt: union([int({ min: 0 }), nul()]),
};
const RepositorySummaryV1Schema = obj({ ...RepositorySummaryFields, history: arr(RunRecordV1Schema, { max: 20 }) });
export const RepositorySummarySchema = obj({ ...RepositorySummaryFields, history: arr(RunRecordSchema, { max: 20 }) });
export type RepositorySummary = Static<typeof RepositorySummarySchema>;

export const RepositoryInputSchema = obj({
	repository: str({ min: 1, max: 2048 }),
	machine: MachineId,
	paths: arr(str({ min: 1, max: 4096 }), { max: 64 }),
	retention: RetentionSchema,
	credentialHandle: opt(CredentialHandle),
});
export type RepositoryInput = Static<typeof RepositoryInputSchema>;

export const SetRepositorySchema = obj({
	expectedRevision: ConfigRevision,
	repository: opt(str({ min: 1, max: 2048 })),
	machine: opt(MachineId),
	paths: opt(arr(str({ min: 1, max: 4096 }), { max: 64 })),
	retention: opt(RetentionSchema),
});
export type SetRepository = Static<typeof SetRepositorySchema>;

/** The repository view (`rcarmo.restic.repository`). */
export const RepositoryView = resticPlugin.view("repository");

/**
 * An encrypted Restic repository run on a target machine (`rcarmo.restic.repository`).
 * - `Read` (Viewer+): summary, cached snapshots, run history.
 * - `Run backups` (Participant+, people and agents): list snapshots, back up, check.
 * - `Prune and restore` (Editor+, people only): review and remove exact snapshot IDs,
 *   or restore to a new folder. The server verifies each confirmation.
 * - `Edit` (Editor+, people only): repository, machine, paths, retention, credential, init.
 */
const RepositoryKindV1 = resticPlugin.thing("repository", {
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: {
		summary: RepositorySummaryV1Schema,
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
		restore: method(
			obj({
				snapshotId: str({ min: 64, max: 64 }),
				expectedRevision: ConfigRevision,
				target: str({ min: 1, max: 4096 }),
				confirm: str({ max: 64 }),
			}),
			RunResultSchema,
		),
		init: method(obj({ confirm: str({ max: 64 }), expectedRevision: ConfigRevision }), RunResultSchema),
		setRepository: method(SetRepositorySchema, RepositorySummaryV1Schema),
		setCredential: method(
			obj({ credentialHandle: CredentialHandle, expectedRevision: ConfigRevision }),
			RepositorySummaryV1Schema,
		),
		clearCredential: method(obj({ expectedRevision: ConfigRevision }), RepositorySummaryV1Schema),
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
		destructive: {
			label: messages.message("tickDestructive"),
			for: "people",
			gives: ["run", "previewPrune", "forgetPrune", "restore"],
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

const RepositoryKindV2 = RepositoryKindV1.evolve((e) =>
	e
		.addState("schedule", union([ScheduleStatusSchema, nul()]))
		.addMethod(
			"setSchedule",
			obj({
				expectedRevision: ConfigRevision,
				expectedSchedule: union([ScheduleRevision, nul()]),
				cron: str({ min: 1, max: 128 }),
				timezone: str({ min: 1, max: 100 }),
			}),
			ScheduleRevision,
		)
		.addMethod("pauseSchedule", obj({ expectedSchedule: ScheduleRevision }), ScheduleRevision)
		// Only the server can dispatch. The implementation also checks the durable claim.
		.addMethod(
			"fireScheduledBackup",
			obj({ token: ScheduleRevision }),
			oneOf("busy", "blocked", "succeeded", "failed", "interrupted"),
		)
		.changeTick("read", { gives: ["summary", "schedule"] })
		.changeTick("edit", {
			gives: [
				"destructive",
				"init",
				"setRepository",
				"setCredential",
				"clearCredential",
				"setSchedule",
				"pauseSchedule",
				"fireScheduledBackup",
			],
		}),
);

export const RepositoryKind = RepositoryKindV2.evolve((e) =>
	e
		.state("summary", RepositorySummarySchema)
		.result("setRepository", RepositorySummarySchema)
		.result("setCredential", RepositorySummarySchema)
		.result("clearCredential", RepositorySummarySchema)
		.addState("scheduleAudit", ScheduleAuditSchema)
		.changeTick("edit", {
			gives: [
				"destructive",
				"init",
				"setRepository",
				"setCredential",
				"clearCredential",
				"setSchedule",
				"pauseSchedule",
				"fireScheduledBackup",
				"scheduleAudit",
			],
		}),
);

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
