// Steward server facet: configuration on the thing, upstream catalog
// mirroring, provider-level whitelist enforcement, request authorization
// delegated to the upstream as the server principal (so a hidden upstream
// stays hidden), and the masking hook for Subscriptions.
import {
	type Admission,
	type AdmitSelf,
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	epochNow,
	forbidden,
	idOf,
	invalid,
	type JsonValue,
	NO_KIND,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	PluginError,
	plugin,
	RolePlaces,
	Server,
	ThingsList,
	type Watchable,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelId,
	ModelProvider,
	type ModelProviderInfo,
	PromptCache,
	type ProviderId,
	type ProviderRows,
	type ProviderTypeId,
	type RequestAuth,
} from "@earendil-works/pi-roam/v1/providers";
import {
	type AssistantMessage,
	callerOfPrincipal,
	givesTo,
	loadProvider,
	type Model,
	normalizeContext,
	type Provider,
	ServerRuntime,
	type SimpleStreamOptions,
	Things,
	type TranscriptContext,
	thingAs,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { type MaskingEntry, StewardMasking } from "../../shared/steward-contract.ts";
import { SessionUsageFeed } from "../../shared/usage-contract.ts";
import {
	type RouteDecision,
	RouteDecision as RouteDecisionSchema,
	StewardConfig as StewardConfigSchema,
	type StewardConfig as StewardConfigWire,
	StewardModels,
	StewardProxy,
} from "./contract.ts";
import { messages } from "./messages.ts";
import {
	AUTO_MODEL_ID,
	EMPTY_CONFIG,
	exposedModels,
	isExposed,
	maskingOf,
	normalizeStewardConfig,
	providerTypeOfKind,
	STEWARD_KIND,
	STEWARD_THING_ENV,
	type StewardConfig,
	supportedUpstreamKind,
} from "./model.ts";
import { stewardPlugin } from "./plugin.ts";
import {
	jsonBytes,
	MAX_ACTIVE_PER_SESSION,
	MAX_ACTIVE_REQUESTS,
	MAX_CONTEXT_BYTES,
	ProxyStore,
	redactSecrets,
	sanitizeEvent,
	sanitizeOptions,
	secretsOfAuth,
	stripSecretKeys,
} from "./proxy.ts";
import {
	assessComplexity,
	classifierPrompt,
	decideRoute,
	routeDecisionRecord,
	routeSessionKey,
	tierOrderingForConfig,
} from "./router.ts";

const ConfigValue = stewardPlugin.thingValue(StewardModels, "config", {
	version: 1,
	schema: StewardConfigSchema,
	empty: EMPTY_CONFIG as StewardConfigWire,
});
const DecisionValue = stewardPlugin.thingValue(StewardModels, "last-decision", {
	version: 1,
	schema: RouteDecisionSchema,
	empty: { at: 0 as never, chosen: "", routerModel: "", tier: "", reason: "", fallback: false },
});
const PromptCacheValue = stewardPlugin.thingValue(StewardModels, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

const refused = (message: ReturnType<typeof messages.message>) =>
	new PluginError(stewardPlugin.id("refused"), "Steward request refused", { message });

type Snapshot = {
	readonly info: ModelProviderInfo | undefined;
	readonly models: readonly import("@earendil-works/pi-roam/v1/providers").ModelInfo[];
	readonly missing: boolean;
	readonly upstream: string;
	readonly fetchedAt: number;
};
const NO_SNAPSHOT: Snapshot = { info: undefined, models: [], missing: false, upstream: "", fetchedAt: 0 };

type MetaEntry = {
	readonly thing: string;
	workspace: WorkspaceId | undefined;
	config: () => StewardConfig;
	snapshot: () => Snapshot;
	refresh: (ctx: Context) => Promise<void>;
	recordDecision: (decision: RouteDecision, ctx: Context) => Promise<void>;
};
const registry = new Map<string, MetaEntry>();
let serverHost: { root: <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, ctx: Context) => Promise<T> } | undefined;
let definitions: ReadonlyMap<
	string,
	{ value: { definition: (p: ProviderId, m: ModelId, ctx: Ctx<PiRoamPrincipal>) => Promise<JsonValue | undefined> } }
> = new Map();
let holdProvider: ReturnType<typeof thingAs<typeof ModelProvider>> | undefined;

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

function statusOf(config: StewardConfig, snap: Snapshot) {
	if (!config.upstream) return { state: "unconfigured" as const, exposed: 0, masked: 0, unavailable: 0 };
	if (!supportedUpstreamKind(config.upstreamKind))
		return { state: "unsupported" as const, exposed: 0, masked: 0, unavailable: config.whitelist.length };
	if (snap.missing)
		return { state: "upstreamMissing" as const, exposed: 0, masked: 0, unavailable: config.whitelist.length };
	const masking = maskingOf(config, snap.upstream === config.upstream ? snap.models : undefined);
	return {
		state: config.whitelist.length === 0 ? ("empty" as const) : ("ready" as const),
		exposed: masking.exposed.length,
		masked: masking.masked.length,
		unavailable: masking.unavailable.length,
	};
}

async function fetchSnapshot(config: StewardConfig, ctx: Ctx<PiRoamPrincipal>): Promise<Snapshot> {
	if (!config.upstream || !holdProvider) return NO_SNAPSHOT;
	try {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const ref = await holdProvider({ workspace: pi, thing: config.upstream as ProviderId }, ctx);
		try {
			const [info, models] = await Promise.all([valueOnce(ref.info, ctx), valueOnce(ref.models, ctx)]);
			return { info, models: models.rows, missing: false, upstream: config.upstream, fetchedAt: Date.now() };
		} finally {
			ref.release();
		}
	} catch {
		return { info: undefined, models: [], missing: true, upstream: config.upstream, fetchedAt: Date.now() };
	}
}

async function upstreamDefinition(
	config: StewardConfig,
	model: ModelId,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<JsonValue | undefined> {
	const source = definitions.get(config.upstreamKind)?.value;
	if (!source || !config.upstream) return undefined;
	return source.definition(config.upstream as ProviderId, model, ctx).catch(() => undefined);
}

async function delegateAuthorize(
	config: StewardConfig,
	model: ModelId,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<RequestAuth> {
	if (!holdProvider) throw refused(messages.message("refusedMissing"));
	const things = await ctx.get(Things, {});
	const pi = await things.pi({}, ctx);
	const ref = await holdProvider({ workspace: pi, thing: config.upstream as ProviderId }, ctx);
	try {
		if (!ref.authorize) throw refused(messages.message("refusedMissing"));
		try {
			return await ref.authorize({}, ctx);
		} catch (error) {
			if (!(error instanceof PluginError) || error.code !== "pi.providers.needs-model") throw error;
			// Bound authorize: revision from the worker-definitions remote, as Dream does.
			const {
				method,
				obj,
				union,
				lit,
				unknown,
				str,
				WorkspaceId: WsId,
			} = await import("@earendil-works/pi-roam/v1");
			const { ModelId: MId, ProviderId: PId } = await import("@earendil-works/pi-roam/v1/providers");
			const WorkerDefinitions = plugin("pi.providers").remote("worker-definitions", {
				version: 1,
				params: { workspace: WsId },
				hostAddress: () => Server(),
				admission: obj({}),
				state: {},
				methods: {
					definition: method(
						obj({ provider: PId, model: MId }),
						union([
							obj({ kind: lit("bound"), definition: unknown(), revision: str() }),
							obj({ kind: lit("plain"), definition: unknown() }),
						]),
					),
				},
				ticks: { worker: { gives: ["definition"] } },
			});
			const wd = await ctx.get(WorkerDefinitions, { workspace: pi });
			try {
				const bound = await wd.definition!({ provider: config.upstream as ProviderId, model }, ctx);
				if (bound.kind !== "bound") throw refused(messages.message("refusedMissing"));
				const auth = await ref.authorize({ model, revision: bound.revision }, ctx);
				const boundHeaders =
					bound.definition !== null && typeof bound.definition === "object"
						? (bound.definition as { headers?: Record<string, string> }).headers
						: undefined;
				return boundHeaders
					? { ...auth, auth: { ...auth.auth, headers: { ...boundHeaders, ...(auth.auth.headers ?? {}) } } }
					: auth;
			} finally {
				wd.release();
			}
		}
	} finally {
		ref.release();
	}
}

function checkUsable(config: StewardConfig, model: ModelId, purpose: "request" | "router"): void {
	if (!config.upstream) throw refused(messages.message("refusedUnconfigured"));
	if (config.upstreamKind === STEWARD_KIND) throw refused(messages.message("refusedLoop"));
	if (!supportedUpstreamKind(config.upstreamKind)) throw refused(messages.message("refusedUnsupported"));
	if (purpose === "router") {
		if (config.whitelist.length === 0) throw refused(messages.message("refusedEmpty"));
		if (!config.routerEnabled || !config.routerModel || model !== config.routerModel)
			throw refused(messages.message("refusedNotWhitelisted", model));
		return;
	}
	if (config.whitelist.length === 0) throw refused(messages.message("refusedEmpty"));
	if (!isExposed(config, model)) throw refused(messages.message("refusedNotWhitelisted", model));
}

const NOT_USING: Admission<never> = deny("steward: not an agent that may use a steward");
function admitUsing(
	params: { meta: string },
	principal: PiRoamPrincipal,
	self: AdmitSelf,
): Watchable<Admission<Record<string, never>>> {
	const caller = callerOfPrincipal(principal);
	if (caller.kind !== "agent") return constant(NOT_USING);
	return self.derive([givesTo(self, caller.session, caller)], ([answers]) => {
		const answer = Object.hasOwn(answers, params.meta) ? answers[params.meta] : undefined;
		return answer?.kind === StewardModels.name && answer.ticks.includes("use") ? allow({}) : NOT_USING;
	});
}

async function listWorkspaces(ctx: Ctx<PiRoamPrincipal>): Promise<WorkspaceId[]> {
	const ids = new Set<WorkspaceId>();
	try {
		const root = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const info = await valueOnce(root.info, ctx);
		if (info.workspace) ids.add(info.workspace);
	} catch {}
	try {
		const places = await ctx.get(RolePlaces, {
			under: PI_WORKSPACE,
			kind: "",
			containers: true,
			makes: "",
			activity: false,
		});
		for (const row of (await valueOnce(places.list, ctx)).rows) if (row.workspace) ids.add(row.workspace);
	} catch {}
	return [...ids];
}

async function candidates(
	ctx: Ctx<PiRoamPrincipal>,
): Promise<{ rows: ProviderRows[]; kinds: { provider: ProviderId; kind: string }[] }> {
	if (ctx.principal?.kind !== "person") throw forbidden("steward: sign-in required");
	const rows: ProviderRows[] = [];
	const kinds: { provider: ProviderId; kind: string }[] = [];
	const seen = new Set<string>();
	for (const workspace of await listWorkspaces(ctx)) {
		const things = await ctx.get(ThingsList, { workspace, kind: NO_KIND, from: "here" }).catch(() => null);
		if (!things) continue;
		const listed = await valueOnce(things.list, ctx).catch(() => null);
		if (!listed) continue;
		for (const row of listed.rows) {
			if (!row.letIn || row.hidden) continue;
			if (!supportedUpstreamKind(row.kind)) continue;
			const provider = idOf(ModelProvider, row);
			if (!provider || seen.has(provider)) continue;
			seen.add(provider);
			kinds.push({ provider, kind: row.kind });
			if (!holdProvider) continue;
			const ref = await holdProvider({ workspace, thing: provider }, ctx).catch(() => null);
			if (!ref) continue;
			try {
				const [info, models] = await Promise.all([
					valueOnce(ref.info, ctx).catch(() => null),
					valueOnce(ref.models, ctx).catch(() => null),
				]);
				if (!models) continue;
				rows.push({
					provider,
					name: row.name.trim() || info?.providerName || provider,
					providerName: info?.providerName ?? row.name,
					models: [...models.rows],
				});
			} finally {
				ref.release();
			}
		}
	}
	return { rows, kinds };
}

// --- Server-side request proxy -------------------------------------------------
// The upstream call runs here, in the server facet, with auth fetched as the
// server principal. The worker only ever receives stream events (snapshotted,
// secret-redacted). Auto routing and the classifier call also run here, so
// the router model id and masked models never reach the session.
const proxyStore = new ProxyStore();
const sticky = new Map<string, { sessionKey: string; chosen: string }>();
const routerCounters = new Map<
	string,
	{ input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number }
>();
const ROUTER_TIMEOUT_MS = 8_000;

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) map.delete(map.keys().next().value as K);
}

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

type ContextShape = { messages: { role: string; content?: unknown }[]; tools?: unknown[] };

async function reportRouterUsage(
	meta: string,
	config: StewardConfig,
	model: string,
	message: AssistantMessage,
	ctx: Context,
) {
	const key = `${meta}:${config.upstream}:${model}`;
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
	if (!serverHost) return;
	// Reported from the server (session "server"), so the router model id
	// never appears in the calling session's usage view.
	await serverHost
		.root(async (root) => {
			const feed = await root.get(SessionUsageFeed, {}, { readyTimeout: 1_500 });
			await feed.report(
				{
					counters: [
						{
							id: `steward-router:${key}`,
							providerRef: config.upstream,
							providerKind: config.upstreamKind,
							providerName: config.upstreamName,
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
				root,
			);
		}, ctx)
		.catch(() => {});
}

/** One upstream call, server-side: auth + definition fetched together, never returned. */
async function callUpstream(
	config: StewardConfig,
	model: ModelId,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	ctx: Context,
): Promise<{ stream: AsyncIterable<unknown>; secrets: string[] }> {
	if (!serverHost) throw refused(messages.message("refusedMissing"));
	return serverHost.root(async (root) => {
		const auth = await delegateAuthorize(config, model, root);
		const definition = (await upstreamDefinition(config, model, root)) as Model<never> | undefined;
		if (!definition) throw refused(messages.message("refusedMissing"));
		const provider = await upstreamProvider(config.providerType, definition.api);
		if (!provider) throw refused(messages.message("refusedUnsupported"));
		const sent: Model<never> = {
			...definition,
			id: model,
			provider: config.providerType,
			baseUrl: auth.auth.baseUrl ?? definition.baseUrl,
		};
		const stream = provider.streamSimple(sent, context, {
			...options,
			apiKey: auth.auth.apiKey,
			headers: auth.auth.headers,
			env: { ...(auth.env ?? {}) },
		});
		return { stream: stream as AsyncIterable<unknown>, secrets: secretsOfAuth(auth) };
	}, ctx);
}

async function chooseModel(
	entry: MetaEntry,
	meta: string,
	session: string,
	config: StewardConfig,
	model: ModelId,
	context: ContextShape,
	signal: AbortSignal,
	ctx: Context,
): Promise<ModelId> {
	if (model !== AUTO_MODEL_ID) {
		checkUsable(config, model, "request");
		return model;
	}
	if (!config.routerEnabled || config.whitelist.length === 0)
		throw refused(messages.message("refusedNotWhitelisted", model));
	await entry.refresh(ctx).catch(() => {});
	const snap = entry.snapshot();
	const models = exposedModels(config, snap.upstream === config.upstream ? snap.models : []);
	const tiers = tierOrderingForConfig(config, models, { requireOffered: true });
	if (tiers.length === 0) throw refused(messages.message("refusedEmpty"));
	const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
	const attachmentCount = Array.isArray(lastUser?.content)
		? lastUser.content.filter(
				(block) => block !== null && typeof block === "object" && "type" in block && block.type === "image",
			).length
		: 0;
	const features = {
		text: lastUser ? textOf(lastUser.content) : "",
		messageCount: context.messages.length,
		toolCount: context.tools?.length ?? 0,
		attachmentCount,
		estimatedTokens: Math.ceil(context.messages.reduce((sum, m) => sum + textOf(m.content).length, 0) / 4),
	};
	const assessment = assessComplexity(features);
	const sessionKey = routeSessionKey({ meta, session, tiers, revision: config.revision });
	const stickyPrevious = sticky.get(sessionKey);
	const uncertain = assessment.score >= 0.3 && !(stickyPrevious && assessment.tier !== "most");
	let classifierReply: string | null | undefined;
	let classifierFailed = false;
	if (config.routerModel && uncertain && tiers.length > 1) {
		try {
			checkUsable(config, config.routerModel as ModelId, "router");
			const prompt = classifierPrompt({ tiers, features, heuristic: assessment });
			const routerSignal = AbortSignal.any([AbortSignal.timeout(ROUTER_TIMEOUT_MS), signal]);
			const { stream } = await callUpstream(
				config,
				config.routerModel as ModelId,
				normalizeContext({
					systemPrompt: prompt.system,
					messages: [{ role: "user", content: prompt.user, timestamp: Date.now() }],
				}),
				{ temperature: 0, maxTokens: 8, signal: routerSignal },
				ctx,
			);
			let reply: AssistantMessage | undefined;
			for await (const event of stream) {
				const e = event as { type?: string; message?: AssistantMessage; error?: AssistantMessage };
				if (e.type === "done") reply = e.message;
				if (e.type === "error") reply = e.error;
			}
			if (!reply) throw new Error("router failed");
			void reportRouterUsage(meta, config, config.routerModel, reply, ctx);
			if (reply.stopReason === "error" || reply.stopReason === "aborted")
				throw new Error(reply.errorMessage ?? "router failed");
			classifierReply = textOf(reply.content);
		} catch {
			classifierFailed = true;
			classifierReply = null;
		}
	}
	if (signal.aborted) throw refused(messages.message("refusedMissing"));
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
	if (!choice.chosen) throw refused(messages.message("refusedEmpty"));
	if (!choice.fallback) boundedSet(sticky, sessionKey, { sessionKey, chosen: choice.chosen }, 512);
	const decision = routeDecisionRecord(choice, {
		at: Date.now(),
		routerModel: classifierReply !== undefined || classifierFailed ? config.routerModel : "",
	});
	await entry.recordDecision(decision, ctx).catch(() => {});
	return choice.chosen;
}

function errorEvent(model: string, providerType: string, message: string, aborted: boolean): unknown {
	return {
		type: "error",
		reason: aborted ? "aborted" : "error",
		error: {
			role: "assistant",
			content: [],
			api: "steward",
			provider: providerType || "steward",
			model,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: aborted ? "aborted" : "error",
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}

async function runProxied(
	entry: MetaEntry,
	meta: string,
	session: string,
	model: ModelId,
	context: ContextShape,
	options: Record<string, unknown>,
	request: ReturnType<ProxyStore["create"]>,
	ctx: Context,
): Promise<void> {
	const secrets: string[] = [];
	let providerType = "";
	try {
		// Config is read at dispatch time, so whitelist changes apply to
		// already-running sessions and subagents immediately.
		const config = entry.config();
		providerType = config.providerType;
		const chosen = await chooseModel(entry, meta, session, config, model, context, request.controller.signal, ctx);
		// Re-check against the freshest config before dispatch (TOCTOU).
		const fresh = entry.config();
		if (fresh.revision !== config.revision || fresh.upstream !== config.upstream)
			throw refused(messages.message("refusedChanged"));
		checkUsable(fresh, chosen, "request");
		const { stream, secrets: authSecrets } = await callUpstream(
			fresh,
			chosen,
			context as never,
			{ ...options, signal: request.controller.signal } as SimpleStreamOptions,
			ctx,
		);
		secrets.push(...authSecrets);
		let terminal = false;
		for await (const event of stream) {
			while (proxyStore.shouldPause(request) && !request.controller.signal.aborted)
				await proxyStore.waitForDrain(request);
			const type = (event as { type?: string }).type;
			if (type === "done" || type === "error") terminal = true;
			proxyStore.push(request, sanitizeEvent(event, secrets));
		}
		if (!terminal) {
			const aborted = request.controller.signal.aborted;
			proxyStore.push(
				request,
				errorEvent(
					chosen,
					providerType,
					aborted ? "Steward: request aborted" : "Steward: upstream stream ended",
					aborted,
				),
			);
		}
	} catch (error) {
		const aborted = request.controller.signal.aborted;
		const message =
			error instanceof PluginError
				? error.message
				: redactSecrets(error instanceof Error ? error.message : String(error), secrets);
		proxyStore.push(request, errorEvent(model, providerType, message, aborted));
	} finally {
		proxyStore.finish(request);
	}
}

function maskingEntries(): MaskingEntry[] {
	return [...registry.values()].map((entry) => {
		const config = entry.config();
		const snap = entry.snapshot();
		const masking = maskingOf(
			config,
			snap.missing || !config.upstream || snap.upstream !== config.upstream ? undefined : snap.models,
		);
		return {
			meta: entry.thing,
			workspace: entry.workspace ?? ("" as WorkspaceId),
			upstream: config.upstream,
			upstreamName: config.upstreamName,
			providerType: config.providerType,
			exposed: masking.exposed,
			masked: masking.masked,
			unavailable: masking.unavailable,
			revision: config.revision,
			updatedAt: config.updatedAt as never,
			state: statusOf(config, snap).state,
		};
	});
}

export default defineFacet((host, self) => {
	contribute(host, stewardPlugin.id("deps"), (depSelf) => {
		const runtime = depSelf.registry(ServerRuntime);
		const defs = depSelf.registry(ModelDefinitions);
		holdProvider = thingAs(depSelf, ModelProvider);
		depSelf.on(defs, ({ value }) => {
			definitions = value as never;
		});
		depSelf.open(
			async () => {
				serverHost = runtime.value.host as never;
				definitions = defs.value as never;
				setInterval(() => proxyStore.sweep(), 30_000).unref?.();
				return null;
			},
			async () => {},
		);
	});

	host.serve(
		StewardProxy,
		({ meta }, principal, _admitted, _svcSelf) => {
			const caller = callerOfPrincipal(principal);
			const session = caller.kind === "agent" ? String(caller.session) : "";
			return {
				start: async ({ model, context, options }, _ctx) => {
					const entry = registry.get(meta);
					if (!entry || !session) throw refused(messages.message("refusedMissing"));
					const shape = context as ContextShape | null;
					if (!shape || typeof shape !== "object" || !Array.isArray(shape.messages))
						throw refused(messages.message("refusedMissing"));
					const bytes = jsonBytes(context);
					if (bytes < 0 || bytes > MAX_CONTEXT_BYTES) throw refused(messages.message("refusedTooLarge"));
					// Fail fast on a model this steward does not expose (masked and
					// nonexistent are indistinguishable), before any upstream work.
					const config = entry.config();
					if (model === AUTO_MODEL_ID) {
						if (!config.routerEnabled || config.whitelist.length === 0)
							throw refused(messages.message("refusedNotWhitelisted", model));
					} else checkUsable(config, model, "request");
					proxyStore.sweep();
					if (
						proxyStore.activeTotal() >= MAX_ACTIVE_REQUESTS ||
						proxyStore.activeFor(session) >= MAX_ACTIVE_PER_SESSION
					)
						throw refused(messages.message("refusedBusy"));
					const requestId = crypto.randomUUID();
					const request = proxyStore.create(requestId, meta, session);
					void runProxied(
						entry,
						meta,
						session,
						model,
						shape,
						sanitizeOptions(options),
						request,
						BACKGROUND_CONTEXT,
					);
					return { requestId };
				},
				events: async ({ requestId, cursor }) => {
					const request = proxyStore.get(requestId, meta, session);
					if (!request) throw refused(messages.message("refusedMissing"));
					return proxyStore.poll(request, cursor);
				},
				cancel: async ({ requestId }) => {
					const request = proxyStore.get(requestId, meta, session);
					if (!request) return { cancelled: false };
					request.controller.abort();
					return { cancelled: true };
				},
			};
		},
		{ admit: admitUsing },
	);

	host.serve(
		StewardMasking,
		(_params, _principal, _admitted, svcSelf) => {
			const entries = svcSelf.writable<MaskingEntry[]>([]);
			svcSelf.onLive(async (ctx) => {
				const timer = setInterval(() => entries.set(maskingEntries()), 15_000);
				entries.set(maskingEntries());
				try {
					await new Promise<void>((done) =>
						ctx.abortSignal?.addEventListener("abort", () => done(), { once: true }),
					);
				} finally {
					clearInterval(timer);
				}
			});
			return {
				entries: svcSelf.derive([entries], ([value]) => value),
				list: async ({ workspace }) => ({
					entries: maskingEntries().filter((e) => workspace === undefined || e.workspace === workspace),
				}),
			};
		},
		{
			admit: (_params, principal) =>
				principal?.kind === "server" ? constant(allow({})) : constant(deny("steward: server code only")),
		},
	);

	thingServer(host, StewardModels, {
		policy: { restrict: {} },
		values: [ConfigValue, DecisionValue, PromptCacheValue],
		making: async ({ thing, input }, ctx) => {
			if (input.upstream) {
				if (input.upstream === thing) throw refused(messages.message("refusedLoop"));
				const found = await candidates(ctx as Ctx<PiRoamPrincipal>);
				const kind = found.kinds.find((k) => k.provider === input.upstream)?.kind ?? "";
				if (kind === STEWARD_KIND) throw refused(messages.message("refusedLoop"));
				if (!supportedUpstreamKind(kind)) throw refused(messages.message("refusedUnsupported"));
				const row = found.rows.find((r) => r.provider === input.upstream);
				const config = normalizeStewardConfig({
					upstream: input.upstream,
					upstreamName: row?.name ?? "",
					upstreamKind: kind,
					providerType: providerTypeOfKind(kind),
					whitelist: input.whitelist ?? [],
					revision: 1,
					updatedAt: epochNow(),
				});
				await ConfigValue.at(ctx as never, thing as never).update(() => config as StewardConfigWire, ctx);
			}
		},
		implement: ({ thing, workspace, self: thingSelf }) => {
			const configValue = ConfigValue.at(thingSelf, thing);
			const decisionValue = DecisionValue.at(thingSelf, thing);
			const promptCache = PromptCacheValue.at(thingSelf, thing);
			const snap = thingSelf.writable<Snapshot>(NO_SNAPSHOT);
			const config = () => normalizeStewardConfig(configValue.value);
			let refreshSeq = 0;
			const refresh = async (ctx: Context) => {
				if (!serverHost) return;
				const seq = ++refreshSeq;
				const cfg = config();
				const next = await serverHost.root((root) => fetchSnapshot(cfg, root), ctx);
				if (seq === refreshSeq && config().upstream === cfg.upstream) snap.set(next);
			};
			const entry: MetaEntry = {
				thing,
				workspace,
				config,
				snapshot: () => snap.value,
				refresh,
				recordDecision: async (decision, ctx) => {
					await decisionValue.update(
						(current) => (decision.at >= (current?.at ?? 0) ? decision : current),
						ctx as never,
					);
				},
			};
			registry.set(thing, entry);
			thingSelf.onLive(async (ctx) => {
				await refresh(ctx).catch(() => {});
				const timer = setInterval(() => void refresh(BACKGROUND_CONTEXT).catch(() => {}), 60_000);
				try {
					await new Promise<void>((done) =>
						ctx.abortSignal?.addEventListener("abort", () => done(), { once: true }),
					);
				} finally {
					clearInterval(timer);
					if (registry.get(thing) === entry) registry.delete(thing);
				}
			});
			const save = async (patch: Partial<StewardConfig>, ctx: Context) => {
				let committed: StewardConfig = config();
				await configValue.update((current) => {
					const cur = normalizeStewardConfig(current);
					committed = normalizeStewardConfig({
						...cur,
						...patch,
						revision: cur.revision + 1,
						updatedAt: epochNow(),
					});
					return committed as StewardConfigWire;
				}, ctx as never);
				await refresh(ctx as never).catch(() => {});
				return committed as StewardConfigWire;
			};
			const rows = modelRows(
				thingSelf,
				thingSelf.derive([snap, configValue.value], ([snapshot]) => {
					const cfg = config();
					if (!supportedUpstreamKind(cfg.upstreamKind) || snapshot.upstream !== cfg.upstream) return [];
					const exposed = exposedModels(cfg, snapshot.models);
					if (cfg.routerEnabled && exposed.length > 0) {
						const least = cfg.order.map((id) => exposed.find((m) => m.model === id)).find(Boolean) ?? exposed[0]!;
						return [
							{ ...least, model: AUTO_MODEL_ID, name: "Auto" },
							...exposed.filter((m) => m.model !== AUTO_MODEL_ID),
						];
					}
					return exposed;
				}),
			);
			return {
				config: () =>
					thingSelf.derive([configValue.value], ([value]) => normalizeStewardConfig(value) as StewardConfigWire),
				status: () => thingSelf.derive([snap, configValue.value], ([snapshot]) => statusOf(config(), snapshot)),
				lastDecision: () => decisionValue.value,
				info: thingSelf.derive([snap, configValue.value], ([snapshot]): ModelProviderInfo => {
					const cfg = config();
					return {
						providerType: (cfg.providerType || "steward") as ProviderTypeId,
						providerName: "Steward",
						method: snapshot.info?.method ?? "api_key",
						status: snapshot.info?.status ?? "signInAgain",
						catalog: snapshot.info?.catalog ?? { kind: "listed" },
					};
				}),
				models: thingSelf.list("models", rows).value,
				modelsRefreshedAt: thingSelf.derive(
					[snap],
					([snapshot]): { kind: "refreshed"; at: ReturnType<typeof epochNow> } | { kind: "never" } =>
						snapshot.fetchedAt > 0 ? { kind: "refreshed", at: snapshot.fetchedAt as never } : { kind: "never" },
				),
				authorize: async ({ model }) => {
					const cfg = config();
					if (!cfg.upstream) throw refused(messages.message("refusedUnconfigured"));
					if (cfg.upstreamKind === STEWARD_KIND) throw refused(messages.message("refusedLoop"));
					if (!supportedUpstreamKind(cfg.upstreamKind)) throw refused(messages.message("refusedUnsupported"));
					if (cfg.whitelist.length === 0) throw refused(messages.message("refusedEmpty"));
					if (model !== undefined && model !== AUTO_MODEL_ID && !isExposed(cfg, model))
						throw refused(messages.message("refusedNotWhitelisted", model));
					if (model === AUTO_MODEL_ID && !cfg.routerEnabled)
						throw refused(messages.message("refusedNotWhitelisted", model));
					// No credential here: the upstream call runs server-side through
					// StewardProxy. This only carries the steward marker for the worker.
					return {
						auth: { apiKey: "steward" },
						env: { [STEWARD_THING_ENV]: thing },
						source: "Steward",
					};
				},
				signInAgain: async () => {
					throw invalid("args", "steward: no sign-in here", { message: messages.message("noSignIn") });
				},
				refreshModels: async (_args, ctx) => {
					await refresh(ctx);
					return null;
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
				setUpstream: async ({ upstream }, ctx) => {
					if (!upstream) {
						const cleared = await save({ ...EMPTY_CONFIG }, ctx);
						await decisionValue
							.update(
								() => ({ at: 0 as never, chosen: "", routerModel: "", tier: "", reason: "", fallback: false }),
								ctx as never,
							)
							.catch(() => {});
						return cleared;
					}
					if (upstream === thing) throw refused(messages.message("refusedLoop"));
					const found = await candidates(ctx as Ctx<PiRoamPrincipal>);
					const kind = found.kinds.find((k) => k.provider === upstream)?.kind ?? "";
					if (kind === STEWARD_KIND) throw refused(messages.message("refusedLoop"));
					if (!supportedUpstreamKind(kind)) throw refused(messages.message("refusedUnsupported"));
					const row = found.rows.find((r) => r.provider === upstream);
					const same = config().upstream === upstream;
					return save(
						{
							upstream: upstream as ProviderId,
							upstreamName: row?.name ?? "",
							upstreamKind: kind,
							providerType: providerTypeOfKind(kind),
							...(same
								? {}
								: { whitelist: [], order: [], routerEnabled: false, routerModel: "", fallbackModel: "" }),
						},
						ctx,
					);
				},
				setWhitelist: async ({ whitelist }, ctx) => save({ whitelist: [...whitelist] }, ctx),
				setRouter: async (router, ctx) =>
					save(
						{
							routerEnabled: router.routerEnabled,
							order: [...router.order],
							routerModel: router.routerModel,
							fallbackModel: router.fallbackModel,
						},
						ctx,
					),
				candidates: (_args, ctx) => candidates(ctx as Ctx<PiRoamPrincipal>),
			};
		},
	});

	self.contribute(ModelDefinitions, [
		{
			kind: StewardModels.name,
			definition: async (thing, model, ctx) => {
				const entry = registry.get(thing);
				if (!entry) return undefined;
				const cfg = entry.config();
				if (!supportedUpstreamKind(cfg.upstreamKind)) return undefined;
				if (model === AUTO_MODEL_ID) {
					if (!cfg.routerEnabled || cfg.whitelist.length === 0) return undefined;
					for (const id of cfg.order) {
						const def = await upstreamDefinition(cfg, id, ctx);
						if (def && typeof def === "object")
							return {
								...(stripSecretKeys(def) as Record<string, JsonValue>),
								id: AUTO_MODEL_ID,
								name: "Auto",
							};
					}
					return undefined;
				}
				if (!isExposed(cfg, model)) return undefined;
				const definition = await upstreamDefinition(cfg, model, ctx);
				return definition === undefined ? undefined : (stripSecretKeys(definition) as JsonValue);
			},
		},
	]);
});
