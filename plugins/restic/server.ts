// Server facet for `rcarmo.restic`:
// - Serves `ResticDraft` (signed-in people only) for staging one-time credential handles.
// - Serves `RepositoryKind` (`rcarmo.restic.repository`), sealing credentials in `pi.secrets`
//   (`Secrets.put` / `withSecret` / `Secrets.keepOnly`) so they never enter worker memory,
//   browser responses, Thing input, or Thing state.
// - Runs restic on the repository's target machine through `pi.environments`
//   (`reachMachine` + the machine rule), one run per repository at a time, recording
//   structured run history on the Thing.

import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	arr,
	type Context,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	int,
	invalid,
	type JsonValue,
	nul,
	obj,
	type PiRoamPrincipal,
	PluginError,
	type Reference,
	type Static,
	str,
	type ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOf, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	machineAnswer,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	type PrunePreview,
	RepositoryKind,
	type RepositorySummary,
	type RepositorySummaryV1,
	ResticDraft,
	type RestoreSelection,
	RetentionSchema,
	type RunProgress,
	RunRecordSchema,
	SnapshotRowSchema,
} from "./contract.ts";
import { RepositoryGate } from "./gate.ts";
import { resticPlugin } from "./plugin.ts";
import { PruneReviews } from "./prune-reviews.ts";
import { RestoreSelections } from "./restore-selections.ts";
import { ResticRunError, type RunKind, type RunOutcome, runRestic } from "./runner.ts";
import { CredentialStaging, credentialBytes, parseCredentialBytes } from "./staging.ts";
import {
	EMPTY_RETENTION,
	validateBackupOptions,
	validateBackupPaths,
	validateRepositoryUri,
	validateRestoreSelection,
	validateRetention,
	validateSnapshotId,
	validateSnapshotPath,
} from "./validate.ts";

const RecordSchema = obj({
	configRevision: int({ min: 0 }),
	repository: str(),
	machine: str(),
	paths: arr(str()),
	retention: RetentionSchema,
	excludes: arr(str()),
	tags: arr(str()),
	secretToken: union([str(), nul()]),
	snapshots: arr(SnapshotRowSchema),
	snapshotsAt: union([int({ min: 0 }), nul()]),
	history: arr(RunRecordSchema),
});

type StoredRecord = Static<typeof RecordSchema>;

const EMPTY_RECORD: StoredRecord = {
	configRevision: 0,
	repository: "",
	machine: "",
	paths: [],
	retention: EMPTY_RETENTION,
	excludes: [],
	tags: [],
	secretToken: null,
	snapshots: [],
	snapshotsAt: null,
	history: [],
};

/** Keep valid pre-release settings and their existing vault binding; active runs and raw-derived caches do not migrate. */
export function migrateRepositoryRecord(old: JsonValue, from = 1): StoredRecord {
	const stored = old as unknown as Omit<StoredRecord, "configRevision" | "excludes" | "tags"> & {
		readonly configRevision?: number;
	};
	if (from === 2) return { ...stored, configRevision: stored.configRevision ?? 0, excludes: [], tags: [] };
	let repository = "";
	let paths: string[] = [];
	try {
		repository = validateRepositoryUri(stored.repository);
	} catch {
		// An old URI may contain inline credentials; don't publish it or run commands with it.
	}
	try {
		paths = validateBackupPaths(stored.paths);
	} catch {
		// Ask the person to replace paths the current runner cannot use.
	}
	return {
		...EMPTY_RECORD,
		configRevision: stored.configRevision ?? 0,
		repository,
		machine: stored.machine,
		paths,
		retention: stored.retention,
		secretToken: stored.secretToken,
	};
}

const RepositoryRecord = resticPlugin.thingValue(RepositoryKind, "record", {
	version: 3,
	migrate: migrateRepositoryRecord,
	schema: RecordSchema,
	empty: EMPTY_RECORD,
});

type ActiveRun = { readonly kind: RunKind; readonly progress: RunProgress };

