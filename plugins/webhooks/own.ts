// Internal server -> worker bridge for `rcarmo.webhooks`: in the target session's worker, runs the webhook's script
// in the code mode sandbox, then (unless testing) sets the conversation's model and folder and submits the prompt.
// Only the server may hold it.

import { bool, method, nul, obj, Session, SessionId, str, union, unknown } from "@earendil-works/pi-roam/v1";
import { ConversationKey, Location, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ScriptOutcome, WEBHOOK_PROMPT_MAX_CHARS, WEBHOOK_SCRIPT_MAX_CHARS } from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

/** Where and how a prompt is sent; `null` in a test: nothing is. */
export const BridgeSend = obj({
	conversation: ConversationKey,
	requestId: str({ min: 1, max: 200 }),
	model: union([ModelChoice, nul()]),
	location: union([Location, nul()]),
});

export const SessionWebhooksBridge = webhooksPlugin.remote("delivery-bridge", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: {
		run: method(
			obj({
				/** The script (`""`: none, `fallback` is the prompt). */
				script: str({ max: WEBHOOK_SCRIPT_MAX_CHARS }),
				/** The request as the script sees it (`ScriptRequest`). */
				request: unknown(),
				fallback: str({ max: WEBHOOK_PROMPT_MAX_CHARS }),
				send: union([BridgeSend, nul()]),
			}),
			obj({ outcome: ScriptOutcome, sent: bool() }),
		),
	},
});
