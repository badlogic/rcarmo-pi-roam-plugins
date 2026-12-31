import { allow, constant, deny, type FacetHost, type PiRoamPrincipal, until } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { type ConversationId, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { type Protocol, safeId } from "./protocol.ts";

/** Only the server's outbox reaches this method. Never substitute the session's main conversation. */
export function serveDelivery(host: FacetHost<PiRoamPrincipal>, protocol: Protocol) {
	host.serve(
		protocol.delivery,
		({ session }, _principal, _admitted, self) => {
			const runtime = self.registry(WorkerRuntime);
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			return {
				deliver: async ({ request, conversation, sequence, person, name, text }, ctx) => {
					const key = safeId(conversation);
					if (runtime.value.session !== session || key === undefined) return "gone" as const;
					await until(settings, (value) => value !== undefined, ctx);
					const open = await until(harness, (value) => value !== undefined, ctx);
					if (!open) throw new Error("Decision delivery is waiting for its session.");
					await open.ready(ctx);
					if (open.closing) throw new Error("Decision delivery is waiting for its session.");
					const id = key as ConversationId;
					const target = await open.durable.conversation(id, ctx);
					if (target === undefined) return "gone" as const;
					const requestId = `${protocol.type.name}:${request}:${sequence}`;
					return target.commit(async (tx) => {
						const previous = await tx.submissionByRequest(id, requestId);
						// A failed run can leave an admitted item without a placement. It is not a missing conversation.
						if (previous) return previous.entry !== undefined ? "placed" : "admitted";
						if (!(await tx.conversation(id))) return "gone";
						ctx.abortSignal?.throwIfAborted();
						const now = settings.value;
						if (open.closing || now?.known !== true || now.ended)
							throw new Error("Decision delivery is waiting for its session.");
						if (now.conversations.get(conversation as ConversationKey)?.archived === true) return "gone";
						const draft = inputDraft({ kind: "person", person, name }, text, []);
						await target.admit(tx, { ...draft, requestId, onAbort: "keep", whenBusy: "steer" });
						return "admitted";
					}, ctx);
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "server" ? allow({}) : deny("Only the server delivers decision replies.")),
		},
	);
}
