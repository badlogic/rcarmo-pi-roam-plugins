import { randomBytes } from "node:crypto";
import {
	allow,
	type Context,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	type PersonId,
	type PiRoamPrincipal,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { PortainerAuthConfig } from "./client.ts";
import type { EndpointId } from "./contract.ts";
import { SandboxPreparation } from "./machine-contract.ts";
import { machineDiscoveryPin } from "./machine-discovery.server.ts";
import { refused } from "./machine-policy.ts";
import {
	type BuildHost,
	inspectBuildHost,
	PREPARE_MS,
	prepareStockImage,
	type ResolvedImage,
	sameBuildHost,
} from "./sandbox-build.server.ts";
import { RECIPE, readStockDaemon, stockRecipe, validateDaemon } from "./sandbox-recipe.server.ts";
import { REGISTRY, resolveStockImage, type StockTemplate } from "./sandbox-registry.server.ts";
import { stockTemplate } from "./sandbox-templates.ts";

const CHECK_MS = 24_000;
const CONFIRM_MS = 120_000;
const AUTHORITY_CHECK_MS = 4000;
const RESTRICT = () => refused("live Machine or source authority is missing");
const DRIFT = () =>
	refused("the stock-image preparation review is missing, expired or changed; check the registry again");
const BUSY = () => refused("stock image preparation is busy; wait and check again");
const ON = allow({});
const OFF = deny("Portainer stock image preparation is for people only");

interface Confirmation {
	person: PersonId;
	workspace: WorkspaceId;
	source: EndpointId;
	sourceParent: WorkspaceId;
	environment: number;
	revision: string;
	host: BuildHost;
	stock: StockTemplate;
	resolved: ResolvedImage;
	daemon: string;
	recipe: string;
	expires: number;
}

/** In-memory, single-use, bounded and discarded on plugin shutdown. */
export function preparationReviews(clock = () => performance.now()) {
	const entries = new Map<string, Confirmation>();
	return {
		issue(entry: Omit<Confirmation, "expires">) {
			const at = clock();
			for (const [id, value] of entries) if (value.expires <= at) entries.delete(id);
			if (entries.size >= 32) throw BUSY();
			const id = randomBytes(16).toString("hex");
			entries.set(id, { ...entry, expires: at + CONFIRM_MS });
			return id;
		},
		take(id: string, person: PersonId, workspace: WorkspaceId) {
			const entry = entries.get(id);
			if (!entry || entry.person !== person || entry.workspace !== workspace) throw DRIFT();
			entries.delete(id);
			if (entry.expires <= clock() || entry.recipe !== RECIPE) throw DRIFT();
			return entry;
		},
		clear: () => entries.clear(),
	};
}

type SourceAccess = <T>(
	source: EndpointId,
	ctx: Ctx<PiRoamPrincipal>,
	context: Context,
	run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	publish: (result: T) => Promise<void>,
) => Promise<T>;

export function serveSandboxPreparation(
	host: FacetHost<PiRoamPrincipal>,
	withSource: SourceAccess,
	authority: (
		person: PersonId,
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context,
	) => Promise<WorkspaceId>,
	spend: () => void,
	dependencies = { inspectBuildHost, resolveStockImage, readStockDaemon, prepareStockImage },
	now = () => performance.now(),
) {
	const { inspectBuildHost, resolveStockImage, readStockDaemon, prepareStockImage } = dependencies;
	const reviews = preparationReviews(now);
	const active = new Set<string>();
	const life = new AbortController();
	let checking = 0;
	let preparing = 0;
	const bounded = (ctx: Context, ms: number) =>
		withAbortSignal(AbortSignal.any([life.signal, AbortSignal.timeout(ms)]), ctx);

	host.serve(
		SandboxPreparation,
		({ workspace }, principal) => ({
			check: async ({ source, environment, reference, hostPin, verifiedHttp1 }, ctx) => {
				const stock = stockTemplate(reference);
				if (principal.kind !== "person" || verifiedHttp1 !== true) throw RESTRICT();
				if (!stock)
					throw refused("auto-preparation is limited to the five recognised Docker Hub stock repositories");
				if (checking >= 4) throw BUSY();
				const person = principal.person;
				const context = bounded(ctx, CHECK_MS);
				const sourceParent = await authority(person, workspace, source, ctx, context);
				context.abortSignal?.throwIfAborted();
				if (checking >= 4) throw BUSY();
				spend();
				checking++;
				try {
					const review = await withSource(
						source,
						ctx,
						context,
						async (auth, revision, signal) => {
							const host = await inspectBuildHost(auth, environment, signal);
							if (machineDiscoveryPin(host, revision, environment) !== hostPin) throw DRIFT();
							const daemon = validateDaemon(await readStockDaemon(host.architecture, signal), host.architecture);
							const resolved = await resolveStockImage(stock, host.architecture, signal);
							return {
								person,
								workspace,
								source,
								sourceParent,
								environment,
								revision,
								host,
								stock,
								resolved,
								daemon,
								recipe: RECIPE,
							};
						},
						async () => {
							if ((await authority(person, workspace, source, ctx, context)) !== sourceParent) throw DRIFT();
						},
					);
					context.abortSignal?.throwIfAborted();
					return {
						confirmation: reviews.issue(review),
						reference,
						registry: REGISTRY,
						manifestDigest: review.resolved.manifestDigest,
						engine: review.host.engine,
						architecture: review.host.architecture,
						environment,
						recipe: RECIPE,
						daemonDigest: review.daemon,
						downloadBytes: review.resolved.downloadBytes,
						expiresAt: Date.now() + CONFIRM_MS,
					};
				} finally {
					checking--;
				}
			},
			prepare: async ({ confirmation }, ctx) => {
				if (principal.kind !== "person") throw RESTRICT();
				const person = principal.person;
				// Consume once before any asynchronous check; both concurrent attempts cannot use the same receipt.
				const entry = reviews.take(confirmation, person, workspace);
				const context = bounded(ctx, PREPARE_MS);
				const checkAuthority = async () => {
					// Dispatch holds the saved-source queue during this check. Do not retain it for the
					// whole pull/build deadline if the workspace's authority service stops answering.
					const live = withAbortSignal(AbortSignal.timeout(AUTHORITY_CHECK_MS), context);
					if ((await authority(person, workspace, entry.source, ctx, live)) !== entry.sourceParent) throw DRIFT();
					live.abortSignal?.throwIfAborted();
				};
				await checkAuthority();
				if (entry.expires <= now()) throw DRIFT();
				if (preparing >= 2 || active.has(entry.host.engine)) throw BUSY();
				spend();
				active.add(entry.host.engine);
				preparing++;
				try {
					const imageId = await withSource(
						entry.source,
						ctx,
						context,
						async (auth, revision, signal) => {
							if (
								revision !== entry.revision ||
								!sameBuildHost(entry.host, await inspectBuildHost(auth, entry.environment, signal))
							)
								throw DRIFT();
							const recipe = stockRecipe(
								entry.resolved.pinned,
								entry.host.architecture,
								await readStockDaemon(entry.host.architecture, signal),
							);
							if (recipe.daemon !== entry.daemon) throw DRIFT();
							let started = false;
							const beforeMutation = async () => {
								await checkAuthority();
								if (!started && entry.expires <= now()) throw DRIFT();
								started = true;
							};
							return prepareStockImage(
								auth,
								entry.environment,
								entry.host,
								entry.stock,
								entry.resolved,
								recipe,
								signal,
								beforeMutation,
							);
						},
						checkAuthority,
					);
					return { imageId };
				} finally {
					preparing--;
					active.delete(entry.host.engine);
				}
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);
	return () => {
		life.abort();
		reviews.clear();
	};
}
