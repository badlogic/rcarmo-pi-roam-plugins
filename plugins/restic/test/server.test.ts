import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, type SessionId, until } from "@earendil-works/pi-roam/v1";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { RepositoryKind } from "../contract.ts";
import { RepositoryGate } from "../gate.ts";
import { resticPlugin } from "../plugin.ts";
import { PruneReviews } from "../prune-reviews.ts";
import resticServer, { migrateRepositoryRecord } from "../server.ts";
import { CredentialStaging } from "../staging.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const INPUT = {
	repository: "s3:bucket/path",
	machine: "machine-1",
	paths: ["/home/user/docs"],
	retention: { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 },
};

let k: KindServer<typeof RepositoryKind>;
beforeEach(async () => {
	k = await kindServer({ name: resticPlugin.name, root: ROOT, server: resticServer }, RepositoryKind, context, [
		{
			name: "pi.environments",
			facet: defineFacet((host) => {
				host.serve(MachineConnections, {
					compose: () => ({ reach: async () => undefined, status: () => "ready" as const }),
				});
			}),
		},
	]);
});
afterEach(() => k.close());

it("gives a Viewer read-only summary, an Editor the destructive and edit ticks", async () => {
	const ann = await k.person("Ann");
	const repository = await k.thingIn(k.pi, "Backups", INPUT);
	await k.role(k.pi, repository, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, k.pi, repository, async (ref, ctx) => {
		await until(
			ref.summary!,
			(summary) => summary.repository === "s3:bucket/path" && summary.credentialConfigured === false,
			within("the summary", ctx),
		);
		assert.equal(ref.backup, undefined);
		assert.equal(ref.forgetPrune, undefined);
		assert.equal(ref.restore, undefined);
		assert.equal(ref.setRepository, undefined);
	});
	await k.role(k.pi, repository, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, repository, async (ref, ctx) => {
		assert.ok(ref.backup);
		assert.ok(ref.forgetPrune);
		assert.ok(ref.restore);
		// Confirmation is verified server-side before any machine is reached.
		await assert.rejects(
			ref.forgetPrune!({ confirm: "yes", expectedRevision: 0, previewId: "x".repeat(36) }, ctx),
			/type prune/,
		);
		await assert.rejects(
			ref.restore!(
				{
					snapshotId: "abcdef12".padEnd(64, "a"),
					expectedRevision: 0,
					target: "/srv/restore",
					confirm: "nope-nope",
				},
				ctx,
			),
			/snapshot ID/,
		);
		// Even with the repository tick, a run needs live access to the configured machine.
		await assert.rejects(ref.backup!({}, ctx), /not available/);
		await assert.rejects(ref.setRepository!({ expectedRevision: 9 }, ctx), /settings changed/);
		await assert.rejects(
			ref.forgetPrune!({ confirm: "prune", expectedRevision: 9, previewId: "x".repeat(36) }, ctx),
			/settings changed/,
		);
		await assert.rejects(ref.init!({ confirm: "init", expectedRevision: 9 }, ctx), /settings changed/);
		await assert.rejects(ref.previewPrune!({ expectedRevision: 9 }, ctx), /settings changed/);
		await assert.rejects(ref.setRepository!({ expectedRevision: 0 }, ctx), /not available/);
		await assert.rejects(
			ref.restore!(
				{
					snapshotId: "abcdef12".padEnd(64, "a"),
					target: "/srv/restore",
					confirm: "abcdef12",
					expectedRevision: 0,
				},
				ctx,
			),
			/not available/,
		);
	});
});

it("stages credentials per person, one-time, with allowlisted env", () => {
	const staging = new CredentialStaging();
	const ann = "person-ann" as never;
	const bob = "person-bob" as never;
	const handle = staging.stage(ann, { password: "correct horse", env: { AWS_ACCESS_KEY_ID: "AKIA" } });
	assert.throws(() => staging.take(bob, handle), /another person/);
	assert.equal(staging.take(ann, handle).password, "correct horse");
	assert.throws(() => staging.take(ann, handle), /expired/);
	assert.throws(() => staging.stage(ann, { password: "x", env: { LD_PRELOAD: "/tmp/evil" } }), /not allowed/);
	staging.close();
});

