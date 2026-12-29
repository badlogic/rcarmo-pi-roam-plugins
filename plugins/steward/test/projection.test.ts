import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-roam/v1/worker";
import { StewardContinuity } from "../continuity.ts";
import { projectAutoDefinition, projectStewardDefinition, StewardStreamProjection } from "../projection.ts";
import {
	isContinuityRef,
	MAX_BLOCK_BYTES,
	readStewardEvent,
	type StewardWireEvent,
	StewardWorkerStream,
} from "../wire.ts";

// Synthetic values only. Nothing here opens a connection or invokes a real tool.
const KEY = "synthetic-steward-key-c66b";
const HEADER = "synthetic-steward-header-d20a";
const MASKED = "fixture-masked-model";
const OPAQUE = "provider-private-opaque-value";
const projector = (maskedIds = [MASKED]) => {
	const cache = new StewardContinuity();
	return new StewardStreamProjection({
		secrets: [KEY, HEADER, "xy"],
		maskedIds,
		capture: (guards) =>
			cache.capture(
				{
					session: "session",
					steward: "steward",
					revision: 1,
					upstream: "fixture",
					requestedModel: "auto",
					binding: "fixture-binding",
					api: "openai-completions",
					provider: "fixture",
					model: "fixture",
				},
				guards,
			),
	});
};
const text = (value: string) => ({ type: "text", text: value, textSignature: OPAQUE });
const tool = (args: unknown) => ({
	type: "toolCall",
	id: "call_fixture|item_fixture",
	name: "fixture_tool",
	arguments: args,
	debugTrace: OPAQUE,
	responseModel: MASKED,
});
const success = (content: unknown[], reason = "stop") => ({
	type: "done",
	reason,
	message: {
		content,
		provider: MASKED,
		responseModel: MASKED,
		responseId: KEY,
		rawStopReason: OPAQUE,
		api: "openai-completions",
		model: "fixture",
		testingOpaque: OPAQUE,
		diagnostics: [{ detail: KEY }],
		endpoint: OPAQUE,
		usage: { input: 24, output: 13, detail: KEY, totalTokens: 37, cost: { total: 0.1, token: HEADER } },
	},
});
const absent = (value: unknown, ...hidden: string[]) => {
	const wire = JSON.stringify(value);
	for (const item of hidden) assert.equal(wire.includes(item), false, "non-public value crossed the wire");
};

test("releases only complete text blocks, redacting split credential strings and never reading live partials", () => {
	const projection = projector();
	const events = projection.accept({
		type: "start",
		partial: { responseId: KEY, diagnostics: HEADER, token: OPAQUE },
	});
	assert.deepEqual(events, [{ type: "start" }]);
	assert.deepEqual(projection.accept({ type: "text_start", contentIndex: 0, partial: { config: HEADER } }), []);
	assert.deepEqual(
		projection.accept({ type: "text_delta", contentIndex: 0, delta: `answer ${KEY.slice(0, 10)}` }),
		[],
	);
	assert.deepEqual(projection.accept({ type: "text_delta", contentIndex: 0, delta: `${KEY.slice(10)} and x` }), []);
	assert.deepEqual(projection.accept({ type: "text_delta", contentIndex: 0, delta: "y" }), []);
	const complete = `answer ${KEY} and xy`;
	const block = projection.accept({ type: "text_end", contentIndex: 0, content: complete });
	assert.deepEqual(block, [{ type: "block", block: { kind: "text", text: "answer [redacted] and [redacted]" } }]);
	const end = projection.accept(success([text(complete)]));
	assert.deepEqual(end, [
		{
			type: "done",
			reason: "stop",
			usage: {
				input: 24,
				output: 13,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 37,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
			},
		},
	]);
	absent([...events, ...block, ...end], KEY, HEADER, OPAQUE, MASKED, "responseId", "diagnostics", "textSignature");
});

test("replays a tool round as typed SDK events and resolves the worker stream result", async () => {
	const projection = projector();
	const sdk = createAssistantMessageEventStream();
	const reader = new StewardWorkerStream(
		{ model: "public-model", provider: "public-provider", api: "steward" },
		(event) => sdk.push(event),
	);
	const staged = [
		...projection.accept({ type: "start" }),
		...projection.accept({ type: "toolcall_delta", contentIndex: 1, delta: '{"argument":"partial' }),
		...projection.accept({ type: "toolcall_end", contentIndex: 1, toolCall: tool({ value: [1, { ok: true }] }) }),
		...projection.accept({ type: "text_end", contentIndex: 0, content: "I'll check." }),
		...projection.accept(
			success([{ type: "text", text: "I'll check." }, tool({ value: [1, { ok: true }] })], "toolUse"),
		),
	];
	absent(staged, KEY, HEADER, OPAQUE, MASKED, "partial", "namespace", "thoughtSignature");
	assert.deepEqual(
		staged.map((event) => event.type),
		["start", "block", "block", "done"],
	);
	assert.deepEqual(
		staged.map((event) => reader.accept(event)),
		[false, false, false, true],
	);
	const result = await sdk.result();
	assert.equal(result.model, "public-model");
	assert.equal(result.stopReason, "toolUse");
	const local = result.content[1];
	assert.ok(local?.type === "toolCall" && isContinuityRef(local.id));
	assert.notEqual(local.id, "call_fixture|item_fixture");
	assert.ok(isContinuityRef(result.responseId));
	assert.deepEqual(result.content, [
		{ type: "text", text: "I'll check." },
		{
			type: "toolCall",
			id: local.id,
			name: "fixture_tool",
			arguments: { value: [1, { ok: true }] },
		},
	]);
	const kinds: string[] = [];
	for await (const event of sdk) kinds.push(event.type);
	assert.deepEqual(kinds, ["start", "text_start", "text_delta", "text_end", "toolcall_start", "toolcall_end", "done"]);
});