function toSummary(stored: StoredRecord, active: ActiveRun | null = null) {
	return {
		configRevision: stored.configRevision,
		repository: stored.repository,
		machine: stored.machine as MachineId,
		paths: [...stored.paths],
		retention: stored.retention,
		excludes: [...stored.excludes],
		tags: [...stored.tags],
		credentialConfigured: stored.secretToken !== null,
		running: active?.kind ?? null,
		progress: active?.progress ?? null,
		snapshots: stored.snapshots.map((row) => ({ ...row, paths: [...row.paths], tags: [...row.tags] })),
		snapshotsAt: stored.snapshotsAt,
		history: stored.history.map((row) => ({ ...row })),
	};
}

/** v1 has neither backup options nor the transient inspect kinds. */
function toV1Summary(current: RepositorySummary): RepositorySummaryV1 {
	const { excludes: _excludes, tags: _tags, running, progress, ...summary } = current;
	return running === "browse" || running === "diff"
		? { ...summary, running: null, progress: null }
		: { ...summary, running, progress };
}

async function putSecretWithRetry(
	secrets: Reference<typeof Secrets>,
	thing: ThingId,
	value: Uint8Array,
	ctx: Context,
): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		ctx.abortSignal?.throwIfAborted();
		try {
			return await secrets.put({ thing, value }, ctx);
		} catch (err) {
			// On a cold Pi boot (`testServer`), `pi.secrets.file` provisions asynchronously during seed setup.
			if (
				err instanceof PluginError &&
				(err.code === "pi.secrets.key-missing" || err.code === "pi.secrets.vault-failed") &&
				attempt < 40
			) {
				await delay(50, undefined, { signal: ctx.abortSignal });
				continue;
			}
			throw err;
		}
	}
}

function userError(err: unknown): never {
	if (err instanceof PluginError) throw err;
	throw invalid("args", err instanceof Error ? err.message : String(err));
}