it("reserves exclusive ownership before the first awaited lookup, across operations", async () => {
	const gate = new RepositoryGate();
	const firstLookup = Promise.withResolvers<void>();
	const one = "fixture-one" as never;
	const other = "fixture-two" as never;
	let reached = false;
	const active = gate.run(one, async () => {
		reached = true;
		await firstLookup.promise;
		throw new Error("first lookup refused");
	});
	assert.equal(reached, true);
	await assert.rejects(
		gate.run(one, async () => assert.fail("second operation must not start")),
		/already in progress/,
	);
	assert.equal(await gate.run(other, async () => "unrelated"), "unrelated");
	firstLookup.resolve();
	await assert.rejects(active, /first lookup refused/);
	assert.equal(await gate.run(one, async () => "released"), "released");
});

it("exposes Run but no review, restore, init or edits to an Editor agent", async () => {
	const session = "restic-fixture-session" as SessionId;
	const workspace = await k.workspace(session);
	const repository = await k.thingIn(workspace, "Backups", INPUT);
	await k.holding({ kind: "worker", session }, workspace, repository, async (ref) => {
		assert.ok(ref.backup);
		assert.equal(ref.previewPrune, undefined);
		assert.equal(ref.forgetPrune, undefined);
		assert.equal(ref.restore, undefined);
		assert.equal(ref.init, undefined);
		assert.equal(ref.setRepository, undefined);
		assert.equal(ref.setCredential, undefined);
		assert.equal(ref.clearCredential, undefined);
	});
});

it("binds pruning to one person, place, exact repository revision and displayed IDs", () => {
	const reviews = new PruneReviews();
	const scope = {
		person: "Ann",
		workspace: "workspace-A",
		thing: "repo",
		repository: "/repo",
		machine: "machine",
		configRevision: 2,
	};
	const id = "a".repeat(64);
	const created = reviews.issue(scope, [id, id], 100);
	assert.ok(created.previewId);
	assert.deepEqual(created.snapshotIds, [id]);
	created.snapshotIds.push("b".repeat(64));
	for (const other of [
		{ person: "Bob" },
		{ workspace: "workspace-B" },
		{ thing: "other" },
		{ configRevision: 3 },
		{ repository: "/elsewhere" },
		{ machine: "other" },
	])
		assert.throws(() => reviews.consume({ ...scope, ...other }, created.previewId!, 200), /review again/);
	assert.deepEqual(reviews.consume(scope, created.previewId, 200), [id]);
	assert.throws(() => reviews.consume(scope, created.previewId!, 200), /review again/);
	const fresh = reviews.issue(scope, [id], 100);
	assert.throws(() => reviews.consume(scope, fresh.previewId!, fresh.expiresAt), /review again/);
	assert.equal(reviews.issue(scope, [], 100).previewId, null);
});

it("preserves valid pre-release settings and the vault token without stale run markers", () => {
	const legacy = {
		...INPUT,
		secretToken: "opaque-fixture-token",
		running: "backup",
		history: [],
		snapshots: [],
		snapshotsAt: null,
	};
	const migrated = migrateRepositoryRecord(legacy);
	assert.equal(migrated.configRevision, 0);
	assert.equal(migrated.secretToken, legacy.secretToken);
	assert.equal(migrated.repository, legacy.repository);
	assert.ok(!("running" in migrated));
	const unsafe = migrateRepositoryRecord({
		...legacy,
		repository: "rest:https://example.invalid/repo?secret=fixture",
	});
	assert.equal(unsafe.repository, "");
	assert.equal(unsafe.secretToken, legacy.secretToken);
});

it("preserves v2 history without inferring which runs were scheduled", () => {
	const history = [{ kind: "backup", startedAt: 400, finishedAt: 500, ok: true, exitCode: 0, summary: "completed" }];
	const previous = {
		...INPUT,
		configRevision: 2,
		secretToken: "opaque-test-token",
		snapshots: [],
		snapshotsAt: null,
		history,
	};
	const migrated = migrateRepositoryRecord(previous, 2);
	assert.equal(migrated.configRevision, 2);
	assert.equal(migrated.secretToken, previous.secretToken);
	assert.deepEqual(migrated.history, history);
	assert.equal(migrated.history[0]?.trigger, undefined);
});
