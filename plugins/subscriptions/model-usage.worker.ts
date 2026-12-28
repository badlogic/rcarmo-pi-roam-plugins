import {
	allow,
	type Context,
	constant,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	reportError,
} from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	type AssistantMessage,
	type Conversation,
	type Cursor,
	defineDoc,
	GenerationTask,
	hook,
	UsageDoc,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { MODEL_USAGE_POINTS, type ModelUsageStretch, SubscriptionsModelUsageWorker } from "./model-usage.ts";

const PAGE = 64;
const PAGES = 4;
const MAX_DATE = 8_640_000_000_000_000;
type Sample = { start: number; end: number; tokens: number };

const MAX_IDENTITIES = PAGE * PAGES;
type RequestIdentity = { provider: string; model: string };
const RequestIdentityDoc = defineDoc<{ requests: Record<string, RequestIdentity> }>({
	kind: "rcarmo.subscriptions.model-request-identities",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ requests: {} }),
});

const identityKey = (taskId: number, reply: AssistantMessage) =>
	JSON.stringify([taskId, reply.timestamp, reply.model, reply.provider]);

/** A provider adapter can report its family name instead of the selected provider Thing's ID. */
export const recordRequestIdentity = (current: () => OpenHarness | undefined) =>
	hook(GenerationTask, {
		async afterResponse(reply, api, ctx) {
			if (reply.stopReason === "error" || reply.stopReason === "aborted") return;
			const open = current();
			if (!open || open.closing) return;
			try {
				const task = await open.durable.getTask(api.taskId, ctx);
				const checkpoint = task?.state.checkpoint;
				if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) || !("model" in checkpoint))
					return;
				const model = checkpoint.model;
				if (
					!model ||
					typeof model !== "object" ||
					Array.isArray(model) ||
					!("provider" in model) ||
					!("modelId" in model)
				)
					return;
				if (typeof model.provider !== "string" || typeof model.modelId !== "string") return;
				const provider = model.provider;
				const modelId = model.modelId;
				// Provider name or model aliases alone cannot identify the account. Save the exact request reference.
				if (provider === reply.provider && modelId === reply.model) return;
				const key = identityKey(api.taskId, reply);
				await open.durable.commit(async (tx) => {
					const data = await tx.doc(RequestIdentityDoc, api.conversationId);
					data.requests[key] = { provider, model: modelId };
					const keys = Object.keys(data.requests);
					for (const old of keys.slice(0, Math.max(0, keys.length - MAX_IDENTITIES))) delete data.requests[old];
				}, ctx);
			} catch (error) {
				if (!ctx.abortSignal?.aborted) reportError("subscriptions: record model request identity", error, ctx);
			}
		},
	});

function pointSeries(samples: Sample[], partial: boolean): ModelUsageStretch {
	if (samples.length === 0) return { points: [], partial };
	let start = samples[0]!.start;
	for (const sample of samples) start = Math.min(start, sample.start);
	const points = [{ at: start, tokens: 0 }];
	let accumulated = 0;
	for (const sample of samples.sort((a, b) => a.end - b.end)) {
		accumulated = Math.min(Number.MAX_SAFE_INTEGER, accumulated + sample.tokens);
		if (points.at(-1)?.at === sample.end) points.at(-1)!.tokens = accumulated;
		else points.push({ at: sample.end, tokens: accumulated });
	}
	const display =
		points.length <= MODEL_USAGE_POINTS
			? points
			: Array.from(
					{ length: MODEL_USAGE_POINTS },
					(_, i) => points[Math.round((i * (points.length - 1)) / (MODEL_USAGE_POINTS - 1))]!,
				);
	return { points: display, partial };
}

/** Walk the actual request suffix, newest first. Returning to a model starts a new stretch. */
export async function collectModelStretch(
	conversation: Pick<Conversation, "entries" | "id">,
	selection: RequestIdentity,
	ctx: Context,
	identities?: Readonly<Record<string, RequestIdentity>>,
): Promise<ModelUsageStretch> {
	const samples: Sample[] = [];
	let cursor: Cursor | undefined;
	let inspected = 0;
	for (let page = 0; page < PAGES; page++) {
		ctx.abortSignal?.throwIfAborted();
		const read = await conversation.entries({ order: "descending" }, PAGE, cursor, ctx);
		ctx.abortSignal?.throwIfAborted();
		for (const record of read.items) {
			if (record.conversationId !== conversation.id) return pointSeries(samples, false);
			const messages = record.model ?? [];
			for (let i = messages.length - 1; i >= 0; i--) {
				if (++inspected > 1_024) return pointSeries(samples, true);
				const message = messages[i]!;
				if (message.role !== "assistant") continue;
				const identity =
					(record.byTaskId === undefined ? undefined : identities?.[identityKey(record.byTaskId, message)]) ??
					message;
				if (identity.provider !== selection.provider || identity.model !== selection.model)
					return pointSeries(samples, false);
				const usage = message.usage;
				const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
				const start = message.timestamp;
				const duration = message.durationMs ?? 0;
				if (
					Number.isSafeInteger(tokens) &&
					tokens > 0 &&
					Number.isSafeInteger(start) &&
					start >= 0 &&
					start <= MAX_DATE
				) {
					const end = Math.min(
						MAX_DATE,
						start + (Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : 0),
					);
					samples.push({ start, end, tokens });
				}
			}
		}
		cursor = read.next;
		if (cursor === undefined) return pointSeries(samples, false);
	}
	return pointSeries(samples, true);
}

export function serveModelUsageWorker(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SubscriptionsModelUsageWorker,
		({ conversation }, _principal, _admitted, self) => {
			const id = conversationId(conversation);
			const harness = self.registry(SessionHarness);
			const revision = self.writable(0);
			self.onLive(async (ctx) => {
				let sequence = 0;
				let observer: { detach(): void } | undefined;
				let attached: OpenHarness | undefined;
				const attach = (open: OpenHarness | undefined) => {
					if (open === attached) return;
					observer?.detach();
					attached = open;
					observer =
						open && !open.closing
							? open.durable.observeCommits({
									advance: ({ changes }) => {
										if (
											changes.some(
												(ch) =>
													(ch.type === "document" &&
														ch.record.kind === UsageDoc.definition.kind &&
														ch.conversationId === id) ||
													(ch.type === "entry" &&
														ch.value.conversationId === id &&
														ch.value.model?.some((part) => part.role === "assistant")),
											)
										) {
											revision.set(++sequence);
										}
									},
									end: () => {},
								})
							: undefined;
					revision.set(++sequence);
				};
				const watch = await harness.watch(ctx);
				try {
					watch.start(async () => attach(harness.value));
					attach(harness.value);
					await new Promise<void>((done) => {
						if (ctx.abortSignal?.aborted) done();
						else ctx.abortSignal?.addEventListener("abort", () => done(), { once: true });
					});
				} finally {
					observer?.detach();
					await watch.stop();
				}
			});
			return {
				revision: self.derive([revision], ([value]) => value),
				stretch: async (selection, ctx) => {
					const open = harness.value;
					if (!open || open.closing) return null;
					const source = await open.durable.conversation(id, ctx);
					if (!source) return null;
					const identities = await open.durable.snapshot(RequestIdentityDoc, id, ctx);
					return collectModelStretch(source, selection, ctx, identities?.requests);
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("Server only")) },
	);
}
