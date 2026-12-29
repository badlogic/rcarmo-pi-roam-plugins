import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	MAX_BUFFERED_BYTES,
	ProxyStore,
	redactSecrets,
	sanitizeEvent,
	sanitizeOptions,
	secretsOfAuth,
	stripSecretKeys,
} from "../proxy.ts";

const KEY = "sk-live-SECRETKEY123456";

describe("worker-visible payloads carry no credentials", () => {
	test("options allowlist drops apiKey, headers, env and callbacks", () => {
		const out = sanitizeOptions({
			apiKey: KEY,
			headers: { authorization: `Bearer ${KEY}` },
			env: { OPENAI_API_KEY: KEY },
			signal: {},
			onPayload: () => {},
			onResponse: () => {},
			temperature: 0.5,
			maxTokens: 100,
			reasoning: "high",
			unknownField: KEY,
		});
		assert.deepEqual(out, { temperature: 0.5, maxTokens: 100, reasoning: "high" });
		assert.ok(!JSON.stringify(out).includes(KEY));
	});

	test("event snapshots redact secrets from error messages", () => {
		const event = sanitizeEvent(
			{ type: "error", error: { errorMessage: `upstream said ${KEY} invalid` } },
			secretsOfAuth({ auth: { apiKey: KEY, headers: { "x-key": "hdr-secret-99" } }, env: { A: "env-secret-77" } }),
		) as { error: { errorMessage: string } };
		assert.equal(event.error.errorMessage, "upstream said [redacted] invalid");
		assert.ok(!JSON.stringify(event).includes(KEY));
	});

	test("definitions strip headers and credential-shaped keys at any depth", () => {
		const def = stripSecretKeys({
			id: "m1",
			baseUrl: "https://example.invalid",
			headers: { authorization: KEY },
			compat: { apiKey: KEY, nested: { accessToken: KEY, keep: 1 } },
		});
		assert.deepEqual(def, { id: "m1", baseUrl: "https://example.invalid", compat: { nested: { keep: 1 } } });
	});

	test("redactSecrets ignores short strings", () => {
		assert.equal(redactSecrets("abc abc", ["abc"]), "abc abc");
	});
});

describe("ProxyStore", () => {
	test("owner binding: other session or steward cannot read a request", async () => {
		const store = new ProxyStore();
		const request = store.create("r1", "meta-a", "session-1");
		store.push(request, { type: "start" });
		assert.equal(store.get("r1", "meta-a", "session-2"), undefined);
		assert.equal(store.get("r1", "meta-b", "session-1"), undefined);
		assert.equal(store.get("r1", "meta-a", "session-1"), request);
		const page = await store.poll(request, 0, 10);
		assert.deepEqual(page.events, [{ type: "start" }]);
		assert.equal(page.nextCursor, 1);
		assert.equal(page.done, false);
		store.finish(request);
		const tail = await store.poll(request, 1, 10);
		assert.deepEqual(tail, { events: [], nextCursor: 1, done: true });
	});

	test("long poll wakes on push and drains the buffer", async () => {
		const store = new ProxyStore();
		const request = store.create("r2", "meta", "session");
		const polling = store.poll(request, 0, 5_000);
		setTimeout(() => store.push(request, { type: "text_delta", delta: "hi" }), 20);
		const page = await polling;
		assert.equal(page.events.length, 1);
		assert.equal(request.bufferedBytes, 0);
		assert.equal(request.events.length, 0);
	});

	test("backpressure pauses at the buffer cap", () => {
		const store = new ProxyStore();
		const request = store.create("r3", "meta", "session");
		request.bufferedBytes = MAX_BUFFERED_BYTES;
		assert.equal(store.shouldPause(request), true);
		store.finish(request);
		assert.equal(store.shouldPause(request), false);
	});

	test("sweep aborts idle requests and forgets finished ones", () => {
		const store = new ProxyStore();
		const idle = store.create("r4", "meta", "session", 0);
		const done = store.create("r5", "meta", "session", 0);
		store.finish(done);
		done.doneAt = 0;
		const dropped = store.sweep(Date.now());
		assert.deepEqual(dropped.sort(), ["r4", "r5"]);
		assert.equal(idle.controller.signal.aborted, true);
		assert.equal(store.size, 0);
	});

	test("active counts are per session", () => {
		const store = new ProxyStore();
		store.create("a", "meta", "s1");
		store.create("b", "meta", "s1");
		const done = store.create("c", "meta", "s2");
		store.finish(done);
		assert.equal(store.activeFor("s1"), 2);
		assert.equal(store.activeTotal(), 2);
	});
});
