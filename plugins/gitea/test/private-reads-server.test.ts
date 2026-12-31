import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context, type KindName, sessionOf, until, Workspace } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { TrackerV2 } from "../contract.ts";
import { PrivateReadOwners, PrivateReads, privateReadRefused } from "../private-reads-contract.ts";
import { loopbackHttps, trustLoopback } from "./loopback-tls.ts";

const repo = {
	id: 31,
	full_name: "fixture/project",
	private: true,
	internal: false,
	description: "Fixture private repository",
	archived: false,
	default_branch: "main",
	has_issues: true,
	has_pull_requests: true,
};
const issue = {
	id: 710,
	number: 7,
	pull_request: null,
	title: "Fixture private issue",
	body: "Fixture private body",
	state: "open",
	comments: 3,
	repository: { id: repo.id, full_name: repo.full_name },
	updated_at: "2026-12-01T00:00:00Z",
};
const token = "fixture-only-private-token";
const list = { repo: repo.full_name, kind: "issues", state: "open", page: 1 } as const;
const inspect = { repo: repo.full_name, number: issue.number, pr: false };
async function profile(test: TestContext, brokerDenied = true) {
	const root = await mkdtemp(join(tmpdir(), "gitea-private-profile-"));
	const source = join(root, "catalogue");
	const admin = join(root, "admin");
	await stagePlugin(source, "gitea");
	await mkdir(admin);
	const policy = (deny: boolean) =>
		JSON.stringify({
			plugins: { ownFolder: false, sources: [source], allowSources: [], deny: deny ? ["pi.agent-to-agent"] : [] },
		});
	const file = join(admin, "pi.json");
	await writeFile(file, policy(brokerDenied));
	const server = await testServer({ admin: { folder: admin } }, context);
	test.after(async () => {
		await server.close(context);
		await rm(root, { force: true, recursive: true });
	});
	const runtime = (await server.host.registry(ServerRuntime, context)).value;
	// Exercise the real distribution view (including the worker baseline), not a policy stand-in.
	await runtime.workerScripts(context);
	assert.equal((await runtime.config.check(context)).checked, true);
	const by = await owner(server, context);
	const client = await server.client(by, context);
	const make = async () => {
		const session = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: await things.pi({}, ctx),
					name: "Fixture scope",
					input: { model: null, location: null },
					by: { kind: "person", person: by.person },
				},
				ctx,
			);
			return sessionOf(workspace);
		}, context);
		await client.root(async (ctx) => {
			const space = await ctx.get(Workspace, { workspace: session });
			await space.setPrivate!({ private: true }, ctx);
		}, context);
		return session;
	};
	const session = await make();
	const paths: string[] = [];
	let metadata = { ...repo };
	let selected = { ...issue };
	let beforeIssue = async () => {};
	trustLoopback(test);
	const origin = await loopbackHttps(test, (request, response) => {
		const { pathname, searchParams } = new URL(request.url ?? "/", origin);
		paths.push(pathname);
		const send = (payload: unknown, status = 200) =>
			response
				.writeHead(status, { "content-type": "application/json", "x-total-count": "1" })
				.end(JSON.stringify(payload));
		if (request.method !== "GET" || request.headers.authorization !== `token ${token}`) return send({}, 403);
		if (pathname === "/api/v1/user") return send({ id: 19, login: "Fixture" });
		if (pathname === "/api/v1/user/repos") return send([metadata]);
		if (pathname === "/api/v1/repos/fixture/project") return send(metadata);
		if (pathname === "/api/v1/repos/fixture/project/issues")
			return send(searchParams.get("page") === "1" ? [selected] : []);
		if (pathname === "/api/v1/repos/fixture/project/issues/7") {
			void beforeIssue().then(() => send(selected));
			return;
		}
		return send({}, 404);
	});
	await server.host.root(async (call) => {
		const vault = await call.get(OneThing, { kind: "pi.secrets.file" as KindName });
		await until(vault.thing, Boolean, within("private read test vault", call));
	}, context);
	await client.root(async (ctx) => {
		const tracker = await ctx.get(TrackerV2, {});
		await tracker.connect({ origin, token, binding: "", allowInsecureTls: false }, ctx);
		const { binding } = await until(tracker.snapshot, (row) => row.origin === origin, ctx);
		await tracker.discover({ force: true }, ctx);
		await tracker.configure({ repos: [repo.full_name], enabled: false, start: 0, end: 0, binding, revision: 0 }, ctx);
	}, context);
	paths.length = 0;
	return {
		server,
		client,
		runtime,
		session,
		make,
		paths,
		by,
		origin,
		updateRepo: (patch: Partial<typeof repo>) => {
			metadata = { ...metadata, ...patch };
		},
		updateIssue: (patch: Partial<typeof issue>) => {
			selected = { ...selected, ...patch };
		},
		waitOnIssue: (next: () => Promise<void>) => {
			beforeIssue = next;
		},
		drift: async () => {
			await writeFile(file, policy(false));
			await runtime.config.reconcile(context);
		},
	};
}

