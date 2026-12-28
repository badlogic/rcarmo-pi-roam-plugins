import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { RepositoryKind } from "../contract.ts";
import { resticPlugin } from "../plugin.ts";
import resticServer from "../server.ts";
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
	k = await kindServer({ name: resticPlugin.name, root: ROOT, server: resticServer }, RepositoryKind, context);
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
		await assert.rejects(ref.forgetPrune!({ confirm: "yes" }, ctx), /type prune/);
		await assert.rejects(
			ref.restore!({ snapshotId: "abcdef12", target: "/srv/restore", confirm: "nope-nope" }, ctx),
			/snapshot ID/,
		);
		// No credential sealed: runs refuse before reaching a machine.
		await assert.rejects(ref.backup!({}, ctx), /no credential sealed/);
		const summary = await ref.setRepository!(
			{ retention: { keepLast: 3, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 } },
			ctx,
		);
		assert.equal(summary.retention.keepLast, 3);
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
