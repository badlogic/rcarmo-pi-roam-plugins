import assert from "node:assert/strict";
import { test } from "node:test";
import { trustedFetchKind, verifiedFetchApi } from "../fetch-observer.ts";

test("fetch observation admits verified built-ins and compatible/Radius, never arbitrary kinds or Bedrock", () => {
	for (const kind of ["pi.providers.compatible", "pi.providers.openai", "pi.providers.anthropic", "pi.radius.models"])
		assert.equal(trustedFetchKind(kind), true, kind);
	for (const kind of ["example.brokerfixture.models", "pi.providers.lookalike", "pi.providers", "pi.radius.fake"])
		assert.equal(trustedFetchKind(kind), false, kind);
	for (const api of [
		"openai-completions",
		"openai-responses",
		"openai-codex-responses",
		"azure-openai-responses",
		"anthropic-messages",
		"google-generative-ai",
		"google-vertex",
		"mistral-conversations",
		"pi-messages",
	])
		assert.equal(verifiedFetchApi(api), true, api);
	for (const api of ["bedrock-converse-stream", "broker-test-api", "example-custom"])
		assert.equal(verifiedFetchApi(api), false, api);
});
