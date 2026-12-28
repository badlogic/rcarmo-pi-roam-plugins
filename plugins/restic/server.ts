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
	int,
	invalid,
	nul,
	obj,
	type PiRoamPrincipal,
	PluginError,
	type Reference,
	str,
	type ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	machineAnswer,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	RepositoryKind,
	ResticDraft,
	RetentionSchema,
	RunKindSchema,
	RunRecordSchema,
	SnapshotRowSchema,
} from "./contract.ts";
import { resticPlugin } from "./plugin.ts";
import { type RunKind, type RunOutcome, runRestic } from "./runner.ts";
import { CredentialStaging, credentialBytes, parseCredentialBytes } from "./staging.ts";
import {
	EMPTY_RETENTION,
	validateBackupPaths,
	validateRepositoryUri,
	validateRetention,
	validateSnapshotId,
} from "./validate.ts";

type StoredRecord = {
	readonly repository: string;
	readonly machine: string;
	readonly paths: readonly string[];
	readonly retention: { keepLast: number; keepDaily: number; keepWeekly: number; keepMonthly: number };
	readonly secretToken: string | null;
	readonly running: RunKind | null;
	readonly snapshots: readonly {
		id: string;
		shortId: string;
		time: string;
		hostname: string;
		paths: readonly string[];
		tags: readonly string[];
	}[];
	readonly snapshotsAt: number | null;
	readonly history: readonly {
		kind: RunKind;
		startedAt: number;
		finishedAt: number;
		ok: boolean;
		exitCode: number;
		summary: string;
	}[];
};

const RecordSchema = obj({
	repository: str(),
	machine: str(),
	paths: arr(str()),
	retention: RetentionSchema,
	secretToken: union([str(), nul()]),
	running: union([RunKindSchema, nul()]),
	snapshots: arr(SnapshotRowSchema),
	snapshotsAt: union([int({ min: 0 }), nul()]),
	history: arr(RunRecordSchema),
});

const EMPTY_RECORD: StoredRecord = {
	repository: "",
	machine: "",
	paths: [],
	retention: EMPTY_RETENTION,
	secretToken: null,
	running: null,
	snapshots: [],
	snapshotsAt: null,
	history: [],
};

const RepositoryRecord = resticPlugin.thingValue(RepositoryKind, "record", {
	version: 1,
	// biome-ignore lint/suspicious/noExplicitAny: stored shape is checked on read in `toSummary`
	schema: RecordSchema as any,
	empty: { ...EMPTY_RECORD, snapshotsAt: null } as never,
});

/** Deep-clones a record out of a thingValue updater overlay, which settles at commit. */
function cloneRecord(record: StoredRecord): StoredRecord {
	return JSON.parse(JSON.stringify(record)) as StoredRecord;
}