export default defineFacet((host, self) => {
	const staging = new CredentialStaging();
	const gate = new RepositoryGate();
	const reviews = new PruneReviews();
	const selections = new RestoreSelections();
	const clearReviews = (thing: ThingId) => {
		reviews.clear(thing);
		selections.clear(thing);
	};
	const activeRuns = new Map<ThingId, ActiveRun>();
	const listeners = new Map<ThingId, Set<(run: ActiveRun | null) => void>>();
	const publish = (thing: ThingId, run: ActiveRun | null) => {
		if (run) activeRuns.set(thing, run);
		else activeRuns.delete(thing);
		for (const listener of listeners.get(thing) ?? []) listener(run);
	};

	contribute(host, resticPlugin.id("lifecycle"), (lifeSelf) => {
		lifeSelf.open(
			async () => null,
			async () => staging.close(),
		);
	});
	void self;

	// 1. Signed-in person credential staging.
	host.serve(
		ResticDraft,
		(_params, principal) => {
			if (principal?.kind !== "person") throw new Error("ResticDraft requires a person principal.");
			const person = principal.person;
			return {
				stageCredential: async ({ password, env }) => {
					try {
						return { credentialHandle: staging.stage(person, { password, ...(env ? { env } : {}) }) };
					} catch (err) {
						userError(err);
					}
				},
				dropCredential: async ({ credentialHandle }) => ({
					dropped: staging.drop(person, credentialHandle),
				}),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal?.kind === "person"
						? allow({})
						: deny("Restic credential staging requires a signed-in person."),
				),
		},
	);

	// 2. The repository Thing.
	thingServer(host, RepositoryKind, {
		policy: { restrict: {} },
		values: [RepositoryRecord],
		accepts: {
			1: {
				state: { summary: toV1Summary },
				methods: {
					// An old restore is a whole-snapshot restore. An old edit omits excludes and tags,
					// so setRepository retains their stored values rather than resetting them.
					restore: { args: (old) => old },
					setRepository: { args: (old) => old, result: toV1Summary },
					setCredential: { result: toV1Summary },
					clearCredential: { result: toV1Summary },
				},
			},
		},
		making: async ({ thing, workspace, input, by }, ctx) => {
			let repository: string;
			let paths: string[];
			let options: ReturnType<typeof validateBackupOptions>;
			try {
				repository = validateRepositoryUri(input.repository);
				paths = validateBackupPaths(input.paths);
				validateRetention(input.retention);
				options = validateBackupOptions(input.excludes, input.tags);
			} catch (err) {
				userError(err);
			}
			if (by.kind === "person") {
				const maker = callerOf(by);
				const machine = input.machine as ThingId;
				const things = await ctx.get(Things, {});
				checkMachine(machine, maker, await machineAnswer(things, workspace, machine, maker, ctx));
			}
			let secretToken: string | null = null;
			if (input.credentialHandle !== undefined) {
				if (by.kind !== "person") throw invalid("args", "Only a person may submit a staged restic credential.");
				const credential = staging.take(by.person, input.credentialHandle);
				const bytes = credentialBytes(credential);
				try {
					const secrets = await ctx.get(Secrets, {});
					secretToken = await putSecretWithRetry(secrets, thing, bytes, ctx);
				} finally {
					bytes.fill(0);
				}
			}
			await RepositoryRecord.start(
				thing,
				{
					...EMPTY_RECORD,
					repository: repository!,
					machine: input.machine,
					paths: paths!,
					...options!,
					retention: input.retention,
					secretToken,
				},
				ctx,
			);
		},
		deleted: async (thing, ctx) => {
			clearReviews(thing);
			const secrets = await ctx.get(Secrets, {});
			await secrets.keepOnly({ thing }, ctx);
		},
		implement: ({ thing, workspace, caller, self: objSelf }) => {
			const record = RepositoryRecord.at(objSelf, thing);
			const keep = objSelf.registry(MachineConnections);
			const active = objSelf.writable<ActiveRun | null>(null);
			objSelf.open(
				async () => {
					const subscribe = (run: ActiveRun | null) => active.set(run);
					const set = listeners.get(thing) ?? new Set<typeof subscribe>();
					set.add(subscribe);
					listeners.set(thing, set);
					subscribe(activeRuns.get(thing) ?? null);
					return subscribe;
				},
				(subscribe) => {
					const set = listeners.get(thing);
					set?.delete(subscribe);
					if (set?.size === 0) listeners.delete(thing);
				},
			);
			// Machine reach and the secret are requested only for a run.
			const person = caller.kind === "person" ? caller.person : undefined;

			const store = objSelf.get(RepositoryRecord["~owner"].Store, {});
			const readStored = async (ctx: Context): Promise<StoredRecord> => {
				const held = (await store.values.get(thing, ctx))?.value as StoredRecord | undefined;
				if (!held) throw invalid("args", "restic: repository settings are unavailable");
				return held;
			};
			const requireRepository = (stored: StoredRecord) => {
				if (!stored.repository) throw invalid("args", "restic: repository is not configured; update Settings");
			};

			const exclusive = <T>(act: () => Promise<T>) => gate.run(thing, act);
			const requirePerson = () => {
				if (person === undefined) throw forbidden("restic: this action requires a signed-in person");
				return person;
			};
			const reviewScope = (stored: StoredRecord) => ({
				person: requirePerson(),
				workspace,
				thing,
				machine: stored.machine,
				repository: stored.repository,
				configRevision: stored.configRevision,
			});
			const withMachineUse = async (machine: ThingId, ctx: Ctx<PiRoamPrincipal>) => {
				const things = await ctx.get(Things, {});
				checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
				return things;
			};
			const requireRevision = (actual: StoredRecord, expected: number) => {
				if (actual.configRevision !== expected)
					throw invalid("args", "restic: settings changed; reopen the review or settings and try again");
			};

			const run = async (
				kind: RunKind,
				ctx: Ctx<PiRoamPrincipal>,
				extra: {
					readonly snapshotId?: string;
					readonly otherSnapshotId?: string;
					readonly directory?: string;
					readonly selectionPaths?: readonly string[];
					readonly selectionId?: string;
					readonly target?: string;
					readonly expectedRevision?: number;
					readonly prune?: { readonly kind: "preview" } | { readonly kind: "apply"; readonly previewId: string };
				} = {},
			): Promise<RunOutcome & { readonly review?: PrunePreview; readonly selection?: RestoreSelection }> =>
				exclusive(async () => {
					const stored = await readStored(ctx);
					if (extra.expectedRevision !== undefined) requireRevision(stored, extra.expectedRevision);
					requireRepository(stored);
					const previewing = extra.prune?.kind === "preview";
					const readOnly = previewing || kind === "browse" || kind === "diff";
					// Read live machine permissions before admitting the operation.
					const machine = stored.machine as ThingId;
					const things = await withMachineUse(machine, ctx);
					const forgetMode =
						extra.prune?.kind === "apply"
							? {
									kind: "apply" as const,
									snapshotIds: reviews.consume(reviewScope(stored), extra.prune.previewId),
								}
							: extra.prune;
					for (const id of [extra.snapshotId, extra.otherSnapshotId]) {
						if (id !== undefined && !stored.snapshots.some((row) => row.id === id))
							throw invalid(
								"args",
								"restic: this snapshot is no longer in the list; refresh and review it again",
							);
					}
					const selectionPaths =
						extra.selectionId && extra.snapshotId
							? selections.consume(reviewScope(stored), extra.snapshotId, extra.selectionId)
							: extra.selectionPaths;
					if (stored.secretToken === null) {
						throw invalid("args", "restic: no credential sealed for this repository; add one in Settings");
					}
					const hostMachine = await reachMachine(things, keep.value, workspace, machine, ctx).catch(
						() => undefined,
					);
					if (!hostMachine) throw invalid("args", "restic: target machine cannot be reached from here");
					const secrets = await ctx.get(Secrets, {});

					const startedAt = Date.now();
					let lastProgress = 0;
					const onProgress = (value: Omit<RunProgress, "startedAt">) => {
						if (Date.now() - lastProgress < 1000) return;
						lastProgress = Date.now();
						publish(thing, { kind, progress: { startedAt, ...value } });
					};
					try {
						publish(thing, { kind, progress: { startedAt, percent: null, filesDone: null, totalFiles: null } });
						if (!previewing && (kind === "backup" || kind === "init" || kind === "forget")) {
							clearReviews(thing);
							await record.update((current) => ({ ...current, snapshots: [], snapshotsAt: null }), ctx);
						}
						await withMachineUse(machine, ctx);
						const outcome = await withSecret(
							secrets,
							{ thing, token: stored.secretToken },
							(bytes) =>
								runRestic(
									hostMachine.env,
									kind,
									{
										repository: stored.repository,
										credential: parseCredentialBytes(bytes),
										paths: stored.paths,
										retention: stored.retention,
										excludes: stored.excludes,
										tags: stored.tags,
										otherSnapshotId: extra.otherSnapshotId,
										directory: extra.directory,
										selectionPaths,
										platform: hostMachine.platform,
										target: extra.target,
										snapshotId: extra.snapshotId,
										forgetMode,
										protectedPaths: [...hostMachine.hidden, hostMachine.uploads],
										machineRootPaths: [hostMachine.home, hostMachine.env.cwd],
										onProgress,
									},
									ctx,
								),
							ctx,
						);
						if (previewing) {
							if (!outcome.ok || !outcome.pruneIds)
								throw new ResticRunError("restic: could not preview pruning");
							return { ...outcome, review: reviews.issue(reviewScope(stored), outcome.pruneIds) };
						}
						if (kind === "browse" && extra.selectionPaths && extra.snapshotId) {
							const canRestore = new Set(
								outcome.listing?.entries
									.filter(({ kind }) => kind === "file" || kind === "directory")
									.map(({ path }) => path),
							);
							if (!outcome.ok || !extra.selectionPaths.every((path) => canRestore.has(path)))
								throw new ResticRunError(
									"restic: could not verify every selected file or folder in this snapshot",
								);
							return {
								...outcome,
								selection: selections.issue(reviewScope(stored), extra.snapshotId, extra.selectionPaths),
							};
						}
						if (readOnly) return outcome;
						await record.update((cur) => {
							const current = cur;
							return {
								...current,
								...(outcome.snapshots
									? {
											snapshots: outcome.snapshots.map((row) => ({
												...row,
												paths: [...row.paths],
												tags: [...row.tags],
											})),
											snapshotsAt: Date.now(),
										}
									: {}),
								history: [
									{
										kind,
										startedAt,
										finishedAt: Date.now(),
										ok: outcome.ok,
										exitCode: outcome.exitCode,
										summary: outcome.summary,
									},
									...current.history,
								].slice(0, 20),
							};
						}, ctx);
						return outcome;
					} catch (err) {
						const diagnostic = valueUnavailable(err)
							? "restic: the sealed credential can no longer be unlocked; replace it in Settings"
							: err instanceof ResticRunError
								? err.message
								: "restic: the operation could not complete";
						if (!readOnly)
							await record
								.update((cur) => {
									const current = cur;
									return {
										...current,
										history: [
											{
												kind,
												startedAt,
												finishedAt: Date.now(),
												ok: false,
												exitCode: -1,
												summary: diagnostic,
											},
											...current.history,
										].slice(0, 20),
									};
								}, ctx)
								.catch(() => undefined);
						throw invalid("args", diagnostic);
					} finally {
						publish(thing, null);
					}
				});

			const resultOf = (outcome: RunOutcome) => {
				const { kind, ok, exitCode, summary, snapshotId } = outcome;
				if (kind === "browse" || kind === "diff") throw new Error("Inspection uses a separate result schema");
				return { kind, ok, exitCode, summary, ...(snapshotId ? { snapshotId } : {}) };
			};

			return {
				summary: () =>
					objSelf.derive([record.value, active], ([stored, run]) =>
						toSummary(stored as unknown as StoredRecord, run),
					),

				listSnapshots: async (_args, ctx) => {
					const outcome = await run("snapshots", ctx);
					if (!outcome.ok) {
						throw invalid("args", `restic snapshots failed (exit ${outcome.exitCode})`);
					}
					return {
						snapshots: (outcome.snapshots ?? []).map((row) => ({
							...row,
							paths: [...row.paths],
							tags: [...row.tags],
						})),
					};
				},
				backup: async (_args, ctx) => resultOf(await run("backup", ctx)),
				check: async (_args, ctx) => resultOf(await run("check", ctx)),
				previewPrune: async ({ expectedRevision }, ctx) => {
					requirePerson();
					const { review } = await run("forget", ctx, { expectedRevision, prune: { kind: "preview" } });
					if (!review) throw invalid("args", "restic: could not create the pruning review");
					return review;
				},
				forgetPrune: async ({ confirm, expectedRevision, previewId }, ctx) => {
					requirePerson();
					if (confirm !== "prune")
						throw invalid("args", "restic: type prune to confirm removing the reviewed snapshots");
					return resultOf(await run("forget", ctx, { expectedRevision, prune: { kind: "apply", previewId } }));
				},
				browseSnapshot: async ({ snapshotId, directory, expectedRevision }, ctx) => {
					requirePerson();
					try {
						snapshotId = validateSnapshotId(snapshotId);
						directory = validateSnapshotPath(directory, true);
					} catch (err) {
						userError(err);
					}
					const { listing } = await run("browse", ctx, { snapshotId, directory, expectedRevision });
					if (!listing) throw invalid("args", "restic: could not list this snapshot folder");
					return listing;
				},
				diffSnapshots: async ({ snapshotId, otherSnapshotId, expectedRevision }, ctx) => {
					requirePerson();
					try {
						snapshotId = validateSnapshotId(snapshotId);
						otherSnapshotId = validateSnapshotId(otherSnapshotId);
					} catch (err) {
						userError(err);
					}
					if (snapshotId === otherSnapshotId) throw invalid("args", "restic: choose two different snapshots");
					const { diff } = await run("diff", ctx, { snapshotId, otherSnapshotId, expectedRevision });
					if (!diff) throw invalid("args", "restic: could not compare these snapshots");
					return diff;
				},
				previewRestore: async ({ snapshotId, paths, expectedRevision }, ctx) => {
					requirePerson();
					try {
						snapshotId = validateSnapshotId(snapshotId);
						paths = validateRestoreSelection(paths);
					} catch (err) {
						userError(err);
					}
					const { selection } = await run("browse", ctx, { snapshotId, selectionPaths: paths, expectedRevision });
					if (!selection) throw invalid("args", "restic: could not review these snapshot paths");
					return selection;
				},
				restore: async ({ snapshotId, target, confirm, expectedRevision, selectionId }, ctx) => {
					requirePerson();
					const id = validateSnapshotId(snapshotId);
					if (confirm.trim().toLowerCase() !== id.slice(0, 8))
						throw invalid("args", "restic: type the snapshot ID to confirm the restore");
					return resultOf(await run("restore", ctx, { snapshotId: id, target, expectedRevision, selectionId }));
				},
				init: async ({ confirm, expectedRevision }, ctx) => {
					requirePerson();
					if (confirm !== "init")
						throw invalid("args", "restic: type init to confirm initialising the repository");
					return resultOf(await run("init", ctx, { expectedRevision }));
				},
				setRepository: (input, ctx) =>
					exclusive(async () => {
						requirePerson();
						const stored = await readStored(ctx);
						requireRevision(stored, input.expectedRevision);
						let config: Pick<
							StoredRecord,
							"repository" | "machine" | "paths" | "retention" | "excludes" | "tags"
						>;
						try {
							config = {
								repository: validateRepositoryUri(input.repository ?? stored.repository),
								machine: input.machine ?? stored.machine,
								paths: validateBackupPaths(input.paths ?? stored.paths),
								...validateBackupOptions(input.excludes ?? stored.excludes, input.tags ?? stored.tags),
								retention:
									input.retention === undefined ? stored.retention : validateRetention(input.retention),
							};
						} catch (err) {
							userError(err);
						}
						await withMachineUse(config.machine as ThingId, ctx);
						const retargeted = config.repository !== stored.repository || config.machine !== stored.machine;
						const next = {
							...stored,
							...config,
							configRevision: stored.configRevision + 1,
							...(retargeted ? { secretToken: null, snapshots: [], snapshotsAt: null, history: [] } : {}),
						};
						clearReviews(thing);
						await record.update(() => next, ctx);
						if (retargeted && stored.secretToken !== null)
							await (await ctx.get(Secrets, {})).keepOnly({ thing }, ctx);
						return toSummary(next);
					}),
				setCredential: ({ credentialHandle, expectedRevision }, ctx) =>
					exclusive(async () => {
						const author = requirePerson();
						const stored = await readStored(ctx);
						requireRevision(stored, expectedRevision);
						requireRepository(stored);
						await withMachineUse(stored.machine as ThingId, ctx);
						const secrets = await ctx.get(Secrets, {});
						const bytes = credentialBytes(staging.take(author, credentialHandle));
						let token: string;
						try {
							token = await putSecretWithRetry(secrets, thing, bytes, ctx);
						} finally {
							bytes.fill(0);
						}
						const next = { ...stored, configRevision: stored.configRevision + 1, secretToken: token };
						clearReviews(thing);
						await record.update(() => next, ctx);
						await secrets.keepOnly({ thing, tokens: [token] }, ctx);
						return toSummary(next);
					}),
				clearCredential: ({ expectedRevision }, ctx) =>
					exclusive(async () => {
						requirePerson();
						const stored = await readStored(ctx);
						requireRevision(stored, expectedRevision);
						await withMachineUse(stored.machine as ThingId, ctx);
						const next = { ...stored, configRevision: stored.configRevision + 1, secretToken: null };
						clearReviews(thing);
						await record.update(() => next, ctx);
						await (await ctx.get(Secrets, {})).keepOnly({ thing }, ctx);
						return toSummary(next);
					}),
			};
		},
	});
});
