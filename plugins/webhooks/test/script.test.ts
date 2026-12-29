import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, test } from "node:test";
import { scriptRequest } from "../policy.ts";
import { runWebhookScript, webhookSandbox } from "../script.ts";

const sandbox = webhookSandbox(undefined);
after(() => sandbox.close());

const request = scriptRequest({
	method: "POST",
	path: "/x/rcarmo.webhooks/abc",
	query: new URLSearchParams({ token: "secret", ref: "main" }),
	headers: [
		["authorization", "Bearer secret"],
		["x-signature", createHmac("sha256", "k").update('{"type":"push"}').digest("hex")],
	],
	body: '{"type":"push"}',
	webhook: { id: "abc", name: "Deploys" },
	receivedAtMs: 0,
});

const run = (script: string) => runWebhookScript(() => sandbox, script, request, "fallback", undefined);

test("no script sends the fallback prompt", async () => {
	assert.deepEqual(await run(""), { ok: true, prompt: "fallback", value: null, output: [], error: null });
});

test("a script verifies an HMAC with crypto.* and returns a prompt with data", async () => {
	const outcome = await run(`
		const expected = await crypto.hmac({ key: "k", data: request.body });
		const ok = await crypto.timingSafeEqual({ a: expected, b: request.headers["x-signature"] });
		console.log("verified", ok);
		if (!ok) return null;
		return { prompt: "Deploy " + request.query.ref, type: request.json.type, sha: await crypto.hash({ data: "x" }) };
	`);
	assert.equal(outcome.ok, true);
	assert.match(outcome.prompt ?? "", /^Deploy main\n\nWebhook data:/);
	assert.match(outcome.prompt ?? "", /"type": "push"/);
	assert.deepEqual(outcome.output, ["verified true"]);
	assert.equal(
		JSON.parse(outcome.value ?? "null").sha,
		"2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
	);
});

test("the script never sees the token and has no network or modules", async () => {
	const outcome = await run(
		`return { prompt: JSON.stringify([request.query.token ?? null, request.headers.authorization ?? null, typeof fetch, typeof require, typeof process]) };`,
	);
	assert.equal(outcome.prompt, '[null,null,"undefined","undefined","undefined"]');
});

test("null ignores the request; a thrown error or a bad value fails", async () => {
	assert.deepEqual(await run("return null;"), { ok: true, prompt: null, value: null, output: [], error: null });
	const thrown = await run('throw new TypeError("bad signature");');
	assert.equal(thrown.ok, false);
	assert.match(thrown.error ?? "", /TypeError: bad signature/);
	const wrong = await run("return 42;");
	assert.equal(wrong.ok, false);
	assert.match(wrong.error ?? "", /must return an object/);
});
