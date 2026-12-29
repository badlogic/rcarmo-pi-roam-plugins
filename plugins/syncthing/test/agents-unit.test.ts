import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { editIsDirect } from "../agents.server.ts";
import { DaemonAlert, OfferNotice } from "../agents-contract.ts";
import type { Folder } from "../contract.ts";
import type { Daemon, DaemonState } from "../daemon.ts";
import { AgentStore } from "../grants.ts";
import { OUTAGE_MS, offerKey, Reminders } from "../inbox.server.ts";
import type { Manager, PendingItem } from "../manager.ts";
import { listVersions, planRestore, restoredPath, restoreVersion } from "../versions.ts";

const temp = async (t: { after: (fn: () => Promise<void>) => void }, prefix: string) => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

it("persists grants and moves each operation through a state once", async (t) => {
	const dir = await temp(t, "st-store-");
	const store = new AgentStore(dir);
	await store.setGrant({ session: "s1", scope: "inspect", granted: 1, until: Date.now() + 60_000 });
	await store.setGrant({ session: "old", scope: "operate", granted: 1, until: Date.now() - 1 });
	assert.equal((await store.grant("s1"))?.scope, "inspect");
	assert.equal(await store.grant("old"), undefined);
	const op = await store.add({
		session: "s1",
		kind: "change",
		payload: { kind: "daemon", action: "stop" },
		fingerprint: "f",
		summary: "Stop",
		expires: Date.now() + 60_000,
	});
	assert.equal(op.status, "awaiting approval");
	// A repeated delivery of the same approval cannot apply twice.
	assert.equal(await store.transition(op.id, "awaiting approval", "applying"), true);
	assert.equal(await store.transition(op.id, "awaiting approval", "applying"), false);
	assert.equal(await store.transition(op.id, "applying", "applied"), true);
	// A new store reads the same file, as after a restart.
	const reloaded = new AgentStore(dir);
	assert.equal((await reloaded.operation(op.id))?.status, "applied");
	assert.equal((await reloaded.grant("s1"))?.scope, "inspect");
	assert.equal(await reloaded.revoke("s1"), true);
	assert.equal(await reloaded.grant("s1"), undefined);
	assert.equal(JSON.parse(await readFile(join(dir, "rcarmo.syncthing-agents.json"), "utf8")).grants.length, 0);
	for (let i = 0; i < 8; i++)
		await reloaded.add({ session: "busy", kind: "change", payload: null, fingerprint: "", summary: "", expires: 0 });
	await assert.rejects(
		reloaded.add({ session: "busy", kind: "change", payload: null, fingerprint: "", summary: "", expires: 0 }),
		/several/,
	);
});

it("classifies folder edits: relabel or more history applies, anything else needs review", () => {
	const base: Folder = {
		id: "docs",
		label: "Docs",
		path: "Docs",
		peers: ["A"],
		direction: "sendreceive",
		policy: "simple",
		days: 30,
		keep: 5,
	};
	assert.equal(editIsDirect(base, { ...base, label: "Notes" }), true);
	assert.equal(editIsDirect(base, { ...base, days: 60, keep: 10 }), true);
	assert.equal(editIsDirect(base, { ...base, days: 0 }), true, "0 days means no age limit");
	assert.equal(editIsDirect(base, { ...base, days: 7 }), false);
	assert.equal(editIsDirect(base, { ...base, keep: 2 }), false);
	assert.equal(editIsDirect(base, { ...base, policy: "off" }), false);
	assert.equal(editIsDirect(base, { ...base, policy: "trashcan" }), false);
	assert.equal(editIsDirect({ ...base, policy: "off" }, { ...base, policy: "trashcan" }), true);
	assert.equal(editIsDirect(base, { ...base, peers: ["A", "B"] }), false);
	assert.equal(editIsDirect(base, { ...base, peers: [] }), false);
	assert.equal(editIsDirect(base, { ...base, direction: "receiveonly" }), false);
});

