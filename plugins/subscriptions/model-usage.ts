import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { subscriptionsPlugin } from "./plugin.ts";

export const MODEL_USAGE_POINTS = 48;
const params = { session: SessionId, conversation: ConversationKey };
const selection = obj({ provider: ProviderId, model: str({ min: 1, max: 512 }) });
const point = obj({ at: int({ min: 0 }), tokens: int({ min: 0 }) });
const stretch = obj({ points: arr(point, { max: MODEL_USAGE_POINTS }), partial: bool() });
export type ModelUsageStretch = Static<typeof stretch>;

const contract = {
	version: 1,
	params,
	admission: obj({}),
	state: { revision: whileFollowed(int({ min: 0 })) },
	methods: { stretch: method(selection, union([stretch, nul()])) },
};

// The page reads the small numeric result from the owner- and session-admitted server object.
export const SubscriptionsModelUsage = subscriptionsPlugin.remote(
	"model-usage",
	{ ...contract, hostAddress: () => Server() },
	{ linger: false },
);

// Only the server bridges to the conversation's worker. No transcript or usage tool is exposed here.
export const SubscriptionsModelUsageWorker = subscriptionsPlugin.remote(
	"model-usage-worker",
	{ ...contract, hostAddress: ({ session }) => Session({ session }) },
	{ linger: false },
);
