import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { type WebhookId, WebhookKind, type WebhookLimitsId, WebhookLimitsKind, webhookUrl } from "../contract.ts";
import { stageWebhooks } from "./source.ts";

async function targetMachine(server: TestServer): Promise<MachineId> {
	return server.host.root(async (call) => {
		const list = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
		const watched = await list.list.watch(call);
		try {
			const row = watched.value.rows.find((found) => !found.hidden);
			const machine = row === undefined ? undefined : idOf(Machine, row);
			assert.ok(machine, "test machine is available");
			return machine;
		} finally {
			await watched.stop();
			list.release();
		}
	}, context);
}

async function targetModel(harness: TestHarness): Promise<ModelChoice> {
	const open = await harness.harness(context);
	const agent = open.objects?.agent;
	assert.ok(agent, "target agent thing is available");
	const model = await until(agent.model, (value) => value !== null, context);
	assert.ok(model, "target session has a model");
	return model;
}

test(
	"a webhook thing is token-gated, runs its script, enforces model and folder, throttles and records history",
	{ timeout: 90_000 },
	async () => {
		const source = await stageWebhooks();
		const server = await testServer({ plugins: [source, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
		let harness: TestHarness | undefined;
		try {
			harness = await testHarness(server, { plugins: [source, TEST_PLACES], settings: "agent thing" }, context);
			const session = harness.session as unknown as WorkspaceId;
			const admin = await server.client(await owner(server, context), context);
			const model = await targetModel(harness);
			const machine = await targetMachine(server);

			// The owner makes the webhook in the session (Editor there), enforcing the model and a folder.
			const webhook = await admin.root(async (call) => {
				const place = await call.get(Workspace, { workspace: session });
				await until(place.state, () => place.makeThing !== undefined, call);
				const made = await place.makeThing!(
					{
						kind: WebhookKind.name,
						name: "Deploy notices",
						input: { model, location: { machine, folder: server.home as FolderPath } },
					},
					call,
				);
				return made.thing as WebhookId;
			}, context);

			// Only a session can hold one: it delivers to the session it lives in.
			await assert.rejects(
				admin.root(async (call) => {
					const place = await call.get(Workspace, { workspace: PI_WORKSPACE });
					await until(place.state, () => place.makeThing !== undefined, call);
					return place.makeThing!({ kind: WebhookKind.name, name: "Nowhere", input: {} }, call);
				}, context),
				/only from inside a session/,
			);

			const hold = <T>(
				use: (ref: Awaited<ReturnType<typeof getRef>>, call: Parameters<typeof getRef>[0]) => Promise<T>,
			) =>
				admin.root(async (call) => {
					const ref = await getRef(call);
					try {
						return await use(ref, call);
					} finally {
						ref.release();
					}
				}, context);
			const getRef = (call: Parameters<Parameters<typeof admin.root>[0]>[0]) =>
				call.get(WebhookKind.contract, { workspace: session, thing: webhook });

			const { token, address } = await hold(async (ref, call) => {
				assert.ok(ref.token, "the owner may read the token");
				return {
					token: (await ref.token(call)).token,
					address: await until(ref.address!, () => true, call),
				};
			});
			assert.equal(address.path, `/x/rcarmo.webhooks/${encodeURIComponent(webhook)}`);
			const url = webhookUrl(`http://127.0.0.1:${server.port}`, address.path);
			const post = (headers: Record<string, string>, body = '{"ok":true}', target = url) =>
				fetch(target, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

			// Bookmarklet requests are admitted by the host, but still need the same token as API callers.
			const crossSite = { origin: "https://sender.example", "sec-fetch-site": "cross-site" };
			const missing = await post(crossSite);
			assert.equal(missing.status, 401);
			const unauthorized = await missing.json();
			for (const refused of [
				await post({ authorization: "Bearer wrong" }),
				await fetch(`${url}?token=wrong`),
				await post({ authorization: `Bearer ${token}` }, "{}", url.replace(webhook, "nope")),
				await post({ authorization: `Bearer ${token}` }, "{}", url.replace(webhook, crypto.randomUUID())),
			]) {
				assert.equal(refused.status, 401);
				assert.deepEqual(await refused.json(), unauthorized);
			}
			assert.equal((await hold((ref, call) => until(ref.history!, () => true, call))).total, 0);

			// With the Bearer token it delivers, enforcing the model and the folder.
			const delivered = await post({ authorization: `Bearer ${token}`, "x-pi-delivery-id": "d1" });
			assert.equal(delivered.status, 200, await delivered.clone().text());
			assert.equal((await delivered.json()).sent, true);
			const retried = await post({ authorization: `Bearer ${token}`, "x-pi-delivery-id": "d1" });
			assert.equal((await retried.json()).duplicate, true);
			const open = await harness.harness(context);
			const settings = await until(
				open.objects!.agent!.settings,
				(value) => value.rows.some((row) => row.conversation === "1" && row.location !== null),
				context,
			);
			const main = settings.rows.find((row) => row.conversation === "1");
			assert.equal(main?.model?.model, model.model);
			assert.equal(main?.location?.folder, server.home);

			// GET is refused until it is accepted; then the query token works (a bookmarklet's form).
			assert.equal((await fetch(`${url}?token=${encodeURIComponent(token)}`)).status, 405);
			await hold((ref, call) =>
				ref.configure!(
					{
						methods: ["GET", "POST"],
						script: 'if (request.query.skip) return null; return { prompt: "Ref " + request.query.ref };',
					},
					call,
				),
			);
			const viaQuery = await fetch(`${url}?token=${encodeURIComponent(token)}&ref=main`);
			assert.equal(viaQuery.status, 200);
			const ignored = await fetch(`${url}?token=${encodeURIComponent(token)}&skip=1&echo=${token}`, {
				headers: { ...crossSite, "x-pi-delivery-id": `echo-${token}` },
			});
			assert.equal(ignored.status, 202);
			assert.equal(ignored.headers.get("cache-control"), "no-store");
			assert.equal(ignored.headers.get("access-control-allow-origin"), null);
			const ignoredResult = await ignored.json();
			assert.equal(ignoredResult.sent, false);
			assert.ok(!ignoredResult.requestId.includes(token));

			// Test can run either the saved script or a draft, without saving it or adding history.
			const request = { method: "GET", query: "ref=dev" } as const;
			const totalBeforeTest = (await hold((ref, call) => until(ref.history!, () => true, call))).total;
			const tested = await hold((ref, call) => ref.test!({ request }, call));
			assert.deepEqual([tested.ok, tested.prompt], [true, "Ref dev"]);
			const draft = await hold((ref, call) => ref.test!({ request, script: 'return { prompt: "Draft" };' }, call));
			assert.deepEqual([draft.ok, draft.prompt], [true, "Draft"]);
			const empty = await hold((ref, call) => ref.test!({ request, script: "" }, call));
			assert.match(empty.prompt ?? "", /^Webhook "Deploy notices" received a GET request\./);
			assert.equal((await hold((ref, call) => ref.test!({ request }, call))).prompt, "Ref dev");
			assert.equal((await hold((ref, call) => until(ref.history!, () => true, call))).total, totalBeforeTest);

			// A disabled webhook refuses; the Pi-wide body cap and the webhook's own rate limit apply.
			await hold((ref, call) => ref.configure!({ enabled: false, script: "" }, call));
			assert.equal((await post({ authorization: `Bearer ${token}` })).status, 403);
			await hold((ref, call) => ref.configure!({ enabled: true }, call));
			const limits = await admin.root(async (call) => {
				const list = await call.get(ThingsList, {
					workspace: PI_WORKSPACE,
					kind: WebhookLimitsKind.name,
					from: "",
				});
				try {
					const listed = await until(list.list, (value) => value.rows.length > 0, call);
					return idOf(WebhookLimitsKind, listed.rows[0]!) as WebhookLimitsId;
				} finally {
					list.release();
				}
			}, context);
			await admin.root(async (call) => {
				const ref = await call.get(WebhookLimitsKind.contract, { workspace: PI_WORKSPACE, thing: limits });
				try {
					await ref.change!({ maxPayloadBytes: 1_024 }, call);
				} finally {
					ref.release();
				}
			}, context);
			assert.equal((await post({}, "x".repeat(2_048))).status, 401);
			assert.equal((await post({ authorization: `Bearer ${token}` }, "x".repeat(2_048))).status, 413);
			await hold((ref, call) => ref.setRateLimit!({ perMinute: 1 }, call));
			assert.equal((await post({ authorization: `Bearer ${token}` })).status, 200);
			const throttled = await post({ authorization: `Bearer ${token}` });
			assert.equal(throttled.status, 429);
			const wait = Number(throttled.headers.get("retry-after"));
			assert.ok(wait >= 1 && wait <= 60, `Retry-After ${wait}`);
			assert.equal((await throttled.json()).retryAfter, wait);
			// The Pi-wide limit answers 429 too, for every webhook.
			await hold((ref, call) => ref.setRateLimit!({ perMinute: 0 }, call));
			await admin.root(async (call) => {
				const ref = await call.get(WebhookLimitsKind.contract, { workspace: PI_WORKSPACE, thing: limits });
				try {
					await ref.change!({ perMinute: 1 }, call);
				} finally {
					ref.release();
				}
			}, context);
			const global = await post({ authorization: `Bearer ${token}` });
			assert.equal(global.status, 429);
			assert.ok(Number(global.headers.get("retry-after")) >= 1);

			// Rotating the token retires the old one.
			const rotated = await hold(async (ref, call) => (await ref.rotateToken!(call)).token);
			assert.notEqual(rotated, token);
			assert.equal((await post({ authorization: `Bearer ${token}` })).status, 401);

			const history = await hold((ref, call) =>
				until(ref.history!, (value) => value.rows.some((row) => row.status === "throttled"), call),
			);
			assert.deepEqual(
				history.rows.map((row) => row.status),
				["throttled", "throttled", "delivered", "ignored", "delivered", "duplicate", "delivered"],
			);
			assert.ok(history.rows.find((row) => row.status === "ignored")?.payloadPreview.includes("redacted"));
			assert.ok(!JSON.stringify(history).includes(token));

			// Too many refused tokens from one client: 429 before any lookup, for any id.
			let refusedStatus = 0;
			for (let attempt = 0; attempt < 40 && refusedStatus !== 429; attempt++) {
				refusedStatus = (await post({ authorization: "Bearer guess" })).status;
			}
			assert.equal(refusedStatus, 429);
			assert.equal((await post({ authorization: `Bearer ${rotated}` })).status, 429);
		} finally {
			if (harness) await harness.close(context);
			await server.close(context);
			await rm(source, { recursive: true, force: true });
		}
	},
);