it("raises one reminder per request and one alert per outage, retrying failed raises", async () => {
	const raised: { type: string; key: string; input: Record<string, unknown> }[] = [];
	let fail = true;
	const reminders = new Reminders(async (type, input, _why, key) => {
		if (fail) {
			fail = false;
			throw new Error("Inbox unavailable");
		}
		raised.push({ type: type.name, key, input });
	});
	let state: DaemonState = { phase: "running", since: 0 };
	let items: PendingItem[] = [
		{ kind: "device", device: "DEVICE-1", name: "Laptop", time: "2026-12-29T10:00:00Z" },
		{
			kind: "folder",
			device: "DEVICE-1",
			folder: "photos",
			label: "Photos",
			encrypted: false,
			time: "2026-12-29T10:01:00Z",
		},
	];
	const daemon = { state: () => state } as unknown as Daemon;
	const manager = { pendingItems: async () => items } as unknown as Manager;
	await assert.rejects(reminders.check(daemon, manager));
	await reminders.check(daemon, manager);
	await reminders.check(daemon, manager);
	assert.deepEqual(
		raised.map((r) => r.type),
		[OfferNotice.name, OfferNotice.name],
	);
	assert.equal(raised[1]?.input.label, "Photos");
	// A request offered again later, after being dismissed, is a new reminder.
	items = [{ ...items[0]!, time: "2026-12-30T10:00:00Z" } as PendingItem];
	await reminders.check(daemon, manager);
	assert.equal(raised.length, 3);
	assert.notEqual(offerKey(items[0]!), raised[0]?.key.slice("offer:".length));
	// An explicit stop is not an outage; a long outage alerts once.
	state = { phase: "stopped", since: 0 };
	await reminders.check(daemon, manager, OUTAGE_MS * 2);
	state = { phase: "unavailable", since: 1000 };
	await reminders.check(daemon, manager, 1000 + OUTAGE_MS - 1);
	await reminders.check(daemon, manager, 1000 + OUTAGE_MS);
	await reminders.check(daemon, manager, 1000 + OUTAGE_MS * 3);
	assert.deepEqual(
		raised.slice(3).map((r) => [r.type, r.key]),
		[[DaemonAlert.name, "outage:1000"]],
	);
});

it("lists retained versions and restores one to a new path without replacing anything", async (t) => {
	const folder = await temp(t, "st-versions-");
	const store = join(folder, ".stversions");
	await mkdir(join(store, "notes"), { recursive: true });
	await writeFile(join(store, "notes", "plan~20261229-101500.md"), "old plan");
	await writeFile(join(store, "untagged.txt"), "trash");
	await mkdir(join(folder, "notes"));
	await writeFile(join(folder, "notes", "plan.md"), "current plan");
	const { versions } = await listVersions(folder);
	assert.deepEqual(
		versions.map((v) => [v.version, v.original, v.archived]),
		[
			["notes/plan~20261229-101500.md", "notes/plan.md", "2026-12-29T10:15:00"],
			["untagged.txt", "untagged.txt", ""],
		],
	);
	assert.deepEqual(
		(await listVersions(folder, "notes")).versions.map((v) => v.original),
		["notes/plan.md"],
	);
	assert.equal(restoredPath("notes/plan~20261229-101500.md"), "notes/plan.restored-20261229-101500.md");
	const plan = await planRestore(folder, "notes/plan~20261229-101500.md");
	await restoreVersion(folder, plan);
	assert.equal(await readFile(join(folder, "notes", "plan.restored-20261229-101500.md"), "utf8"), "old plan");
	assert.equal(await readFile(join(folder, "notes", "plan.md"), "utf8"), "current plan");
	// A second restore to the same path never replaces the first.
	await assert.rejects(restoreVersion(folder, plan), /already exists/);
	await assert.rejects(planRestore(folder, "notes/plan~20261229-101500.md", "notes/plan.md"), /already exists/);
	for (const bad of ["../x", "/etc/passwd", ".stversions/untagged.txt"])
		await assert.rejects(planRestore(folder, "untagged.txt", bad), /Choose/);
	await assert.rejects(planRestore(folder, "../outside"), /Choose/);
	// A source that changes after review refuses the restore.
	const later = await planRestore(folder, "untagged.txt", "restored.txt");
	await writeFile(join(store, "untagged.txt"), "changed");
	await utimes(join(store, "untagged.txt"), new Date(), new Date(Date.now() + 5000));
	await assert.rejects(restoreVersion(folder, later), /changed/);
	// Links inside the archive are not followed.
	await symlink("/etc/hostname", join(store, "link.txt"));
	assert.equal(
		(await listVersions(folder)).versions.some((v) => v.version === "link.txt"),
		false,
	);
	await assert.rejects(planRestore(folder, "link.txt"), /Choose/);
});

it("ends a stopped or retrying daemon loop promptly when the plugin unloads", async (t) => {
	const { Daemon } = await import("../daemon.ts");
	// A data path that is a file fails before any process starts, so the loop waits to retry.
	const blocked = join(await temp(t, "st-unload-"), "not-a-directory");
	await writeFile(blocked, "");
	for (const held of [true, false]) {
		const daemon = new Daemon(60_000);
		const stop = new AbortController();
		if (held) daemon.stop();
		const running = daemon.run(blocked, stop.signal);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(daemon.state().phase, held ? "stopped" : "unavailable");
		stop.abort();
		const started = Date.now();
		await running;
		assert.ok(Date.now() - started < 2000, `${held ? "stopped" : "retrying"} loop ended promptly`);
	}
});
