// Steward worker facet: delegates each request to the upstream
// provider's request code with the original model id, so assistant messages
// and usage carry the upstream provider type and model id. Auto routing
// happens here, inside stream(), among whitelisted models only; routing
// failure falls back to the least powerful model by default.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	defineFacet,
	type PiRoamPrincipal,
	type Provider,
} from "@earendil-works/pi-roam/v1";
import type { ModelId, RequestAuth } from "@earendil-works/pi-roam/v1/providers";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createProvider,
	loadProvider,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { SessionUsageFeed } from "../../shared/usage-contract.ts";
import { StewardAuth, StewardModels } from "./contract.ts";
import { AUTO_MODEL_ID, normalizeStewardConfig, STEWARD_THING_ENV, UPSTREAM_TYPE_ENV } from "./model.ts";
import { stewardPlugin } from "./plugin.ts";
import {
	assessComplexity,
	classifierPrompt,
	decideRoute,
	routeDecisionRecord,
	routeSessionKey,
	tierOrderingForConfig,
} from "./router.ts";

const ROUTER_TIMEOUT_MS = 8_000;
let worker: WorkerRuntime | undefined;
const sticky = new Map<string, { sessionKey: string; chosen: string }>();
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) map.delete(map.keys().next().value as K);
}
const routerCounters = new Map<
	string,
	{ input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number }
>();

const COMPATIBLE_LOADER: Record<string, string> = {
	"openai-completions": "groq",
	"openai-responses": "openai",
	"anthropic-messages": "anthropic",
	"google-generative-ai": "google",
	"mistral-conversations": "mistral",
};

async function upstreamProvider(providerType: string, api: string): Promise<Provider | undefined> {
	if (providerType && providerType !== "compatible") {
		const primary = await loadProvider(providerType);
		if (primary && (!primary.chatApis || primary.chatApis.includes(api as never))) return primary;
	}
	const fallback = COMPATIBLE_LOADER[api];
	return fallback ? loadProvider(fallback) : undefined;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block !== null && typeof block === "object" && "text" in block ? String(block.text ?? "") : ""))
		.join("");
}

async function server<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	if (!worker) throw new Error("Steward: worker not ready");
	return worker.host.root(fn, BACKGROUND_CONTEXT);
}

async function reportRouterUsage(
	meta: string,
	upstream: string,
	upstreamKind: string,
	upstreamName: string,
	model: string,
	message: AssistantMessage,
) {
	const key = `${meta}:${upstream}:${model}`;
	const prev = routerCounters.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	const usage = message.usage;
	const next = {
		input: prev.input + usage.input,
		output: prev.output + usage.output,
		cacheRead: prev.cacheRead + usage.cacheRead,
		cacheWrite: prev.cacheWrite + usage.cacheWrite,
		total: prev.total + usage.totalTokens,
		cost: prev.cost + usage.cost.total,
	};
	boundedSet(routerCounters, key, next, 256);
	await server(async (ctx) => {
		const feed = await ctx.get(SessionUsageFeed, {}, { readyTimeout: 1_500 });
		await feed.report(
			{
				counters: [
					{
						id: `steward-router:${key}`,
						providerRef: upstream,
						providerKind: upstreamKind,
						providerName: upstreamName,
						model,
						latestAt: Date.now(),
						usage: {
							cache_complete: true,
							input: next.input,
							output: next.output,
							cache_read: next.cacheRead,
							cache_write: next.cacheWrite,
							total: next.total,
							cost: next.cost,
						},
					},
				],
			},
			ctx,
		);
	}).catch(() => {});
}

function redactSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("[redacted]");
	return out;
}
function secretsOf(auth: RequestAuth): string[] {
	return [auth.auth.apiKey, ...Object.values(auth.auth.headers ?? {}), ...Object.values(auth.env ?? {})].filter(
		(value): value is string => typeof value === "string" && value.length >= 4,
	);
}