const wanted = {
	repos: [repo.full_name],
	operations: ["metadata", "list", "inspect"] as ("metadata" | "list" | "inspect")[],
};
test("real frozen host permits an owner-narrowed grant, audits no private inputs, and drops late reads on scope loss", async (test) => {
	const f = await profile(test);
	const worker = await f.server.client({ kind: "worker", session: f.session }, context);
	const otherWorker = await f.server.client({ kind: "worker", session: await f.make() }, context);
	await assert.rejects(f.client.root((ctx) => ctx.get(PrivateReads, {}), context));
	await assert.rejects(worker.root((ctx) => ctx.get(PrivateReadOwners, { session: f.session }), context));
	await worker.root(async (ctx) => {
		const reads = await ctx.get(PrivateReads, {});
		assert.deepEqual(await reads.metadata({ repo: repo.full_name }, ctx), privateReadRefused);
	}, context);
	assert.deepEqual(f.paths, []);
	await f.client.root(async (ctx) => {
		const grants = await ctx.get(PrivateReadOwners, { session: f.session });
		const review = await grants.prepare(wanted, ctx);
		assert.ok(review);
		assert.deepEqual(review.repos, [{ name: repo.full_name, id: repo.id }]);
		assert.equal(review.accountId, 19);
		assert.equal(await grants.activate({ review: review.review }, ctx), true);
		assert.equal(await grants.activate({ review: review.review }, ctx), false);
		await otherWorker.root(async (c) => {
			const reads = await c.get(PrivateReads, {});
			assert.deepEqual(await reads.list(list, c), privateReadRefused);
		}, context);
		await worker.root(async (c) => {
			const reads = await c.get(PrivateReads, {});
			assert.deepEqual(await reads.inspect(inspect, c), privateReadRefused);
			assert.deepEqual(await reads.metadata({ repo: "elsewhere/private" }, c), privateReadRefused);
			const meta = await reads.metadata({ repo: repo.full_name }, c);
			assert.ok(meta.ok);
			assert.equal(meta.value.description, repo.description);
			const found = await reads.list(list, c);
			assert.ok(found.ok);
			assert.equal(found.value.items[0]?.title, issue.title);
			assert.equal(found.value.hasNext, false);
			const opened = await reads.inspect(inspect, c);
			assert.ok(opened.ok);
			assert.equal(opened.value.description, issue.body);
			assert.doesNotMatch(JSON.stringify(opened), /fixture-only-private-token|identity|accountId/);
			const began = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			f.waitOnIssue(async () => {
				began.resolve();
				await finish.promise;
			});
			const pending = reads.inspect(inspect, c);
			try {
				await began.promise;
				assert.equal(await grants.revoke({}, ctx), true);
			} finally {
				finish.resolve();
			}
			assert.deepEqual(await pending, privateReadRefused);
			assert.deepEqual(await reads.list(list, c), privateReadRefused);
		}, context);
	}, context);
	const audit = await readFile(join(f.server.dataDir, "gitea/private-read-audit.jsonl"), "utf8");
	assert.doesNotMatch(audit, /fixture|project|token|private body|user|account|session|person/i);
	for (const line of audit.trim().split("\n"))
		assert.deepEqual(Object.keys(JSON.parse(line)), ["at", "event", "outcome"]);
});

test("real host refuses a live scope with an invite, extra agent-thing share, or device policy drift", async (test) => {
	const f = await profile(test);
	const viewer = await person(f.server, { name: "Unrelated person", in: [] }, context);
	await f.client.root(async (ctx) => {
		const space = await ctx.get(Workspace, { workspace: f.session });
		const grants = await ctx.get(PrivateReadOwners, { session: f.session });
		const invite = await space.invite!({ role: "viewer" }, ctx);
		assert.equal(await grants.prepare(wanted, ctx), null);
		assert.deepEqual(f.paths, []);
		await space.revokeInvite!({ invite: invite.invite, removePeople: true }, ctx);
		const { callerKey, SessionAccess } = await import("@earendil-works/pi-roam/v1/server");
		const agent = await f.server.host.root(
			async (root) =>
				(
					await root.get(SessionAccess, {
						session: f.session,
						callerKey: callerKey(f.by),
					})
				).answer.value?.agentThing,
			context,
		);
		assert.ok(agent);
		const party = { kind: "person", person: viewer.person } as const;
		await space.setRole!({ party, thing: agent, role: "viewer" }, ctx);
		assert.equal(await grants.prepare(wanted, ctx), null);
		assert.deepEqual(f.paths, []);
		await space.unsetRole!({ party, thing: agent }, ctx);
		const review = await grants.prepare(wanted, ctx);
		assert.ok(review);
		f.paths.length = 0;
		await f.drift();
		assert.equal(await grants.activate({ review: review.review }, ctx), false);
		assert.equal(await grants.prepare(wanted, ctx), null);
		assert.deepEqual(f.paths, []);
	}, context);
});

