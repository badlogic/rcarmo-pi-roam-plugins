// Native broker orchestration. Raw events are server-only and must be projected
// before reaching a caller. Keep the request root alive until close settles.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	callerKeyOf,
	type Host,
	idOf,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingPlace,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { type ModelId, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { type AssistantMessageEvent, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionStart, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { StewardBroker } from "./broker.contract.ts";
import { openLocalBrokerStream } from "./broker.local.server.ts";
import { trustedFetchKind } from "./fetch-observer.ts";
import { stewardPlugin } from "./plugin.ts";
import { jsonBytes, MAX_CONTEXT_BYTES, sanitizeOptions } from "./proxy.ts";

export type NativeBrokerRequest = {
	readonly home: WorkspaceId;
	readonly person: PersonId;
	readonly provider: ProviderId;
	readonly model: ModelId;
	readonly context: unknown;
	readonly options?: unknown;
};
export type NativeBrokerHooks = {
	readonly host: Pick<Host<PiRoamPrincipal>, "root">;
	readonly verify: () => Promise<void>;
	readonly signal?: AbortSignal;
	readonly onSecrets?: (values: readonly string[]) => void;
	readonly onEndpoint?: (value: string) => void;
};
export type NativeBroker = {
	readonly identity: {
		readonly home: WorkspaceId;
		readonly provider: ProviderId;
		readonly model: ModelId;
		readonly fingerprint: null;
		readonly session: SessionId;
	};
	readonly events: AsyncIterable<AssistantMessageEvent>;
	close(): Promise<void>;
};

/** A new private session under the approved provider home, with one inherited
 * provider selected. `verify` must recheck the caller's durable delegation. */
export async function openNativeBroker(
	request: NativeBrokerRequest,
	ctx: Ctx<PiRoamPrincipal>,
	hooks: NativeBrokerHooks,
): Promise<NativeBroker> {
	if (ctx.principal?.kind !== "server") throw new Error("native broker unavailable");
	const transcriptBytes = jsonBytes(request.context);
	if (transcriptBytes < 0 || transcriptBytes > MAX_CONTEXT_BYTES) throw new Error("native broker request too large");
	await hooks.verify();
	const things = await ctx.get(Things, {});
	const source = await ctx.get(ThingPlace, { thing: request.provider });
	const where = await source.workspace.watch(ctx);
	try {
		if (where.value !== request.home) throw new Error("native broker unavailable");
	} finally {
		await where.stop();
	}
	await hooks.verify();
	const providerAnswer = await things.answerOf(
		{
			workspace: request.home,
			thing: request.provider,
			callerKey: callerKeyOf({ kind: "person", person: request.person }),
		},
		ctx,
	);
	if (!providerAnswer) throw new Error("native broker unavailable");
	const allowFetch = trustedFetchKind(providerAnswer.kind);
	let place: WorkspaceId | undefined;
	let start: Awaited<ReturnType<typeof ctx.get<typeof SessionStart>>> | undefined;
	let local: Awaited<ReturnType<typeof openLocalBrokerStream>> | undefined;
	let closing: Promise<void> | undefined;
	let shown = false;
	const close = () => {
		closing ??= (async () => {
			let socketFailure: unknown;
			try {
				await local?.close();
			} catch (error) {
				socketFailure = error;
			}
			start?.release();
			if (place) {
				const cleanup = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
				const target = place;
				await hooks.host.root(async (root) => {
					let hideFailure: unknown;
					if (shown) {
						try {
							const owned = await root.get(Workspace, { workspace: target });
							if (!owned.hideThing) throw new Error("native broker hide unavailable");
							await owned.hideThing({ thing: request.provider, shown: false }, root);
						} catch (error) {
							hideFailure = error;
						}
					}
					const parent = await root.get(Workspace, { workspace: request.home });
					if (!parent.removeWorkspace) throw new Error("native broker cleanup unavailable");
					await parent.removeWorkspace({ workspace: target }, root);
					if (hideFailure) throw new Error("native broker hide failed", { cause: hideFailure });
				}, cleanup);
			}
			if (socketFailure) throw new Error("native broker socket cleanup failed", { cause: socketFailure });
		})();
		return closing;
	};
	try {
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: request.home,
				name: "Steward provider broker",
				input: { shared: false, model: null, location: null },
				by: { kind: "plugin", plugin: stewardPlugin.name },
			},
			ctx,
		);
		place = made.workspace;
		const session = sessionOf(place);
		await hooks.verify();
		const workspace = await ctx.get(Workspace, { workspace: place });
		if (!workspace.setShowsThings || !workspace.hideThing) throw new Error("native broker unavailable");
		await workspace.setShowsThings({ shown: false }, ctx);
		const hidden = await things.answerOf(
			{ workspace: place, thing: request.provider, callerKey: callerKeyOf({ kind: "agent", session }) },
			ctx,
		);
		if (hidden?.ticks.includes("use")) throw new Error("native broker provider visible before locality");
		const models = await ctx.get(SessionModels, { workspace: place, agents: "own" });
		await until(models.complete, Boolean, ctx);
		if (models.providers.value.includes(request.provider))
			throw new Error("native broker provider visible before locality");
		await hooks.verify();
		start = await ctx.get(SessionStart, { session });
		const prepare = async () => {
			await hooks.verify();
			await workspace.hideThing!({ thing: request.provider, shown: true }, ctx);
			shown = true;
			const agents = await ctx.get(ThingsList, { workspace: place!, kind: AgentKind.name, from: "" });
			const { rows } = await until(agents.list, (v) => v.rows.length === 1, ctx);
			const agentId = idOf(AgentKind, rows[0]!);
			if (!agentId) throw new Error("native broker unavailable");
			const agent = await ctx.get(AgentKind.contract, { workspace: place!, thing: agentId });
			if (!agent.setModel) throw new Error("native broker unavailable");
			await agent.setModel({ model: { provider: request.provider, model: request.model, thinking: "off" } }, ctx);
			const answer = await things.answerOf(
				{ workspace: place!, thing: request.provider, callerKey: callerKeyOf({ kind: "agent", session }) },
				ctx,
			);
			if (!answer?.ticks.includes("use")) throw new Error("native broker unavailable");
			const providers = await until(models.providers, (p) => p.includes(request.provider), ctx);
			if (providers.length !== 1 || providers[0] !== request.provider) throw new Error("native broker unavailable");
			await hooks.verify();
		};
		const broker = await ctx.get(StewardBroker, { session });
		local = await openLocalBrokerStream(
			broker,
			{
				provider: request.provider,
				model: request.model,
				context: request.context,
				options: sanitizeOptions(request.options),
				allowFetch,
				kind: providerAnswer.kind,
			},
			ctx,
			hooks.verify,
			hooks.signal,
			hooks.onSecrets,
			hooks.onEndpoint,
			prepare,
		);
		const stream = local.events;
		const events = (async function* () {
			let terminal: AssistantMessageEvent | undefined;
			try {
				for await (const raw of stream) {
					await hooks.verify();
					if (!raw || typeof raw !== "object" || !("type" in raw) || typeof raw.type !== "string" || terminal)
						throw new Error("native broker invalid response");
					if (raw.type === "done" || raw.type === "error") terminal = raw as AssistantMessageEvent;
					else yield raw as AssistantMessageEvent;
				}
				if (!terminal) throw new Error("native broker incomplete response");
				yield terminal;
			} finally {
				await close();
			}
		})();
		return {
			identity: { home: request.home, provider: request.provider, model: request.model, fingerprint: null, session },
			events,
			close,
		};
	} catch (error) {
		try {
			await close();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "native broker setup and cleanup failed");
		}
		throw error;
	}
}
