import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, person, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { type RepositoryId, RepositoryKind, ResticDraft } from "../contract.ts";

const policy = { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 };
const password = "synthetic-restic-pass-98bd17";

async function fixtures(t: TestContext, withCredential = false) {
	const root = await mkdtemp(join(await realpath(tmpdir()), "restic-native-sdk-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	const staged = join(root, "plugin");
	await stagePlugin(staged, "restic");
	server = await testServer({ plugins: [staged] }, context);
	const as = await owner(server, context);
	const byOwner = await server.client(as, context);
	const { workspace, machine } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return {
			workspace: await things.pi({}, ctx),
			machine: (await until(one.thing, Boolean, within("native This device", ctx))) as MachineId,
		};
	}, context);
	const source = join(root, "source");
	const repository = join(root, "backups");
	const target = join(root, "restored");
	await mkdir(source);
	await writeFile(join(source, "check.txt"), "first fixture version");
	const input = { repository, machine, paths: [source], retention: policy };
	const thing = await byOwner.root(async (ctx) => {
		const ws = await ctx.get(Workspace, { workspace });
		const credential = withCredential
			? await (await ctx.get(ResticDraft, {})).stageCredential({ password }, ctx)
			: {};
		return (
			await ws.makeThing!(
				{ kind: RepositoryKind.name, name: "Fixture repository", input: { ...input, ...credential } },
				ctx,
			)
		).thing as RepositoryId;
	}, context);
	const colleague = await person(server, { name: "Backup editor", in: [workspace], role: "editor" }, context);
	const byColleague = await server.client(colleague, context);
	const setMachineRole = (role: "viewer" | "editor") =>
		byOwner.root(async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace });
			await ws.setRole!({ thing: machine, party: { kind: "person", person: colleague.person }, role }, ctx);
		}, context);
	return { params: { workspace, thing }, input, source, target, byOwner, byColleague, server, setMachineRole };
}

test("fences settings by revision and refuses unchanged-machine edits after Use is revoked", async (t) => {
	const { params, byOwner, byColleague, setMachineRole, input } = await fixtures(t);
	const first = await byOwner.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		await assert.rejects(ref.backup!({}, ctx), /no credential sealed/);
		return (await until(ref.summary!, (summary) => summary.paths.length > 0, within("repository settings", ctx)))
			.configRevision;
	}, context);
	await byColleague.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		const edited = await ref.setRepository!({ expectedRevision: first, retention: { ...policy, keepLast: 3 } }, ctx);
		assert.equal(edited.configRevision, first + 1);
	}, context);
	await byOwner.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		await assert.rejects(ref.setRepository!({ expectedRevision: first, retention: policy }, ctx), /settings changed/);
		await assert.rejects(ref.previewPrune!({ expectedRevision: first }, ctx), /settings changed/);
		await assert.rejects(ref.init!({ expectedRevision: first, confirm: "init" }, ctx), /settings changed/);
		await assert.rejects(ref.clearCredential!({ expectedRevision: first }, ctx), /settings changed/);
	}, context);
	await setMachineRole("viewer");
	await byColleague.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		assert.ok(ref.setRepository, "the colleague still holds the repository Edit tick");
		await assert.rejects(ref.setRepository({ expectedRevision: first + 1, retention: policy }, ctx), /noUse/);
		await assert.rejects(ref.clearCredential!({ expectedRevision: first + 1 }, ctx), /noUse/);
		const ws = await ctx.get(Workspace, { workspace: params.workspace });
		await assert.rejects(
			ws.makeThing!({ kind: RepositoryKind.name, name: "Should not be made", input }, ctx),
			/noUse/,
		);
	}, context);
});

