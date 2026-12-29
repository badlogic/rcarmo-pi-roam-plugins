// Steward worker facet: a thin proxy shell. It forwards each request
// (model, context, options) to the server facet through StewardProxy and
// replays the stream events that come back. Upstream credentials, the
// router model and masked models never reach this facet: the upstream call,
// Auto routing and the classifier all run server-side.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	defineFacet,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createProvider,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { StewardModels, StewardProxy } from "./contract.ts";
import { STEWARD_THING_ENV } from "./model.ts";
import { stewardPlugin } from "./plugin.ts";

let worker: WorkerRuntime | undefined;

async function server<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	if (!worker) throw new Error("Steward: worker not ready");
	return worker.host.root(fn, BACKGROUND_CONTEXT);
}

function streamMeta(model: Model<never>, context: TranscriptContext, options?: SimpleStreamOptions) {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const env = { ...(options?.env ?? {}) };
		const meta = env[STEWARD_THING_ENV] ?? "";
		let requestId = "";
		const cancel = () => {
			if (!requestId) return;
			void server(async (ctx) => (await ctx.get(StewardProxy, { meta })).cancel({ requestId }, ctx)).catch(() => {});
		};
		try {
			if (!meta) throw new Error("Steward: missing routing marker; authorize through the steward first");
			if (options?.signal?.aborted) throw new Error("Steward: request aborted");
			// Only plain data crosses; the server allowlists again and supplies
			// the upstream auth itself.
			const { signal: _signal, env: _env, apiKey: _apiKey, headers: _headers, ...plainOptions } = options ?? {};
			const started = await server(async (ctx) =>
				(await ctx.get(StewardProxy, { meta })).start(
					{ model: model.id as never, context: { messages: context.messages }, options: plainOptions },
					ctx,
				),
			);
			requestId = started.requestId;
			options?.signal?.addEventListener("abort", cancel, { once: true });
			let cursor = 0;
			for (;;) {
				const page = await server(async (ctx) =>
					(await ctx.get(StewardProxy, { meta })).events({ requestId, cursor }, ctx),
				);
				cursor = page.nextCursor;
				for (const event of page.events) stream.push(event as never);
				if (page.done) break;
				if (options?.signal?.aborted) {
					cancel();
					throw new Error("Steward: request aborted");
				}
			}
			stream.end();
		} catch (error) {
			const aborted = options?.signal?.aborted ?? false;
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: aborted ? "aborted" : "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			};
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
			stream.end();
		} finally {
			options?.signal?.removeEventListener("abort", cancel);
		}
	})();
	return stream;
}

export default defineFacet((host, self) => {
	thingHarness(self, StewardModels);
	contribute(host, stewardPlugin.id("runtime"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		part.open(
			async () => {
				worker = runtime.value;
			},
			() => {
				worker = undefined;
			},
		);
	});
	self.contribute(ModelProviderCode, [
		{
			kind: "rcarmo.steward.models" as never,
			load: async () =>
				createProvider({
					id: "rcarmo.steward",
					name: "Steward",
					auth: { apiKey: { name: "Steward", resolve: async () => ({ auth: {} }) } },
					models: [],
					api: { stream: streamMeta as never, streamSimple: streamMeta as never },
				}),
		},
	]);
});