test("real host refuses a private read grant when the broker is not device-denied", async (test) => {
	const f = await profile(test, false);
	await f.client.root(async (ctx) => {
		const grants = await ctx.get(PrivateReadOwners, { session: f.session });
		assert.equal(await grants.prepare(wanted, ctx), null);
		assert.deepEqual(f.paths, []);
	}, context);
});

test("owner scope is consumed on immutable repository changes and connection changes, with bounded credential-safe projections", async (test) => {
	const f = await profile(test);
	const worker = await f.server.client({ kind: "worker", session: f.session }, context);
	await f.client.root(async (ctx) => {
		const grants = await ctx.get(PrivateReadOwners, { session: f.session });
		const bind = async () => {
			const review = await grants.prepare(wanted, ctx);
			assert.ok(review);
			assert.equal(await grants.activate({ review: review.review }, ctx), true);
			await until(grants.grant, (value) => value !== null, ctx);
		};
		await bind();
		await worker.root(async (c) => {
			const reads = await c.get(PrivateReads, {});
			const first = await reads.list(list, c);
			assert.ok(first.ok);
			const next = await reads.list({ ...list, page: 2 }, c);
			assert.ok(next.ok);
			assert.deepEqual(next.value.items, []);
			f.updateIssue({ body: "x".repeat(5000) });
			const detailed = await reads.inspect(inspect, c);
			assert.ok(detailed.ok);
			assert.equal(detailed.value.description.length, 4000);
			f.updateIssue({ body: `${"x".repeat(5000)}${token}` });
			assert.deepEqual(await reads.inspect(inspect, c), privateReadRefused);
			f.updateIssue({ body: issue.body, id: 871 });
			assert.deepEqual(await reads.inspect(inspect, c), privateReadRefused);
			f.updateRepo({ id: 32 });
			assert.deepEqual(await reads.metadata({ repo: repo.full_name }, c), privateReadRefused);
			f.updateRepo({ id: repo.id });
			await until(grants.grant, (value) => value === null, ctx);
			assert.deepEqual(await reads.metadata({ repo: repo.full_name }, c), privateReadRefused);
		}, context);
		await bind();
		const tracker = await ctx.get(TrackerV2, {});
		const { binding } = tracker.snapshot.value;
		await tracker.connect({ origin: f.origin, token, binding, allowInsecureTls: false }, ctx);
		await until(grants.grant, (value) => value === null, ctx);
		await worker.root(async (c) => {
			const reads = await c.get(PrivateReads, {});
			f.paths.length = 0;
			assert.deepEqual(await reads.list(list, c), privateReadRefused);
			assert.deepEqual(f.paths, []);
		}, context);
	}, context);
});

test("frozen host withdraws private results on live ACL loss and refuses an expired grant", async (test) => {
	const f = await profile(test);
	const guest = await person(f.server, { name: "Fixture second reader", in: [] }, context);
	const worker = await f.server.client({ kind: "worker", session: f.session }, context);
	const party = { kind: "person", person: guest.person } as const;
	await f.client.root(async (ctx) => {
		const grants = await ctx.get(PrivateReadOwners, { session: f.session });
		const space = await ctx.get(Workspace, { workspace: f.session });
		const bind = async () => {
			const review = await grants.prepare(wanted, ctx);
			assert.ok(review);
			assert.equal(await grants.activate({ review: review.review }, ctx), true);
			return until(grants.grant, (value) => value !== null, ctx);
		};
		await bind();
		await worker.root(async (c) => {
			const reads = await c.get(PrivateReads, {});
			assert.equal((await reads.list(list, c)).ok, true);
			const began = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			f.waitOnIssue(async () => {
				began.resolve();
				await finish.promise;
			});
			const pending = reads.inspect(inspect, c);
			try {
				await began.promise;
				await space.setRole!({ party, role: "viewer" }, ctx);
				await until(grants.grant, (value) => value === null, ctx);
			} finally {
				finish.resolve();
			}
			assert.deepEqual(await pending, privateReadRefused);
			await space.unsetRole!({ party }, ctx);
			assert.deepEqual(await reads.list(list, c), privateReadRefused);
			const active = await bind();
			assert.ok(active);
			test.mock.method(Date, "now", () => active.expires);
			f.paths.length = 0;
			assert.deepEqual(await reads.list(list, c), privateReadRefused);
			assert.deepEqual(f.paths, []);
		}, context);
	}, context);
});
