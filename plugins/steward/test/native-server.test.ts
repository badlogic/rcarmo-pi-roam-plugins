import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	ThingsList,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { ModelProvider, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardMasking } from "../../../shared/steward-contract.ts";
import { replayStewardHistory, storedStewardBackend } from "../attribution.ts";
import { StewardModels, StewardProxy } from "../contract.ts";
import { AUTO_MODEL_ID } from "../model.ts";
import { RouteTag } from "../route-tag.ts";
import { isContinuityRef } from "../wire.ts";

const KEY = "synthetic-steward-key-a5e7";
const HEADER_VALUE = "synthetic-steward-header-d18a";
const DEFINITION_HEADER = "synthetic-steward-definition-h9b3";
const HAS_SECRET = /synthetic-steward-(?:key|header|definition)/i;
const ALLOWED = ids.model("fixture-chat");
const SECOND = ids.model("fixture-second-chat");
const MASKED = ids.model("fixture-masked");
const SYSTEM_MARKER = "Steward fixture system marker 57c2";
const TOOL_RESULT = "Steward fixture tool result 7a29";
const NATIVE_CALL = "fixture_tool_1";

function reply(delta: object, reason: "tool_calls" | "stop", fragments: readonly object[] = []) {
	const body = (value: object, finish_reason: string | null) => ({
		id: "fixture-chat-completion",
		object: "chat.completion.chunk",
		created: 1,
		model: ALLOWED,
		choices: [{ index: 0, delta: value, finish_reason }],
	});
	const frames = [
		body({ role: "assistant", ...delta }, null),
		...fragments.map((fragment) => body(fragment, null)),
		body({}, reason),
	]
		.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
		.join("");
	return `${frames}data: [DONE]\n\n`;
}

