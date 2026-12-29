import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import {
	exposedModels,
	isExposed,
	maskingOf,
	normalizeStewardConfig,
	providerTypeOfKind,
	supportedUpstreamKind,
} from "../model.ts";

const info = (id: string): ModelInfo => ({
	model: id as ModelInfo["model"],
	name: id,
	reasoning: false,
	thinkingLevels: ["off"],
	contextWindow: 1000,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
});
const cfg = normalizeStewardConfig({
	upstream: "up1",
	upstreamName: "Up",
	upstreamKind: "pi.providers.anthropic",
	providerType: "anthropic",
	whitelist: [{ model: "a" }, { model: "gone" }, { model: "a" }],
	order: ["gone", "a", "nope"],
	routerEnabled: true,
	routerModel: "cheap",
	fallbackModel: "nope",
	revision: 3,
	updatedAt: 10,
});

test("empty whitelist fails closed", () => {
	const empty = normalizeStewardConfig({ upstream: "u", whitelist: [] });
	assert.deepEqual(exposedModels(empty, [info("a")]), []);
	assert.equal(isExposed(empty, "a" as never), false);
});
test("whitelist filtering, dedupe, order and fallback normalization", () => {
	assert.deepEqual(
		cfg.whitelist.map((i) => i.model),
		["a", "gone"],
	);
	assert.deepEqual(
		exposedModels(cfg, [info("a"), info("b")]).map((i) => i.model),
		["a"],
	);
	assert.deepEqual(cfg.order, ["gone", "a"]);
	assert.equal(cfg.fallbackModel, "");
	assert.equal(isExposed(cfg, "b" as never), false);
});
test("masking sets incl unavailable upstream", () => {
	assert.deepEqual(maskingOf(cfg, [info("a"), info("b")]), { exposed: ["a"], masked: ["b"], unavailable: ["gone"] });
	assert.deepEqual(maskingOf(cfg, undefined), { exposed: [], masked: [], unavailable: ["a", "gone"] });
});
test("loop prevention and supported kinds", () => {
	assert.equal(supportedUpstreamKind("rcarmo.steward.models"), false);
	assert.equal(supportedUpstreamKind("pi.providers.anthropic"), true);
	assert.equal(supportedUpstreamKind("rcarmo.musecode.models"), false);
	assert.equal(providerTypeOfKind("pi.radius.models"), "radius");
});

test("auto id is reserved and non-provider kinds are unsupported", () => {
	const reserved = normalizeStewardConfig({
		upstream: "u",
		whitelist: [{ model: "auto" }, { model: "a" }],
		routerModel: "auto",
	});
	assert.deepEqual(
		reserved.whitelist.map((i) => i.model),
		["a"],
	);
	assert.equal(reserved.routerModel, "");
	assert.equal(supportedUpstreamKind("pi.providers.model-provider"), false);
	assert.equal(supportedUpstreamKind("pi.providers."), false);
	assert.equal(supportedUpstreamKind("pi.providers.anthropic.evil"), false);
	assert.equal(supportedUpstreamKind("pi.radius.models"), true);
});
