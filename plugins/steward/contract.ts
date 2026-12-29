// The steward kind (`rcarmo.steward.models`): a model provider thing
// living in a place, wrapping an upstream provider thing and exposing only a
// whitelist of its models there. Configuration (upstream + whitelist) is stored
// on the thing, so it is folder-scoped; hiding the upstream in that place is the
// host's Disable here on the upstream thing.
import {
	arr,
	bool,
	EpochMs,
	editor,
	type IdOf,
	int,
	map,
	method,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import {
	ModelId,
	ModelInfo,
	ModelProvider,
	ProviderId,
	ProviderRows,
	RequestAuth,
} from "@earendil-works/pi-roam/v1/providers";
import { MAX_MODEL_ALLOWLIST_ITEMS, MAX_MODEL_LABEL_LENGTH } from "../../shared/model-allowlist/model-allowlist.ts";
import { messages } from "./messages.ts";
import { stewardPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** One whitelisted model on the wire: upstream model id + display snapshot. */
export const WhitelistItem = obj({
	model: ModelId,
	modelName: opt(str({ max: MAX_MODEL_LABEL_LENGTH })),
});
export type WhitelistItem = Static<typeof WhitelistItem>;

/**
 * A steward's configuration as everyone let in sees it: the upstream
 * provider thing (`upstream`, empty while unconfigured), its name/kind/pi-ai
 * type snapshots, the whitelist (PowerToys caps: at most 512), and the config
 * revision/time the masking hook reports.
 */
export const StewardConfig = obj({
	upstream: str({ max: 200 }),
	upstreamName: str({ max: MAX_MODEL_LABEL_LENGTH }),
	upstreamKind: str({ max: 200 }),
	providerType: str({ max: 100 }),
	whitelist: arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
	routerEnabled: bool(),
	order: arr(ModelId, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
	routerModel: str({ max: 256 }),
	fallbackModel: str({ max: 256 }),
	revision: int({ min: 0 }),
	updatedAt: EpochMs,
});
export type StewardConfig = Static<typeof StewardConfig>;

/** How a steward stands now, for its Settings status line. */
export const StewardStatus = obj({
	state: oneOf("unconfigured", "empty", "ready", "upstreamMissing", "unsupported"),
	exposed: int({ min: 0 }),
	masked: int({ min: 0 }),
	unavailable: int({ min: 0 }),
});
export type StewardStatus = Static<typeof StewardStatus>;

/** Last Auto routing decision, for Settings/agent status explainability. */
export const RouteDecision = obj({
	at: EpochMs,
	chosen: str({ max: 256 }),
	routerModel: str({ max: 256 }),
	tier: str({ max: 64 }),
	reason: str({ max: 512 }),
	fallback: bool(),
});
export type RouteDecision = Static<typeof RouteDecision>;

/** One upstream candidate for the Settings picker: a provider thing and its rows. */
export const UpstreamCandidate = obj({
	provider: ProviderId,
	name: str(),
	providerName: str(),
	kind: str(),
	supported: arr(str()),
	models: arr(obj({ model: ModelId, name: str() })),
});
export type UpstreamCandidate = Static<typeof UpstreamCandidate>;

/**
 * A steward. Making one is a person's (Editor of the place); its maker is
 * Admin. Configure (Admin) chooses the upstream and edits the whitelist; the
 * interface's Read/Use/Manage ticks are the model provider interface's own.
 * Input may name the upstream and an initial whitelist; both can be changed
 * later in Settings. Empty whitelist exposes nothing.
 */
export const StewardModels = stewardPlugin.thing("models", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { config: StewardConfig, status: StewardStatus, lastDecision: RouteDecision },
	methods: {
		/** Chooses (or clears, with an empty id) the upstream provider; answers the config as committed. */
		setUpstream: method(obj({ upstream: str({ max: 200 }) }), StewardConfig),
		/** Replaces the whitelist whole (the dual-list editor saves each transfer); answers the config. */
		setWhitelist: method(obj({ whitelist: arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS }) }), StewardConfig),
		/** Upstream candidates this person may wrap, with their models, for Settings. */
		setRouter: method(
			obj({
				routerEnabled: bool(),
				order: arr(ModelId, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
				routerModel: str({ max: 256 }),
				fallbackModel: str({ max: 256 }),
			}),
			StewardConfig,
		),
		candidates: method(
			obj({}),
			obj({ rows: arr(ProviderRows), kinds: arr(obj({ provider: ProviderId, kind: str() })) }),
		),
	},
	ticks: {
		configure: {
			label: messages.message("tickConfigure"),
			gives: ["config", "status", "lastDecision", "setUpstream", "setWhitelist", "setRouter", "candidates"],
		},
	},
	input: obj({
		upstream: opt(str({ max: 200 })),
		whitelist: opt(arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS })),
	}),
});

export type StewardId = IdOf<typeof StewardModels>;
export const StewardId = str<StewardId>();

/**
 * Worker-to-server request authorization: the worker facet asks for one
 * request's upstream auth for a whitelisted (or router) model of a meta
 * provider. Admission is an agent that may Use a steward; the server
 * re-checks whitelist/router policy and delegates upstream authorize as the
 * server principal, so a hidden upstream stays hidden. Auth goes only to the
 * session worker in memory, never into state or logs.
 */
export const StewardAuth = stewardPlugin.remote("auth", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		plan: method(
			obj({ meta: str({ max: 200 }) }),
			obj({ config: StewardConfig, models: arr(ModelInfo), definitions: map(unknown()) }),
		),
		authorize: method(
			obj({ meta: str({ max: 200 }), model: ModelId, purpose: oneOf("request", "router") }),
			RequestAuth,
		),
		recordDecision: method(obj({ meta: str({ max: 200 }), decision: RouteDecision }), obj({ recorded: bool() })),
	},
});