test(
	"native SDK and real Restic back up, check, restore and remove only reviewed snapshots",
	{
		skip: process.env.RESTIC_SDK_SMOKE !== "1" && "set RESTIC_SDK_SMOKE=1 with Restic >=0.17 on PATH",
		timeout: 90_000,
	},
	async (t) => {
		const { params, byOwner, byColleague, source, target, server, setMachineRole } = await fixtures(t, true);
		const tempBefore = (await readdir(tmpdir())).filter((name) => name.startsWith("rcarmo-restic-")).sort();
		await byOwner.root(async (ctx) => {
			const ref = await ctx.get(RepositoryKind.contract, params);
			const ready = await until(
				ref.summary!,
				(value) => value.credentialConfigured,
				within("credential sealed", ctx),
			);
			const revision = ready.configRevision;
			assert.equal((await ref.init!({ expectedRevision: revision, confirm: "init" }, ctx)).ok, true);
			const first = await ref.backup!({}, ctx);
			assert.equal(first.ok, true, first.summary);
			await writeFile(join(source, "check.txt"), "second fixture version and a different length");
			const second = await ref.backup!({}, ctx);
			assert.equal(second.ok, true, second.summary);
			assert.equal((await ref.check!({}, ctx)).ok, true);
			const { snapshots } = await ref.listSnapshots!({}, ctx);
			assert.equal(snapshots.length, 2);
			const latest = snapshots.find((item) => item.id.startsWith(second.snapshotId ?? "invalid"));
			const oldest = snapshots.find((item) => item.id.startsWith(first.snapshotId ?? "invalid"));
			assert.ok(latest && oldest);
			const restored = await ref.restore!(
				{ expectedRevision: revision, snapshotId: latest.id, target, confirm: latest.shortId },
				ctx,
			);
			assert.equal(restored.ok, true, restored.summary);
			assert.equal((await stat(target)).mode & 0o777, 0o700, "the restore destination is private");
			assert.equal(
				await readFile(join(target, source, "check.txt"), "utf8"),
				"second fixture version and a different length",
			);
			await assert.rejects(
				ref.restore!({ expectedRevision: revision, snapshotId: latest.id, target, confirm: latest.shortId }, ctx),
				/new|exist/i,
			);
			const plan = await ref.previewPrune!({ expectedRevision: revision }, ctx);
			assert.ok(plan.previewId);
			assert.deepEqual(plan.snapshotIds, [oldest.id]);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				await assert.rejects(
					foreign.forgetPrune!(
						{ expectedRevision: revision, confirm: "prune", previewId: plan.previewId! },
						other,
					),
					/review again/,
				);
			}, context);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				const foreignPlan = await foreign.previewPrune!({ expectedRevision: revision }, other);
				assert.ok(foreignPlan.previewId);
				await setMachineRole("viewer");
				await assert.rejects(
					foreign.forgetPrune!(
						{ expectedRevision: revision, confirm: "prune", previewId: foreignPlan.previewId },
						other,
					),
					/noUse/,
				);
				await assert.rejects(
					foreign.restore!(
						{
							expectedRevision: revision,
							snapshotId: latest.id,
							target: `${target}-unauthorised`,
							confirm: latest.shortId,
						},
						other,
					),
					/noUse/,
				);
			}, context);
			assert.equal(
				(await ref.forgetPrune!({ expectedRevision: revision, confirm: "prune", previewId: plan.previewId }, ctx))
					.ok,
				true,
			);
			const invalidated = await until(
				ref.summary!,
				(value) => value.snapshotsAt === null,
				within("snapshot cache invalidated", ctx),
			);
			assert.equal(invalidated.snapshots.length, 0);
			assert.deepEqual(
				(await ref.listSnapshots!({}, ctx)).snapshots.map(({ id }) => id),
				[latest.id],
			);
			await assert.rejects(
				ref.forgetPrune!({ expectedRevision: revision, confirm: "prune", previewId: plan.previewId }, ctx),
				/review again/,
			);
			const emptyPlan = await ref.previewPrune!({ expectedRevision: revision }, ctx);
			assert.equal(emptyPlan.previewId, null);
			assert.deepEqual(emptyPlan.snapshotIds, []);
			await rm(source, { recursive: true });
			await assert.rejects(ref.backup!({}, ctx), /verify|resolve|source/i);
			const afterFailure = await until(
				ref.summary!,
				(value) => value.snapshotsAt === null,
				within("failed backup invalidates the cache", ctx),
			);
			assert.deepEqual(afterFailure.snapshots, []);
			for (const value of [ready, first, second, restored, snapshots, invalidated, plan]) {
				assert.ok(!JSON.stringify(value).includes(password));
				assert.ok(!JSON.stringify(value).includes("outputTail"));
			}
		}, context);
		assert.deepEqual(
			(await readdir(tmpdir())).filter((name) => name.startsWith("rcarmo-restic-")).sort(),
			tempBefore,
		);
		assert.deepEqual(server.errors, []);
	},
);