test("native Steward pins Auto through a normalized tool round without returning auth", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "steward-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	const requests: { body: unknown; auth: boolean; providerHeader: boolean; definitionHeader: boolean }[] = [];
	const stub = createServer(async (req, res) => {
		try {
			if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
				res.writeHead(418).end();
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req) {
				const buffer = Buffer.from(chunk);
				size += buffer.length;
				if (size > 1024 * 1024) throw new Error("fixture request too large");
				chunks.push(buffer);
			}
			requests.push({
				body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
				auth: req.headers.authorization === `Bearer ${KEY}`,
				providerHeader: req.headers["x-fixture-auth"] === HEADER_VALUE,
				definitionHeader: req.headers["x-fixture-definition"] === DEFINITION_HEADER,
			});
			const frames =
				requests.length === 1
					? reply(
							{
								tool_calls: [
									{
										index: 0,
										id: NATIVE_CALL,
										type: "function",
										function: {
											name: "codemode",
											arguments: JSON.stringify({ code: `return ${JSON.stringify(TOOL_RESULT)};` }),
										},
									},
								],
							},
							"tool_calls",
						)
					: requests.length === 2
						? reply({ content: `Fixture answer after the tool round. 0 retries. ${KEY.slice(0, 10)}` }, "stop", [
								{ content: KEY.slice(10) },
								{ content: ` ${DEFINITION_HEADER} ${MASKED}.` },
							])
						: undefined;
			if (frames) res.writeHead(200, { "content-type": "text/event-stream" }).end(frames);
			else
				res.writeHead(400, { "content-type": "application/json" }).end(
					JSON.stringify({
						error: { message: `Synthetic upstream error ${KEY} ${HEADER_VALUE} ${DEFINITION_HEADER}` },
					}),
				);
		} catch {
			res.writeHead(400).end();
		}
	});
	await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));
	t.after(async () => {
		await new Promise<void>((done) => stub.close(() => done()));
	});
	const address = stub.address();
	assert.ok(address && typeof address !== "string");
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	await writeFile(
		join(dataDir, "models.json"),
		JSON.stringify({
			providers: {
				"fixture-steward": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: KEY,
					headers: { "x-fixture-auth": HEADER_VALUE },
					models: [ALLOWED, SECOND, MASKED].map((id) => ({
						id,
						name: id,
						input: id === ALLOWED ? ["text", "image"] : ["text"],
						contextWindow: id === SECOND ? 8192 : 16_384,
						maxTokens: id === SECOND ? 512 : 1024,
						headers: { "x-fixture-definition": DEFINITION_HEADER },
					})),
				},
			},
		}),
		{ mode: 0o600 },
	);
	const staged = join(root, "catalogue");
	await stagePlugin(staged, "steward");
	server = await testServer({ dataDir, plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context);
	const client = await server.client(by, context);
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const upstream = await server.host.root(async (ctx) => {
		const models = await ctx.get(SessionModels, { workspace: pi, agents: "new" });
		await until(models.complete, Boolean, within("configured provider discovery", ctx));
		const row = (await models.list!({}, ctx)).find(({ models }) => models.some(({ model }) => model === ALLOWED));
		assert.ok(row);
		return row.provider;
	}, context);

	const harness = await testHarness(
		server,
		{
			plugins: [staged, builtInPlugin("prompt"), builtInPlugin("providers"), builtInPlugin("mentions")],
			settings: "agent thing",
		},
		context,
	);
	try {
		const workspace = harness.workspace;
		const steward = await client.root(async (ctx) => {
			const at = await ctx.get(Workspace, { workspace });
			await at.makeThing!(
				{ kind: InstructionsKind.name, name: "Fixture instructions", input: { text: SYSTEM_MARKER } },
				ctx,
			);
			// Follow the released workflow under review: create empty, then configure as a person in Settings.
			const made = await at.makeThing!({ kind: StewardModels.name, name: "Scoped Steward", input: {} }, ctx);
			const provider = idOf(ModelProvider, {
				thing: made.thing,
				kind: StewardModels.name,
				implements: ModelProvider.name,
			});
			assert.ok(provider);
			const ref = await ctx.get(StewardModels.contract, { workspace, thing: provider });
			await ref.setUpstream!({ upstream }, ctx);
			const initial = await until(
				ref.config!,
				({ revision, upstream: configured }) => revision === 1 && configured === upstream,
				within("persisted Settings config", ctx),
			);
			assert.deepEqual(initial.whitelist, []);
			const whitelist = [
				{ model: ALLOWED, modelName: "Fixture chat" },
				{ model: SECOND, modelName: "Fixture second chat" },
			];
			const changed = await ref.setWhitelist!({ whitelist }, ctx);
			assert.equal(changed.revision, initial.revision + 1);
			assert.deepEqual(changed.whitelist, whitelist);
			await ref.setRouter!(
				{ routerEnabled: true, order: [ALLOWED, SECOND], routerModel: "", fallbackModel: "" },
				ctx,
			);
			await at.hideThing!({ thing: upstream, shown: false }, ctx);
			return provider;
		}, context);

		await server.host.root(async (ctx) => {
			const outside = await ctx.get(SessionModels, { workspace: pi, agents: "new" });
			await until(
				outside.providers,
				(providerIds) => providerIds.includes(upstream),
				within("upstream visible at Pi", ctx),
			);
			const masking = await ctx.get(StewardMasking, {});
			const { entries } = await masking.list({ workspace }, ctx);
			assert.deepEqual(entries.find((entry) => entry.meta === steward)?.masked, [MASKED]);
		}, context);

		await harness.host.root(async (ctx) => {
			const models = await ctx.get(SessionModels, { workspace, agents: "own" });
			await until(
				models.providers,
				(providerIds) => providerIds.includes(steward) && !providerIds.includes(upstream),
				within("scope exposes Steward only", ctx),
			);
			const visible = await models.list!({}, ctx);
			assert.deepEqual(
				visible.find(({ provider }) => provider === steward)?.models.map(({ model }) => model),
				[AUTO_MODEL_ID, ALLOWED, SECOND],
			);
			assert.equal(
				visible.some(({ provider }) => provider === upstream),
				false,
			);
			await assert.rejects(
				models.definition!({ provider: steward, model: MASKED }, ctx),
				/offers no model|not offered/i,
			);
			const definition = await models.definition!({ provider: steward, model: ALLOWED }, ctx);
			assert.equal(HAS_SECRET.test(JSON.stringify(definition)), false);
			assert.equal(JSON.stringify(definition).includes(MASKED), false);
			const auto = await models.definition!({ provider: steward, model: AUTO_MODEL_ID }, ctx);
			assert.equal(typeof auto, "object");
			assert.match(JSON.stringify(auto), /"contextWindow":8192/);
			assert.match(JSON.stringify(auto), /"input":\["text"\]/);
			assert.match(JSON.stringify(auto), /"maxTokens":512/);
			const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			assert.equal(ref.config, undefined);
			assert.equal(ref.setWhitelist, undefined);
			assert.deepEqual((await ref.authorize!({ model: ALLOWED }, ctx)).auth, { apiKey: "steward" });
			await assert.rejects(ref.authorize!({ model: MASKED }, ctx), /request refused/i);
			const proxy = await ctx.get(StewardProxy, { meta: steward });
			await assert.rejects(proxy.start({ model: MASKED, context: { messages: [] } }, ctx), /request refused/i);
			await assert.rejects(ctx.get(StewardMasking, {}), /server code only|not admitted/i);
		}, context);
		assert.equal(
			requests.length,
			0,
			"catalog, definition and authorization checks did not dispatch an upstream request",
		);

		// A later holder unmounting must not unregister the live worker's provider.
		const viewer = await server.client(
			await person(server, { name: "Fixture viewer", in: [workspace], role: "viewer" }, context),
			context,
		);
		try {
			const brief = await viewer.get(StewardModels.contract, { workspace, thing: steward }, context);
			await until(
				brief.info,
				({ providerName }) => providerName === "Steward",
				within("second holder opened", context),
			);
		} finally {
			await viewer.close(context);
		}

		await client.root(async (ctx) => {
			const agents = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
			const { rows } = await until(agents.list, (value) => value.rows.length === 1, within("session agent", ctx));
			const thing = idOf(AgentKind, rows[0]!)!;
			const agent = await ctx.get(AgentKind.contract, { workspace, thing });
			const main = await until(agent.main!, (value) => value !== null, within("main conversation", ctx));
			assert.ok(main);
			const model = { provider: steward, model: AUTO_MODEL_ID, thinking: "off" } as const;
			await agent.setModel!({ model }, ctx);
			await agent.setModel!({ conversation: main, model }, ctx);
		}, context);
		const result = await harness.ask("Exercise one harmless tool round.", context);
		if (result.status !== "done") {
			const snap = await (await (await harness.harness(context)).durable.root(context)).context(context);
			const assistant = snap.messages.findLast((message) => message.role === "assistant");
			const diagnostic = [result.reason, JSON.stringify(result.detail ?? null), assistant?.errorMessage ?? ""]
				.join(" / ")
				.replace(/synthetic-steward-(?:key|header|definition)-[a-z0-9]+/gi, "[redacted]");
			assert.fail(
				`expected a reply via Steward (${steward}), not direct upstream (${upstream}); ${requests.length} fixture request(s): ${diagnostic}`,
			);
		}
		assert.equal(requests.length, 2);
		for (const { body, auth, providerHeader, definitionHeader } of requests) {
			assert.equal(auth, true);
			assert.equal(providerHeader, true);
			assert.equal(definitionHeader, true);
			const shape = body as {
				model: string;
				messages: { role: string; content?: unknown }[];
				tools: { function: { name: string } }[];
			};
			assert.equal(shape.model, ALLOWED);
			assert.ok(
				shape.messages.some(
					({ role, content }) => role === "system" && JSON.stringify(content).includes(SYSTEM_MARKER),
				),
			);
			assert.ok(shape.tools.some(({ function: tool }) => tool.name === "codemode"));
		}
		const second = requests[1]!.body as {
			messages: { role: string; content?: unknown; tool_call_id?: string; tool_calls?: { id: string }[] }[];
		};
		const continuedCall = second.messages.find(({ role, tool_calls }) => role === "assistant" && tool_calls?.length)
			?.tool_calls?.[0]?.id;
		assert.ok(isContinuityRef(continuedCall));
		assert.notEqual(continuedCall, NATIVE_CALL);
		assert.ok(
			second.messages.some(
				({ role, content, tool_call_id }) =>
					role === "tool" && tool_call_id === continuedCall && JSON.stringify(content).includes(TOOL_RESULT),
			),
		);
		assert.doesNotMatch(JSON.stringify(second), new RegExp(NATIVE_CALL));
		assert.equal(HAS_SECRET.test(JSON.stringify(result)), false);
		const conversation = await (await harness.harness(context)).durable.root(context);
		let settled = await conversation.context(context);
		for (let attempt = 0; attempt < 100 && !settled.entries.some((e) => e.kind === RouteTag.kind); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			settled = await conversation.context(context);
		}

		assert.doesNotMatch(JSON.stringify(settled.messages), new RegExp(NATIVE_CALL));
		assert.ok(
			settled.messages.some(
				(message) =>
					message.role === "assistant" &&
					isContinuityRef(message.responseId) &&
					message.content.some((block) => block.type === "toolCall" && isContinuityRef(block.id)),
			),
		);
		const answer = settled.messages.findLast((message) => message.role === "assistant");
		assert.ok(answer);
		assert.equal(answer.model, ALLOWED);
		assert.equal(answer.responseModel, ALLOWED);
		assert.equal(storedStewardBackend(answer), ALLOWED);
		const tags = settled.entries.filter((e) => e.kind === RouteTag.kind);
		assert.equal(tags.length, 1);
		assert.deepEqual(tags[0]?.data, {
			answer: settled.entries.findLast((e) => e.model?.[0]?.role === "assistant")?.id,
			backend: ALLOWED,
			separated: false,
		});
		assert.equal(tags[0]?.model?.length ?? 0, 0);
		assert.equal(settled.messages.filter((m) => m.role === "assistant").length, 2);

		assert.equal(
			HAS_SECRET.test(JSON.stringify(answer)),
			false,
			"successful assistant output must not retain credential fragments",
		);
		assert.deepEqual(answer.content, [
			{ type: "text", text: `Fixture answer after the tool round. 0 retries. [redacted] [redacted] ${MASKED}.` },
		]);
		const lastTool = settled.messages.findLastIndex((message) => message.role === "toolResult");
		assert.ok(lastTool > 0);
		const continuation = {
			messages: replayStewardHistory(normalizeContext({ messages: settled.messages.slice(0, lastTool + 1) }))
				.messages,
		};
		const assertRetryWithoutDispatch = async (before: number, transcript = continuation) => {
			await harness.host.root(
				async (ctx) => {
					const proxy = await ctx.get(StewardProxy, { meta: steward });
					const { requestId } = await proxy.start(
						{ model: AUTO_MODEL_ID, context: transcript, options: { sessionId: "forged-provider-session" } },
						ctx,
					);
					const events: unknown[] = [];
					for (let cursor = 0; ; ) {
						const page = await proxy.events({ requestId, cursor }, ctx);
						events.push(...page.events);
						if (page.done) break;
						cursor = page.nextCursor;
					}
					assert.deepEqual(events, [{ type: "error", reason: "retry" }]);
				},
				withAbortSignal(AbortSignal.timeout(10_000), context),
			);
			assert.equal(requests.length, before, "a stale tool round must not dispatch to another account or model");
		};

		await assertRetryWithoutDispatch(2, {
			messages: continuation.messages.map((message) =>
				message.role === "assistant" ? { ...message, responseId: "00000000-0000-0000-0000-000000000000" } : message,
			),
		});

		await harness.host.root(
			async (ctx) => {
				const proxy = await ctx.get(StewardProxy, { meta: steward });
				const { requestId } = await proxy.start(
					{
						model: ALLOWED,
						context: { messages: [{ role: "user", content: "Synthetic error fixture", timestamp: 1 }] },
					},
					ctx,
				);
				const events: unknown[] = [];
				for (let cursor = 0; ; ) {
					const page = await proxy.events({ requestId, cursor }, ctx);
					events.push(...page.events);
					if (page.done) break;
					cursor = page.nextCursor;
				}
				assert.ok(
					events.some((event) => event && typeof event === "object" && "type" in event && event.type === "error"),
				);
				assert.equal(HAS_SECRET.test(JSON.stringify(events)), false);
			},
			withAbortSignal(AbortSignal.timeout(10_000), context),
		);
		assert.equal(requests.length, 3);
		await client.root(async (ctx) => {
			const editor = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			await editor.setWhitelist!({ whitelist: [{ model: SECOND }] }, ctx);
		}, context);
		await assertRetryWithoutDispatch(3);
		await harness.host.root(async (ctx) => {
			const held = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			await client.root(async (personCtx) => {
				const editor = await personCtx.get(StewardModels.contract, { workspace, thing: steward });
				const before = (
					await until(editor.config!, ({ revision }) => revision > 1, within("configured whitelist", personCtx))
				).revision;
				const updated = await editor.setWhitelist!({ whitelist: [] }, personCtx);
				assert.equal(updated.revision, before + 1);
			}, context);
			await until(held.models, ({ rows }) => rows.length === 0, within("held whitelist updates live", ctx));
			const proxy = await ctx.get(StewardProxy, { meta: steward });
			await assert.rejects(proxy.start({ model: ALLOWED, context: { messages: [] } }, ctx), /request refused/i);
		}, context);
		assert.equal(requests.length, 3, "a cleared whitelist refuses the next request without upstream dispatch");
		assert.deepEqual(harness.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await harness.close(context);
	}
});