function toSummary(stored: StoredRecord) {
	return {
		repository: stored.repository,
		machine: stored.machine as MachineId,
		paths: [...stored.paths],
		retention: stored.retention,
		credentialConfigured: stored.secretToken !== null,
		running: stored.running,
		snapshots: stored.snapshots.map((row) => ({ ...row, paths: [...row.paths], tags: [...row.tags] })),
		snapshotsAt: stored.snapshotsAt,
		history: stored.history.map((row) => ({ ...row })),
	};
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
	const running = new Set<ThingId>();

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
		making: async ({ thing, input, by }, ctx) => {
			let repository: string;
			let paths: string[];
			try {
				repository = validateRepositoryUri(input.repository);
				paths = validateBackupPaths(input.paths);
				validateRetention(input.retention);
			} catch (err) {
				userError(err);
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
					repository: repository!,
					machine: input.machine,
					paths: paths!,
					retention: input.retention,
					secretToken,
					running: null,
					snapshots: [],
					snapshotsAt: null,
					history: [],
				} as never,
				ctx,
			);
		},
		deleted: async (thing, ctx) => {
			const secrets = await ctx.get(Secrets, {});
			await secrets.keepOnly({ thing }, ctx);
		},
		implement: ({ thing, workspace, caller, self: objSelf }) => {
			const record = RepositoryRecord.at(objSelf, thing);
			// Resolved lazily per call: holding the Thing for its summary must not require
			// the secrets or environments plugins to be served in this host.
			const person = caller.kind === "person" ? caller.person : undefined;

			const store = objSelf.get(RepositoryRecord["~owner"].Store, {});
			const readStored = async (ctx: Context): Promise<StoredRecord> => {
				const held = (await store.values.get(thing, ctx))?.value as StoredRecord | undefined;
				if (!held?.repository) throw invalid("args", "restic: repository is not configured");
				return held;
			};

			const run = async (
				kind: RunKind,
				ctx: Ctx<PiRoamPrincipal>,
				extra: {
					readonly snapshotId?: string;
					readonly target?: string;
					readonly overwrite?: boolean;
				} = {},
			): Promise<RunOutcome> => {
				if (running.has(thing)) throw invalid("args", "restic: a run is already in progress for this repository");
				const stored = await readStored(ctx);
				if (stored.secretToken === null) {
					throw invalid("args", "restic: no credential sealed for this repository; add one in Settings");
				}
				// The machine rule decides: a person needs Use, an agent Work, on the target machine here.
				const things = await ctx.get(Things, {});
				const answer = await machineAnswer(things, workspace, stored.machine as ThingId, caller, ctx);
				checkMachine(stored.machine as ThingId, caller, answer);
				const keep = objSelf.registry(MachineConnections);
				const hostMachine = await reachMachine(things, keep.value, workspace, stored.machine as ThingId, ctx);
				const secrets = await ctx.get(Secrets, {});
				if (!hostMachine) throw invalid("args", "restic: target machine cannot be reached from here");

				running.add(thing);
				const startedAt = Date.now();
				try {
					await record.update((cur) => ({ ...(cur as StoredRecord), running: kind }) as never, ctx);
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
									platform: hostMachine.platform,
									...extra,
								},
								ctx,
							),
						ctx,
					);
					await record.update((cur) => {
						const current = cur as StoredRecord;
						return {
							...current,
							running: null,
							...(outcome.snapshots ? { snapshots: outcome.snapshots, snapshotsAt: Date.now() } : {}),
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
						} as never;
					}, ctx);
					return outcome;
				} catch (err) {
					await record
						.update((cur) => {
							const current = cur as StoredRecord;
							return {
								...current,
								running: null,
								history: [
									{
										kind,
										startedAt,
										finishedAt: Date.now(),
										ok: false,
										exitCode: -1,
										summary: err instanceof Error ? err.message.slice(0, 512) : "run failed",
									},
									...current.history,
								].slice(0, 20),
							} as never;
						}, ctx)
						.catch(() => undefined);
					if (valueUnavailable(err)) {
						throw invalid(
							"args",
							"restic: the sealed credential can no longer be unlocked by Pi's vault; replace it in Settings",
						);
					}
					userError(err);
				} finally {
					running.delete(thing);
				}
			};

			const resultOf = (outcome: RunOutcome) => ({
				kind: outcome.kind,
				ok: outcome.ok,
				exitCode: outcome.exitCode,
				summary: outcome.summary,
				outputTail: outcome.outputTail,
				...(outcome.snapshotId ? { snapshotId: outcome.snapshotId } : {}),
			});

			return {
				summary: () => objSelf.derive([record.value], ([stored]) => toSummary(stored as unknown as StoredRecord)),

				listSnapshots: async (_args, ctx) => {
					const outcome = await run("snapshots", ctx);
					if (!outcome.ok) {
						throw invalid("args", `restic snapshots failed: ${outcome.outputTail.slice(-500)}`);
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
				forgetPrune: async ({ confirm }, ctx) => {
					if (confirm !== "prune") {
						throw invalid(
							"args",
							"restic: type prune to confirm forgetting snapshots outside the retention policy",
						);
					}
					return resultOf(await run("forget", ctx));
				},
				restore: async ({ snapshotId, target, confirm, overwrite }, ctx) => {
					const id = validateSnapshotId(snapshotId);
					if (confirm.trim().toLowerCase() !== id && !id.startsWith(confirm.trim().toLowerCase())) {
						throw invalid("args", "restic: type the snapshot ID to confirm the restore");
					}
					if (confirm.trim().length < 8) {
						throw invalid("args", "restic: type the snapshot ID to confirm the restore");
					}
					return resultOf(await run("restore", ctx, { snapshotId: id, target, overwrite: overwrite ?? false }));
				},
				init: async ({ confirm }, ctx) => {
					if (confirm !== "init")
						throw invalid("args", "restic: type init to confirm initialising the repository");
					return resultOf(await run("init", ctx));
				},
				setRepository: async (input, ctx) => {
					try {
						if (input.repository !== undefined) validateRepositoryUri(input.repository);
						if (input.paths !== undefined) validateBackupPaths(input.paths);
						if (input.retention !== undefined) validateRetention(input.retention);
					} catch (err) {
						userError(err);
					}
					let next: StoredRecord | undefined;
					await record.update((cur) => {
						const current = cur as StoredRecord;
						next = cloneRecord({
							...current,
							...(input.repository !== undefined ? { repository: validateRepositoryUri(input.repository) } : {}),
							...(input.machine !== undefined ? { machine: input.machine } : {}),
							...(input.paths !== undefined ? { paths: validateBackupPaths(input.paths) } : {}),
							...(input.retention !== undefined ? { retention: input.retention } : {}),
							// A different repository invalidates the cached snapshot list.
							...(input.repository !== undefined && input.repository !== current.repository
								? { snapshots: [], snapshotsAt: null }
								: {}),
						});
						return next as never;
					}, ctx);
					return toSummary(next!);
				},
				setCredential: async ({ credentialHandle }, ctx) => {
					if (person === undefined) throw invalid("args", "Only a person may replace the restic credential.");
					const credential = staging.take(person, credentialHandle);
					const bytes = credentialBytes(credential);
					let token: string;
					try {
						token = await putSecretWithRetry(await ctx.get(Secrets, {}), thing, bytes, ctx);
					} finally {
						bytes.fill(0);
					}
					let next: StoredRecord | undefined;
					await record.update((cur) => {
						next = cloneRecord({ ...(cur as StoredRecord), secretToken: token });
						return next as never;
					}, ctx);
					await (await ctx.get(Secrets, {})).keepOnly({ thing, tokens: [token] }, ctx);
					return toSummary(next!);
				},
				clearCredential: async (_args, ctx) => {
					let next: StoredRecord | undefined;
					await record.update((cur) => {
						next = cloneRecord({ ...(cur as StoredRecord), secretToken: null });
						return next as never;
					}, ctx);
					await (await ctx.get(Secrets, {})).keepOnly({ thing }, ctx);
					return toSummary(next!);
				},
			};
		},
	});
});
