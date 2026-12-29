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
	callerOfPrincipal,
	givesTo,
	ServerRuntime,
	Things,
	thingAs,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { type MaskingEntry, StewardMasking } from "../../shared/steward-contract.ts";
import {
	type RouteDecision,
	RouteDecision as RouteDecisionSchema,
	StewardAuth,
	StewardConfig as StewardConfigSchema,
	type StewardConfig as StewardConfigWire,
	StewardModels,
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
	UPSTREAM_TYPE_ENV,
} from "./model.ts";
import { stewardPlugin } from "./plugin.ts";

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
				return null;
			},
			async () => {},
		);
	});

	host.serve(
		StewardAuth,
		({ meta }, _principal, _admitted, _svcSelf) => ({
			plan: async (_args, ctx) => {
				const entry = registry.get(meta);
				if (!entry) throw refused(messages.message("refusedMissing"));
				const config = entry.config();
				await entry.refresh(ctx).catch(() => {});
				const snap = entry.snapshot();
				const defs: Record<string, JsonValue> = {};
				if (serverHost) {
					await serverHost.root(async (root) => {
						const wanted = new Set([
							...config.whitelist.map((i) => i.model),
							...(config.routerEnabled && config.routerModel && config.whitelist.length > 0
								? [config.routerModel as ModelId]
								: []),
						]);
						for (const model of wanted) {
							const def = await upstreamDefinition(config, model, root);
							if (def !== undefined) defs[model] = def;
						}
					}, ctx);
				}
				return {
					config: config as StewardConfigWire,
					models: exposedModels(config, snap.upstream === config.upstream ? snap.models : []),
					definitions: defs,
				};
			},
			authorize: async ({ model, purpose, expectedRevision, expectedUpstream }, ctx) => {
				const entry = registry.get(meta);
				if (!entry) throw refused(messages.message("refusedMissing"));
				const config = entry.config();
				if (
					(expectedRevision !== undefined && expectedRevision !== config.revision) ||
					(expectedUpstream !== undefined && expectedUpstream !== config.upstream)
				)
					throw refused(messages.message("refusedChanged"));
				checkUsable(config, model, purpose);
				if (!serverHost) throw refused(messages.message("refusedMissing"));
				return serverHost.root(async (root) => {
					const auth = await delegateAuthorize(config, model, root);
					// Definition fetched with the auth, so credentials never pair
					// with a stale plan-time endpoint.
					const definition = await upstreamDefinition(config, model, root);
					return { auth, ...(definition !== undefined ? { definition } : {}) };
				}, ctx);
			},
			recordDecision: async ({ decision }, ctx) => {
				const entry = registry.get(meta);
				if (!entry) return { recorded: false };
				const config = entry.config();
				const valid =
					["least", "standard", "most"].includes(decision.tier) &&
					config.whitelist.some((item) => item.model === decision.chosen) &&
					decision.at <= Date.now() + 60_000;
				if (!valid) return { recorded: false };
				await entry.recordDecision(decision, ctx);
				return { recorded: true };
			},
		}),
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
				principal?.kind === "server" || principal?.kind === "worker"
					? constant(allow({}))
					: constant(deny("steward: plugin code only")),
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
						providerName: cfg.upstreamName ? `${cfg.upstreamName} (steward)` : "Steward",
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
					// Real upstream auth is fetched by the worker through StewardAuth
					// for the chosen model; this only carries routing markers, no credential.
					return {
						auth: { apiKey: "steward" },
						env: { [STEWARD_THING_ENV]: thing, [UPSTREAM_TYPE_ENV]: cfg.providerType },
						source: cfg.upstreamName || "Steward",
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
							return { ...(def as Record<string, JsonValue>), id: AUTO_MODEL_ID, name: "Auto" };
					}
					return undefined;
				}
				if (!isExposed(cfg, model)) return undefined;
				return upstreamDefinition(cfg, model, ctx);
			},
		},
	]);
});