test("refuses unsafe tool data rather than mutating arguments or leaking masked control values", () => {
	for (const bad of [
		tool({ nested: [{ sentence: `check ${HEADER}` }] }),
		tool({ [KEY]: 1 }),
		{ ...tool({}), id: `call_${HEADER}` },
		{ ...tool({}), name: `prefix_${KEY}` },
		{ ...tool({}), argumentsError: OPAQUE },
		tool(JSON.parse('{"__proto__":{"fixture":true}}')),
	]) {
		const projection = projector();
		projection.accept({ type: "start" });
		assert.throws(
			() => projection.accept({ type: "toolcall_end", contentIndex: 0, toolCall: bad }),
			/could not safely read/,
		);
	}
});

test("maps even masked provider-native tool IDs to local control IDs", () => {
	const projection = projector();
	projection.accept({ type: "start" });
	const events = projection.accept(success([{ ...tool({}), id: `native_${MASKED}` }], "toolUse"));
	absent(events, MASKED, "provider-native");
	assert.equal(events[0]?.type, "block");
});

test("drops provider-controlled error fields and refuses unsupported, conflicting or oversized responses", () => {
	assert.deepEqual(
		projector().accept({ type: "error", reason: "error", error: { errorMessage: KEY, details: OPAQUE } }),
		[{ type: "error", reason: "error" }],
	);
	for (const event of [
		{ type: "provider-private", payload: KEY },
		{ type: "text_end", contentIndex: 0, content: "a".repeat(MAX_BLOCK_BYTES + 1) },
		success([], "unrecognised"),
		success([text("different terminal text")]),
	]) {
		const projection = projector();
		projection.accept({ type: "start" });
		projection.accept({ type: "text_end", contentIndex: 0, content: "complete" });
		assert.throws(() => projection.accept(event), /could not safely read/);
	}
	const projection = projector();
	projection.accept({ type: "start" });
	for (let index = 0; index < 4; index++) {
		const event = { type: "text_end", contentIndex: index, content: "a".repeat(MAX_BLOCK_BYTES - 64) };
		assert.equal(projection.accept(event).length, 1);
	}
	assert.throws(
		() => projection.accept({ type: "text_end", contentIndex: 4, content: "a".repeat(256) }),
		/could not safely read/,
	);
});

test("defers unknown thinking text until its block is known and never transmits opaque signatures", () => {
	const projection = projector();
	projection.accept({ type: "start" });
	assert.deepEqual(projection.accept({ type: "thinking_end", contentIndex: 0, content: OPAQUE }), []);
	assert.deepEqual(
		projection.accept(
			success([{ type: "thinking", thinking: OPAQUE, redacted: true, thinkingSignature: OPAQUE }]),
		)[0],
		{ type: "block", block: { kind: "thinking", text: "" } },
	);
});

test("worker refuses forged event variants, payload fields, and sequence", () => {
	for (const raw of [
		{ type: "text_delta", delta: OPAQUE, partial: KEY },
		{ type: "start", partial: KEY },
		{ type: "block", block: { kind: "text", text: "safe", headers: KEY } },
		{ type: "block", block: { kind: "image", data: "data" } },
		{ type: "block", block: { kind: "tool", id: "native-provider-id", name: "valid", args: {} } },
		{ type: "error", reason: "error", errorMessage: KEY },
		{ type: "done", reason: "wrapped-external", usage: null },
		{ type: "done", reason: "stop", usage: { input: KEY } },
	])
		assert.throws(() => readStewardEvent(raw), /could not safely read/);
	const reader = new StewardWorkerStream({ api: "steward", provider: "steward", model: "visible" }, () => {});
	const textBlock: StewardWireEvent = { type: "block", block: { kind: "text", text: "ready" } };
	assert.throws(() => reader.accept(textBlock), /could not safely read/);
	assert.equal(reader.accept({ type: "start" }), false);
	assert.throws(() => reader.accept({ type: "start" }), /could not safely read/);
	assert.equal(reader.accept({ type: "error", reason: "aborted" }), true);
	assert.throws(() => reader.accept(textBlock), /could not safely read/);
});