function streamMeta(model: Model<never>, context: TranscriptContext, options?: SimpleStreamOptions) {
	const stream = createAssistantMessageEventStream();
	const knownSecrets: string[] = [];
	void (async () => {
		const env = { ...(options?.env ?? {}) };
		const meta = env[STEWARD_THING_ENV] ?? "";
		const envProviderType = env[UPSTREAM_TYPE_ENV] ?? "";
		delete env[STEWARD_THING_ENV];
		delete env[UPSTREAM_TYPE_ENV];
		try {
			if (!meta) throw new Error("Steward: missing routing markers; authorize through the steward first");
			const plan = await server(async (ctx) => (await ctx.get(StewardAuth, { meta })).plan({}, ctx));
			const config = normalizeStewardConfig(plan.config);
			const providerType = config.providerType || envProviderType;
			let chosen: ModelId;
			if (model.id === AUTO_MODEL_ID) {
				if (!config.routerEnabled) throw new Error("Steward: Auto routing is not enabled here");
				const tiers = tierOrderingForConfig(config, plan.models, { requireOffered: true });
				if (tiers.length === 0) throw new Error("Steward: no whitelisted models are available for Auto");
				const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
				const attachmentCount = Array.isArray(lastUser?.content)
					? lastUser.content.filter(
							(block) =>
								block !== null && typeof block === "object" && "type" in block && block.type === "image",
						).length
					: 0;
				const features = {
					text: lastUser ? textOf(lastUser.content) : "",
					messageCount: context.messages.length,
					toolCount: (context as { tools?: unknown[] }).tools?.length ?? 0,
					attachmentCount,
					estimatedTokens: Math.ceil(context.messages.reduce((sum, m) => sum + textOf(m.content).length, 0) / 4),
				};
				const assessment = assessComplexity(features);
				let classifierReply: string | null | undefined;
				let classifierFailed = false;
				const sessionKeyEarly = routeSessionKey({
					meta,
					session: worker?.session ?? "",
					tiers,
					revision: config.revision,
				});
				const stickyPrevious = sticky.get(sessionKeyEarly);
				const uncertain = assessment.score >= 0.3 && !(stickyPrevious && assessment.tier !== "most");
				if (config.routerModel && uncertain && tiers.length > 1) {
					try {
						const routerDef = plan.definitions[config.routerModel] as Model<never> | undefined;
						if (!routerDef) throw new Error("router model unavailable");
						const { auth, definition: freshRouterDef } = await server(async (ctx) =>
							(await ctx.get(StewardAuth, { meta })).authorize(
								{
									model: config.routerModel as ModelId,
									purpose: "router",
									expectedRevision: config.revision,
									expectedUpstream: config.upstream,
								},
								ctx,
							),
						);
						knownSecrets.push(...secretsOf(auth as RequestAuth));
						const routerModelDef = (freshRouterDef as Model<never> | undefined) ?? routerDef;
						const provider = await upstreamProvider(providerType, routerModelDef.api);
						if (!provider) throw new Error("router provider unavailable");
						const prompt = classifierPrompt({ tiers, features, heuristic: assessment });
						const signal = options?.signal
							? AbortSignal.any([AbortSignal.timeout(ROUTER_TIMEOUT_MS), options.signal])
							: AbortSignal.timeout(ROUTER_TIMEOUT_MS);
						const reply = await provider
							.streamSimple(
								{
									...routerModelDef,
									provider: providerType,
									baseUrl: auth.auth.baseUrl ?? routerModelDef.baseUrl,
								},
								normalizeContext({
									systemPrompt: prompt.system,
									messages: [{ role: "user", content: prompt.user, timestamp: Date.now() }],
								}),
								{
									apiKey: auth.auth.apiKey,
									headers: auth.auth.headers,
									env: { ...env, ...(auth.env ?? {}) },
									temperature: 0,
									maxTokens: 8,
									signal,
								},
							)
							.result();
						void reportRouterUsage(
							meta,
							config.upstream,
							config.upstreamKind,
							config.upstreamName,
							config.routerModel,
							reply,
						);
						if (reply.stopReason === "error" || reply.stopReason === "aborted")
							throw new Error(reply.errorMessage ?? "router failed");
						classifierReply = textOf(reply.content);
					} catch {
						classifierFailed = true;
						classifierReply = null;
					}
				}
				if (options?.signal?.aborted) throw new Error("Steward: request aborted");
				const sessionKey = sessionKeyEarly;
				const choice = decideRoute({
					tiers,
					features,
					classifierReply,
					classifierFailed,
					fallbackModel: config.fallbackModel,
					sticky: true,
					previous: sticky.get(sessionKey),
					sessionKey,
				});
				if (!choice.chosen) throw new Error("Steward: Auto could not choose a whitelisted model");
				chosen = choice.chosen;
				if (!choice.fallback) boundedSet(sticky, sessionKey, { sessionKey, chosen }, 512);
				const decision = routeDecisionRecord(choice, {
					at: Date.now(),
					routerModel: classifierReply !== undefined || classifierFailed ? config.routerModel : "",
				});
				void server(async (ctx) => (await ctx.get(StewardAuth, { meta })).recordDecision({ decision }, ctx)).catch(
					() => {},
				);
			} else {
				chosen = model.id as ModelId;
			}
			if (options?.signal?.aborted) throw new Error("Steward: request aborted");
			const planned = plan.definitions[chosen] as Model<never> | undefined;
			if (!planned) throw new Error(`Steward: model ${chosen} is not whitelisted or not offered upstream`);
			const { auth, definition: freshDef } = await server(async (ctx) =>
				(await ctx.get(StewardAuth, { meta })).authorize(
					{
						model: chosen,
						purpose: "request",
						expectedRevision: config.revision,
						expectedUpstream: config.upstream,
					},
					ctx,
				),
			);
			knownSecrets.push(...secretsOf(auth as RequestAuth));
			const definition = (freshDef as Model<never> | undefined) ?? planned;
			const provider = await upstreamProvider(providerType, definition.api);
			if (!provider) throw new Error(`Steward: no request code for upstream API ${definition.api}`);
			const sent: Model<never> = {
				...definition,
				id: chosen,
				provider: providerType,
				baseUrl: auth.auth.baseUrl ?? definition.baseUrl,
			};
			const inner = provider.streamSimple(sent, context, {
				...options,
				apiKey: auth.auth.apiKey,
				headers: auth.auth.headers,
				env: { ...env, ...(auth.env ?? {}) },
			});
			for await (const event of inner) {
				if (event.type === "error" && event.error.errorMessage) {
					stream.push({
						...event,
						error: { ...event.error, errorMessage: redactSecrets(event.error.errorMessage, knownSecrets) },
					});
				} else stream.push(event);
			}
			stream.end();
		} catch (error) {
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: envProviderType || model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: options?.signal?.aborted ? "aborted" : "error",
				errorMessage: redactSecrets(error instanceof Error ? error.message : String(error), knownSecrets),
				timestamp: Date.now(),
			};
			stream.push({ type: "error", reason: output.stopReason === "aborted" ? "aborted" : "error", error: output });
			stream.end();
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
