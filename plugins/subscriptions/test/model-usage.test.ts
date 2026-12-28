import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { AssistantEntry, type Conversation, type Cursor, type EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { MODEL_USAGE_BARS, SubscriptionsModelUsage, SubscriptionsModelUsageWorker } from "../model-usage.ts";
import { collectModelStretch } from "../model-usage.worker.ts";

const main = conversationId(ROOT_CONVERSATION);
const other = conversationId(ids.conversation("2"));
const current = { provider: "example/provider", model: "fast" };
const second = { provider: "another/provider", model: "fast" };
const entry = (
	timestamp: number,
	tokens: number,
	selection = current,
	conversationId = main,
	options?: { kind?: string; cacheRead?: number; stopReason?: string },
) =>
	({
		kind: options?.kind ?? AssistantEntry.kind,
		conversationId,
		model: [
			{
				role: "assistant",
				timestamp,
				durationMs: 2,
				stopReason: options?.stopReason ?? "stop",
				...selection,
				usage: { totalTokens: tokens, cacheRead: options?.cacheRead ?? 0 },
			},
		],
	}) as unknown as EntryRecord;

const bins = (counts: readonly number[]) => counts.map((total) => ({ total, cacheRead: 0 }));

function history(items: EntryRecord[]) {
	let calls = 0;
	const source: Pick<Conversation, "entries" | "id"> = {
		id: main,
		entries: async (query, limit, cursor) => {
			assert.equal(query.order, "descending");
			calls++;
			const offset = cursor === undefined ? 0 : Number(cursor.offset);
			const next = offset + limit;
			return {
				items: items.slice(offset, next),
				...(next < items.length ? { next: { offset: next } satisfies Cursor } : {}),
			};
		},
	};
	return { source, calls: () => calls };
}

it("bins the latest exact model run at real times and leaves gaps between completed replies", async () => {
	const fixture = history([entry(5100, 20), entry(1100, 10), entry(710, 300, second), entry(100, 800)]);
	assert.deepEqual(await collectModelStretch(fixture.source, current, ctx), {
		histogram: { start: 1100, end: 5102, bars: bins([10, 0, 0, 0, 20]), total: 30 },
		partial: false,
	});
	assert.deepEqual(await collectModelStretch(fixture.source, second, ctx), { histogram: null, partial: false });
	assert.deepEqual(
		await collectModelStretch(history([entry(100, 0), entry(10, 99, current, other)]).source, current, ctx),
		{ histogram: null, partial: false },
	);
});

it("combines simultaneous replies in one bin and keeps its non-cumulative count", async () => {
	const { source } = history([entry(100, 10), entry(100, 30)]);
	assert.deepEqual(await collectModelStretch(source, current, ctx), {
		histogram: { start: 100, end: 102, bars: bins([40]), total: 40 },
		partial: false,
	});
});

it("excludes copied context and aborted replies and stops at another model on the same account", async () => {
	const sameAccountOtherModel = { ...current, model: "other" };
	const { source } = history([
		entry(7000, 45, current, main, { cacheRead: 30 }),
		entry(6500, 512, current, main, { kind: "pi.system" }),
		entry(6000, 233, current, main, { stopReason: "aborted" }),
		entry(5000, 133, sameAccountOtherModel, main, { stopReason: "error" }),
		entry(4000, 20, current, main, { cacheRead: 6 }),
		entry(3000, 500, sameAccountOtherModel),
		entry(2000, 1000, current),
	]);
	const result = await collectModelStretch(source, current, ctx);
	assert.deepEqual(result.histogram, {
		start: 4000,
		end: 7002,
		bars: [{ total: 20, cacheRead: 6 }, ...bins([0, 0]), { total: 45, cacheRead: 30 }],
		total: 65,
	});
	assert.deepEqual(await collectModelStretch(source, sameAccountOtherModel, ctx), { histogram: null, partial: false });
});

it("caps history pages and time bins without losing tokens from the sampled stretch", async () => {
	const fixture = history(Array.from({ length: 330 }, (_, i) => entry(1_000_000 - i * 1000, 5)));
	const result = await collectModelStretch(fixture.source, current, ctx);
	assert.equal(fixture.calls(), 4);
	assert.equal(result.partial, true);
	assert.equal(result.histogram?.bars.length, MODEL_USAGE_BARS);
	assert.equal(result.histogram?.start, 745000);
	assert.equal(result.histogram?.end, 1000002);
	assert.equal(result.histogram?.total, 1280);
	assert.equal(
		result.histogram?.bars.reduce((sum, n) => sum + n.total, 0),
		1280,
	);
});

it("reads committed model usage through the owner-only server bridge", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "subscription-model-usage-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	await stagePlugin(root, "subscriptions");
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const as = await owner(server, ctx);
		const ownerClient = await server.client(as, ctx);
		const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
		const provider = await testModelProvider(
			server,
			{ workspace: pi, by: as, script: ["A committed model answer."] },
			ctx,
		);
		const selection = { provider, model: ids.model("faux-1") };
		const { workspace } = await server.host.root(
			async (call) =>
				makeWorkspace(
					await call.get(Things, {}),
					SessionWorkspace,
					{
						workspace: pi,
						name: "Token series fixture",
						by: { kind: "person", person: as.person },
						input: { model: { ...selection, thinking: "off" }, shared: true, location: null },
					},
					call,
				),
			ctx,
		);
		const scope = { session: sessionOf(workspace), conversation: ROOT_CONVERSATION };
		const guest = await server.client(
			await person(server, { name: "Reader", in: [workspace], role: "viewer" }, ctx),
			ctx,
		);
		await assert.rejects(
			guest.root((call) => call.get(SubscriptionsModelUsage, scope), ctx),
			/Owner/i,
		);
		await assert.rejects(
			ownerClient.root((call) => call.get(SubscriptionsModelUsageWorker, scope), ctx),
			/server only|not admitted/i,
		);
		await ownerClient.root(async (call) => {
			const usage = await call.get(SubscriptionsModelUsage, scope);
			assert.deepEqual(await usage.stretch(selection, call), { histogram: null, partial: false });
			const watch = await usage.revision.watch(call);
			try {
				await until(usage.revision, (value) => value > 0, call);
				const revision = watch.value;
				const feed = await call.get(AgentConversation, scope);
				assert.ok(feed.submit);
				await feed.submit(
					{ parts: ["Answer this fixture"], whenBusy: "followUp", requestId: "usage-fixture" },
					call,
				);
				await until(usage.revision, (value) => value > revision, call);
				for (let retry = 0; retry < 80; retry++) {
					const result = await usage.stretch(selection, call);
					if ((result?.histogram?.total ?? 0) > 0) {
						assert.equal(result?.partial, false);
						return;
					}
					await new Promise((done) => setTimeout(done, 50));
				}
				assert.fail("The worker did not report committed usage");
			} finally {
				await watch.stop();
			}
		}, ctx);
	} finally {
		await server.close(ctx);
	}
});