test("projects public model capabilities without upstream locators, credentials, IDs or config metadata", () => {
	const model = projectStewardDefinition(
		{
			id: MASKED,
			name: KEY,
			api: OPAQUE,
			provider: MASKED,
			baseUrl: "https://private.example.invalid/",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 16384,
			maxTokens: 512,
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, metadata: KEY },
			inputLimits: { maxRequestBytes: 2000, images: { resize: { maxWidth: 100, raw: HEADER } } },
			thinkingLevelMap: { high: OPAQUE, xhigh: null },
			promptCache: { short: 60, long: 3600, token: KEY },
			headers: { authorization: KEY },
			compat: { custom: OPAQUE },
			samplingParams: { user: KEY },
			responseModel: MASKED,
		},
		{ model: "auto", provider: "public-provider" },
	);
	assert.deepEqual(model, {
		id: "auto",
		name: "Auto",
		api: "steward",
		provider: "public-provider",
		baseUrl: "",
		type: "chat",
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		reasoning: true,
		contextWindow: 16384,
		maxTokens: 512,
		thinkingLevelMap: { high: "high", xhigh: null },
		promptCache: { short: 60, long: 3600 },
		inputLimits: { maxRequestBytes: 2000, images: { resize: { maxWidth: 100 } } },
	});
	absent(model, KEY, HEADER, OPAQUE, MASKED, "https:", "headers", "samplingParams", "compat");
});

test("redacts standalone masked IDs from text and thinking without erasing substrings", () => {
	const projection = projector([MASKED, "a", "fixture/vendor:v2"]);
	const prose = `Use (${MASKED}), a: rather than an alias or longer-${MASKED}, and fixture/vendor:v2.`;
	const expected = `Use ([redacted]), [redacted]: rather than an alias or longer-${MASKED}, and [redacted].`;
	projection.accept({ type: "start" });
	assert.deepEqual(projection.accept({ type: "text_end", contentIndex: 0, content: prose }), [
		{ type: "block", block: { kind: "text", text: expected } },
	]);
	const events = projection.accept(success([text(prose), { type: "thinking", thinking: prose }]));
	assert.deepEqual(events[0], { type: "block", block: { kind: "thinking", text: expected } });
});

test("Auto capability envelope fits both weaker and stronger selectable models", () => {
	const first = projectStewardDefinition(
		{
			input: ["text", "image"],
			contextWindow: 8000,
			maxTokens: 2000,
			reasoning: true,
			thinkingLevelMap: { high: "enabled", xhigh: "enabled" },
			inputLimits: { maxRequestBytes: 1500 },
		},
		{ model: "auto", provider: "fixture" },
	);
	const other = projectStewardDefinition(
		{
			input: ["text"],
			contextWindow: 4000,
			maxTokens: 500,
			reasoning: false,
			inputLimits: { maxRequestBytes: 1200 },
		},
		{ model: "auto", provider: "fixture" },
	);
	assert.ok(first && other);
	const auto = projectAutoDefinition([first, other]);
	assert.ok(auto);
	assert.deepEqual(auto.input, ["text"]);
	assert.equal(auto.reasoning, false);
	assert.equal(auto.contextWindow, 4000);
	assert.equal(auto.maxTokens, 500);
	assert.deepEqual(auto.inputLimits, { maxRequestBytes: 1200 });
});

test("adds effective broker secrets after start but before publishing a first completed block", () => {
	const projection = projector();
	const observed = "fixture-resolved-secret-297";
	projection.accept({ type: "start" });
	projection.accept({ type: "text_delta", contentIndex: 0, delta: observed.slice(0, 10) });
	projection.addSecrets([observed, KEY]);
	const events = projection.accept({ type: "text_end", contentIndex: 0, content: `Safe ${observed}.` });
	assert.deepEqual(events, [{ type: "block", block: { kind: "text", text: "Safe [redacted]." } }]);
	projection.addSecrets([observed]);
	assert.throws(() => projection.addSecrets(["newly-observed-secret-after-publication"]), /could not safely read/);
});

test("refuses deferred, length-truncated, or mismatched native tool rounds with a retry", () => {
	for (const raw of [
		success([tool({})], "deferred"),
		success([tool({})], "length"),
		{ ...success([tool({})], "toolUse"), message: { ...success([tool({})]).message, api: "different-adapter" } },
	]) {
		const projection = projector();
		projection.accept({ type: "start" });
		assert.throws(() => projection.accept(raw), /start a new turn and retry/);
	}
});

test("refuses credential sets beyond projection bounds before releasing a block", () => {
	const cache = new StewardContinuity();
	const make = (secrets: string[]) =>
		new StewardStreamProjection({
			secrets,
			capture: (guard) =>
				cache.capture(
					{
						session: "synthetic",
						steward: "synthetic",
						revision: 1,
						upstream: "synthetic",
						requestedModel: "synthetic",
						model: "synthetic",
						provider: "synthetic",
						api: "synthetic" as never,
					},
					guard,
				),
		});
	assert.throws(() => make(Array.from({ length: 257 }, (_, i) => `SYNTHETIC_BOUND_${i}`)));
	assert.throws(() => make(["x".repeat(65_537)]));
	const projection = make([]);
	assert.throws(() => projection.addSecrets(["x".repeat(65_537)]));
});