test(
	"native SDK and real Restic browse, compare and restore exact reviewed files",
	{
		skip: process.env.RESTIC_SDK_SMOKE !== "1" && "set RESTIC_SDK_SMOKE=1 with Restic >=0.17 on PATH",
		timeout: 90_000,
	},
	async (t) => {
		const { params, byOwner, byColleague, source, target, server, setMachineRole } = await fixtures(t, true);
		const file = join(source, "selected file.txt");
		const sibling = `${file}.extra`;
		const nested = join(source, "nested");
		const excluded = join(source, "scratch.ignore");
		const unsafe = join(source, "name[1].txt");
		await mkdir(nested);
		for (const path of [file, sibling, excluded, unsafe, join(nested, "selected file.txt"), join(source, password)])
			await writeFile(path, "first version");
		await byOwner.root(async (ctx) => {
			const ref = await ctx.get(RepositoryKind.contract, params);
			const ready = await until(
				ref.summary!,
				(value) => value.credentialConfigured,
				within("credential sealed", ctx),
			);
			const configured = await ref.setRepository!(
				{ expectedRevision: ready.configRevision, excludes: ["*.ignore"], tags: ["fixture", "weekly review"] },
				ctx,
			);
			const expectedRevision = configured.configRevision;
			assert.deepEqual(configured.excludes, ["*.ignore"]);
			assert.deepEqual(configured.tags, ["fixture", "weekly review"]);
			assert.equal(configured.credentialConfigured, true);
			assert.equal((await ref.init!({ expectedRevision, confirm: "init" }, ctx)).ok, true);
			const first = await ref.backup!({}, ctx);
			assert.equal(first.ok, true, first.summary);
			await writeFile(file, "updated bytes, selected file only");
			await writeFile(join(source, "another-new-file"), "new fixture");
			const second = await ref.backup!({}, ctx);
			assert.equal(second.ok, true, second.summary);
			const { snapshots } = await ref.listSnapshots!({}, ctx);
			const latest = snapshots.find(({ id }) => id.startsWith(second.snapshotId ?? "invalid"));
			const oldest = snapshots.find(({ id }) => id.startsWith(first.snapshotId ?? "invalid"));
			assert.ok(latest && oldest);
			assert.deepEqual(latest.tags, ["fixture", "weekly review"]);
			const snapshotId = latest.id;
			const root = await ref.browseSnapshot!({ snapshotId, expectedRevision, directory: "/" }, ctx);
			assert.ok(root.entries.some((item) => item.path === `/${source.split("/")[1]}` && item.kind === "directory"));
			const listing = await ref.browseSnapshot!({ snapshotId, expectedRevision, directory: source }, ctx);
			assert.equal(listing.partial, true, "filename coinciding with the credential is withheld");
			assert.ok(listing.entries.some((entry) => entry.path === file && entry.kind === "file"));
			assert.ok(listing.entries.some((entry) => entry.path === unsafe));
			assert.ok(!listing.entries.some((entry) => entry.path === excluded));
			assert.doesNotMatch(JSON.stringify(listing), new RegExp(password));
			const diff = await ref.diffSnapshots!(
				{ snapshotId: oldest.id, otherSnapshotId: snapshotId, expectedRevision },
				ctx,
			);
			assert.ok(diff.changes.some((change) => change.path === file && change.modifier.includes("M")));
			assert.ok(diff.changes.some((change) => change.path.endsWith("/another-new-file") && change.modifier === "+"));
			await assert.rejects(ref.previewRestore!({ snapshotId, paths: [unsafe], expectedRevision }, ctx), /glob/);
			await assert.rejects(
				ref.previewRestore!({ snapshotId, paths: [excluded], expectedRevision }, ctx),
				/could not verify/,
			);
			const reviewed = await ref.previewRestore!({ snapshotId, paths: [file], expectedRevision }, ctx);
			assert.deepEqual(reviewed.paths, [file]);
			const apply = {
				snapshotId,
				expectedRevision,
				selectionId: reviewed.selectionId,
				target,
				confirm: latest.shortId,
			};
			await assert.rejects(
				ref.restore!({ ...apply, expectedRevision: expectedRevision - 1 }, ctx),
				/settings changed/,
			);
			await assert.rejects(ref.restore!({ ...apply, confirm: "not-the-id" }, ctx), /type the snapshot ID/);
			await assert.rejects(
				ref.restore!({ ...apply, snapshotId: oldest.id, confirm: oldest.shortId }, ctx),
				/review again/,
			);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				await assert.rejects(foreign.restore!(apply, other), /review again/);
				const theirs = await foreign.previewRestore!({ snapshotId, paths: [file], expectedRevision }, other);
				await setMachineRole("viewer");
				await assert.rejects(
					foreign.browseSnapshot!({ snapshotId, directory: source, expectedRevision }, other),
					/noUse/,
				);
				await assert.rejects(foreign.restore!({ ...apply, selectionId: theirs.selectionId }, other), /noUse/);
			}, context);
			assert.equal((await ref.restore!(apply, ctx)).ok, true);
			assert.equal((await stat(target)).mode & 0o777, 0o700);
			assert.equal(await readFile(join(target, file), "utf8"), "updated bytes, selected file only");
			assert.deepEqual(await readdir(join(target, source)), ["selected file.txt"]);
			await assert.rejects(ref.restore!({ ...apply, target: `${target}-replay` }, ctx), /review again/);
			const folder = await ref.previewRestore!({ snapshotId, paths: [nested], expectedRevision }, ctx);
			const folderTarget = `${target}-folder`;
			assert.equal(
				(await ref.restore!({ ...apply, selectionId: folder.selectionId, target: folderTarget }, ctx)).ok,
				true,
			);
			assert.deepEqual(await readdir(join(folderTarget, source)), ["nested"]);
			assert.equal(await readFile(join(folderTarget, nested, "selected file.txt"), "utf8"), "first version");
		}, context);
		assert.deepEqual(server.errors, []);
	},
);
