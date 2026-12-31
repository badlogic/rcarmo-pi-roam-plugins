import {
	contribute,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	SessionRequestReceipt,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, raiseAsAgents, withRequestInvocation } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { Matter } from "./matter.ts";
import { checkNativeInput, type Protocol } from "./protocol.ts";

export function contributeAskPerson(
	host: FacetHost<PiRoamPrincipal>,
	protocol: Protocol,
	extension: string,
	namespace: string,
) {
	contribute(host, extension, (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: extension,
				namespace: { name: namespace, description: "Ask a person for a decision in this conversation and Inbox." },
				tools: [
					defineTool({
						name: `${namespace}__ask_person`,
						description:
							"Ask a person to decide one matter with 1–6 questions. Choices need exact distinct options and `suggested` (use [] if none). The receipt is status only, not a reply. Explicit replies arrive later as person input here. Leave the turn if blocked; never poll or ask twice. Use pi__things__workspace__withdraw with the request ID if it is no longer needed.",
						parameters: Matter,
						structuredOutputSchema: SessionRequestReceipt,
						replay: "safe",
						execute: async (matter, api, context) => {
							const session = await chord(async ({ principal }) => {
								if (principal?.kind !== "worker")
									throw forbidden("Only an agent in a session can ask for a decision.");
								return principal.session;
							}, context);
							const input = checkNativeInput({
								...matter,
								origin: {
									session,
									conversation: String(api.conversationId),
									invocation: String(api.taskId),
									toolCall: api.callId,
								},
							});
							const raised = await raiseAsAgents(
								protocol.type,
								{ input, why: "" },
								withRequestInvocation(api, context),
							);
							if (raised.status === "open") {
								try {
									await chord(async (ctx) => {
										const bound = await ctx.get(protocol.bind, { session }, { readyTimeout: 1_000 });
										await bound.register(
											{ request: raised.request, input },
											withAbortSignal(AbortSignal.timeout(1_000), ctx),
										);
									}, context);
								} catch {
									// The native receipt is already committed. A fresh person view can recover registration.
									context.abortSignal?.throwIfAborted();
								}
							}
							return answered(raised);
						},
					}),
				],
			}),
		]);
	});
}
