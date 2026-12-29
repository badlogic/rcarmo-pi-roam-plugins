// Agent access to the managed Syncthing daemon (#401–#404). Every session must first get an
// owner-approved grant. Structural, destructive and interrupting changes each need their own
// Inbox approval. The server raises the review, follows the answer, and checks the answering
// person, the session, the grant and the reviewed target again before it acts. It applies a
// change at most once.

import {
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	forbidden,
	invalid,
	Locate,
	NOT_ASKED,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	type Static,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	admitOwner,
	callerKey,
	OwnerAccess,
	RequestOutcomeOf,
	raiseAsServer,
	ServerRuntime,
	serveRequestTypes,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import {
	AccessReview,
	ChangeReview,
	DaemonAlert,
	type DeviceChange,
	type FolderChange,
	OfferNotice,
	REVIEW_MS,
	SyncAgents,
	SyncOwner,
} from "./agents-contract.ts";
import type { Change, Folder, Snapshot } from "./contract.ts";
import type { Daemon } from "./daemon.ts";
import type { AgentStore, Scope, StoredOperation } from "./grants.ts";
import type { Manager } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";
import { listVersions, planRestore, type RestorePlan, restoreVersion } from "./versions.ts";

type Services = {
	readonly daemon: Daemon;
	readonly manager: () => Manager;
	readonly store: () => AgentStore;
	readonly runtime: () => ServerRuntime;
	readonly lifetime: () => AbortSignal | undefined;
};
type ReviewType = typeof AccessReview | typeof ChangeReview;
type Payload =
	| { readonly kind: "access"; readonly scope: Scope; readonly hours: number }
	| { readonly kind: "change"; readonly change: Change }
	| { readonly kind: "daemon"; readonly action: "stop" | "restart" }
	| { readonly kind: "restore"; readonly folder: string; readonly path: string; readonly plan: RestorePlan };

const ACCESS_REFUSED =
	"This session has no Syncthing access. Ask for it with rcarmo__syncthing__access__request and wait for the owner.";
const OPERATE_REFUSED = "This session can only inspect Syncthing. Ask for operate access to change it.";

function refusedWorker() {
	return forbidden("Syncthing agent tools are available to session agents only.");
}

/** Errors whose text is ours and safe to show. Anything else becomes a generic failure. */
function safeMessage(error: unknown, fallback: string): string {
	if (!(error instanceof Error) || "code" in error) return fallback;
	const text = error.message;
	return text.length > 400 ? fallback : text;
}

function staleError(error: unknown): boolean {
	return error instanceof Error && /changed|no longer|Review .* again/i.test(error.message);
}

function ageOf(days: number): number {
	return days === 0 ? Number.POSITIVE_INFINITY : days;
}

/** Whether an edit only relabels a folder or keeps at least as much history. */
export function editIsDirect(before: Folder, after: Folder): boolean {
	if (before.path !== after.path || before.direction !== after.direction) return false;
	const peers = (f: Folder) => [...f.peers].sort().join(",");
	if (peers(before) !== peers(after)) return false;
	if (before.policy === after.policy) {
		if (after.policy === "off") return true;
		if (ageOf(after.days) < ageOf(before.days)) return false;
		return !(after.policy === "simple" && after.keep < before.keep);
	}
	// Turning versioning on keeps more history; other policy switches need review.
	return before.policy === "off";
}

function deviceLabel(snapshot: Snapshot, id: string): string {
	const name = snapshot.peers.find((p) => p.peer.id === id)?.peer.name;
	return `${name || "Unnamed device"} (${id})`;
}

function retentionLine(f: Folder): string {
	if (f.policy === "off") return "Versioning: off. Incoming replacements and deletions are not archived.";
	const age = f.days === 0 ? "no age limit" : `${f.days} days`;
	const keep = f.policy === "simple" ? `, ${f.keep} copies per file` : "";
	return `Versioning: ${f.policy === "trashcan" ? "trash can" : f.policy}, ${age}${keep}.`;
}

const DIRECTIONS: Record<Folder["direction"], string> = {
	sendreceive: "Send and receive",
	sendonly: "Send only",
	receiveonly: "Receive only",
};

export function serveAgents(host: FacetHost<PiRoamPrincipal>, self: FacetSelf, services: Services): void {
	serveRequestTypes(self, [AccessReview, ChangeReview, OfferNotice, DaemonAlert]);
	const following = new Set<string>();
	// The reviews' own lifetime, so resuming after a restart never depends on which part goes live first.
	let reviewLifetime: AbortSignal | undefined;

	async function sessionLive(session: SessionId, ctx: Context & Ctx<PiRoamPrincipal>) {
		const things = await ctx.get(Things, {});
		const [place] = await things.archivedOf({ workspaces: [session] }, ctx);
		return place?.workspace === session && !place.archived;
	}

	async function requireGrant(session: SessionId, scope: Scope, ctx: Ctx<PiRoamPrincipal>) {
		const grant = await services.store().grant(session);
		if (!grant) throw forbidden(ACCESS_REFUSED);
		if (scope === "operate" && grant.scope !== "operate") throw forbidden(OPERATE_REFUSED);
		if (!(await sessionLive(session, ctx as Context & Ctx<PiRoamPrincipal>))) throw forbidden(ACCESS_REFUSED);
		return grant;
	}

	async function ownerAnswered(owner: PersonId, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
		const access = await ctx.get(OwnerAccess, {
			callerKey: callerKey({ kind: "person", person: owner, name: "" }),
		});
		const things = await ctx.get(Things, {});
		return (
			access.state.value.kind === "live" && access.owner.value === true && (await things.owner({}, ctx)) === owner
		);
	}

	/** Apply an approved operation once, after checking everything it relied on. */
	async function execute(op: StoredOperation, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		if (!(await services.store().transition(op.id, "awaiting approval", "applying"))) return;
		const payload = op.payload as Payload;
		const session = op.session as SessionId;
		const finish = (status: "applied" | "refused" | "stale" | "failed", detail?: string) =>
			services.store().transition(op.id, "applying", status, detail ? { detail } : {});
		try {
			if (!(await sessionLive(session, ctx as Context & Ctx<PiRoamPrincipal>))) {
				await finish("refused", "The session is no longer available.");
				return;
			}
			if (payload.kind === "access") {
				const now = Date.now();
				await services.store().setGrant({
					session,
					scope: payload.scope,
					granted: now,
					until: now + payload.hours * 60 * 60_000,
				});
				await finish("applied");
				return;
			}
			const grant = await services.store().grant(session);
			if (grant?.scope !== "operate") {
				await finish("refused", "The session’s Syncthing access ended before the change ran.");
				return;
			}
			if (payload.kind === "daemon") {
				if (payload.action === "stop") services.daemon.stop();
				else services.daemon.restart();
			} else if (payload.kind === "change") {
				await services.manager().applyReviewed(op.fingerprint, payload.change);
			} else {
				const folder = await services.manager().folderPath(payload.folder);
				if (folder !== payload.path) {
					await finish("stale", "The folder moved. Review the restore again.");
					return;
				}
				await restoreVersion(folder, payload.plan);
			}
			await finish("applied");
		} catch (error) {
			await finish(
				staleError(error) ? "stale" : "failed",
				safeMessage(error, "Syncthing refused the change. Check the daemon and retry."),
			);
		}
	}

	/** Follow one review to its answer in the background, across restarts by its request ID. */
	function follow(id: string, request: string, owner: PersonId) {
		if (following.has(id)) return;
		const lifetime = reviewLifetime ?? services.lifetime();
		if (!lifetime) return;
		following.add(id);
		const signal = AbortSignal.any([lifetime, AbortSignal.timeout(REVIEW_MS + 60_000)]);
		void services
			.runtime()
			.host.root(
				async (run) => {
					const ref = await run.get(RequestOutcomeOf, { request: request as never });
					const outcome = await until(ref.outcome, (state) => state.kind !== "open", withAbortSignal(signal, run));
					const op = await services.store().operation(id);
					if (!op || op.status !== "awaiting approval") return;
					const answer = outcome.kind === "resolved" ? outcome.answers[0] : undefined;
					const allowed =
						outcome.kind === "resolved" &&
						outcome.answers.length === 1 &&
						answer?.person === owner &&
						typeof answer.answer === "object" &&
						answer.answer !== null &&
						!Array.isArray(answer.answer) &&
						answer.answer.allow === true &&
						Date.now() < op.expires &&
						(await ownerAnswered(owner, run));
					if (!allowed) {
						await services.store().transition(id, "awaiting approval", "refused", {
							detail:
								outcome.kind === "resolved" ? "The owner did not approve." : `The review was ${outcome.kind}.`,
						});
						return;
					}
					await execute(op, run);
				},
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			)
			.catch(async () => {
				const op = await services.store().operation(id);
				if (op?.status === "awaiting approval" && Date.now() >= op.expires)
					await services.store().transition(id, "awaiting approval", "refused", { detail: "The review expired." });
			})
			.finally(() => following.delete(id));
	}

	/** Record an operation, raise its Inbox review addressed to the owner, and follow it. */
	async function propose(
		session: SessionId,
		type: ReviewType,
		input: Static<ReviewType["input"]>,
		why: string,
		payload: Payload,
		fingerprint: string,
		summary: string,
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<string> {
		const things = await ctx.get(Things, {});
		const owner = await things.owner({}, ctx);
		const op = await services.store().add({
			session,
			kind: payload.kind,
			payload,
			fingerprint,
			summary,
			expires: Date.now() + REVIEW_MS,
		});
		try {
			const { request } = await raiseAsServer(
				things,
				type as typeof ChangeReview,
				{
					workspace: session,
					input: input as Static<typeof ChangeReview.input>,
					why,
					by: { kind: "agent", session },
					to: [owner],
					key: op.id,
				},
				ctx,
			);
			await services.store().setRequest(op.id, request);
			follow(op.id, request, owner);
		} catch (error) {
			await services.store().transition(op.id, "awaiting approval", "failed", {
				detail: "The review could not be raised.",
			});
			throw invalid("args", safeMessage(error, "The review could not be raised."));
		}
		return op.id;
	}

	const review = (
		session: SessionId,
		action: string,
		lines: string[],
		payload: Payload,
		fingerprint: string,
		ctx: Ctx<PiRoamPrincipal>,
	) =>
		propose(
			session,
			ChangeReview,
			{ action, lines: lines.map((line) => line.slice(0, 600)).slice(0, 24) },
			"Approve exactly this Syncthing change. Approval expires after 15 minutes.",
			payload,
			fingerprint,
			action,
			ctx,
		);

	async function direct(change: Change) {
		const manager = services.manager();
		await manager.applyReviewed(await manager.fingerprint(change), change);
		return { applied: true };
	}

	async function deviceChange(session: SessionId, change: DeviceChange, ctx: Ctx<PiRoamPrincipal>) {
		const manager = services.manager();
		const snapshot = await manager.status();
		const peer = (address?: string) => (address ? `Direct address: ${address}.` : "Address: found by discovery.");
		switch (change.action) {
			case "pair":
			case "accept": {
				const next: Change = {
					kind: "peer",
					source: change.action === "pair" ? "manual" : "pending",
					peer: { id: change.id, name: change.name, ...(change.address ? { address: change.address } : {}) },
				};
				return {
					applied: false,
					operation: await review(
						session,
						`Pair with ${change.name || "an unnamed device"}`,
						[
							`Full device ID: ${change.id}. Compare it with the other device before approving.`,
							peer(change.address),
							change.action === "accept"
								? "Answers a pairing request from this device."
								: "Starts pairing from this Pi.",
							"Pairing shares no folders.",
						],
						{ kind: "change", change: next },
						await manager.fingerprint(next),
						ctx,
					),
				};
			}
			case "edit":
				return direct({
					kind: "peer",
					source: "edit",
					peer: { id: change.id, name: change.name, ...(change.address ? { address: change.address } : {}) },
				});
			case "dismiss":
				return direct({ kind: "dismiss", device: change.id });
			case "pause":
			case "resume":
				return direct({ kind: "control", target: "peer", id: change.id, action: change.action });
			case "remove": {
				const next: Change = { kind: "control", target: "peer", id: change.id, action: "remove" };
				const shares = snapshot.folders.filter((f) => f.folder.peers.includes(change.id));
				return {
					applied: false,
					operation: await review(
						session,
						`Remove ${deviceLabel(snapshot, change.id)}`,
						[
							shares.length
								? `Stops sharing: ${shares.map((f) => f.folder.label || f.folder.id).join(", ")}.`
								: "No folders are shared with this device.",
							"Files stay on disk here and on the other device.",
						],
						{ kind: "change", change: next },
						await manager.fingerprint(next),
						ctx,
					),
				};
			}
		}
	}

	async function folderChange(session: SessionId, change: FolderChange, ctx: Ctx<PiRoamPrincipal>) {
		const manager = services.manager();
		const snapshot = await manager.status();
		const folderLines = async (f: Folder, source: "new" | "offer" | "edit") => {
			const lines = [`Folder ID: ${f.id}.`];
			if (source === "edit") lines.push(`Directory: ${snapshot.root}/${f.path}.`);
			else {
				const { absolute, entries } = await manager.browse(f.path);
				lines.push(`Directory on this Pi: ${absolute}.`);
				lines.push(
					entries
						? `The directory already holds ${entries} entries. Existing files can merge with the remote files, and changes and deletions can propagate.`
						: "The directory is empty or will be created.",
				);
			}
			lines.push(`Direction: ${DIRECTIONS[f.direction]}.`);
			lines.push(
				f.peers.length
					? `Shared with: ${f.peers.map((id) => deviceLabel(snapshot, id)).join(", ")}.`
					: "Not shared with any device.",
			);
			lines.push(retentionLine(f));
			return lines;
		};
		switch (change.action) {
			case "share":
			case "accept": {
				const source = change.action === "share" ? "new" : "offer";
				const { entries } = await manager.browse(change.folder.path);
				const next: Change = {
					kind: "folder",
					source,
					folder: change.folder,
					entries,
					...(change.action === "accept" ? { from: change.from } : {}),
				};
				const lines = await folderLines(change.folder, source);
				if (change.action === "accept") lines.unshift(`Offered by ${deviceLabel(snapshot, change.from)}.`);
				return {
					applied: false,
					operation: await review(
						session,
						`${change.action === "share" ? "Share" : "Accept"} the folder ${change.folder.label || change.folder.id}`,
						lines,
						{ kind: "change", change: next },
						await manager.fingerprint(next),
						ctx,
					),
				};
			}
			case "edit": {
				const before = snapshot.folders.find((f) => f.folder.id === change.folder.id)?.folder;
				if (!before) throw invalid("args", "Folder not found.");
				const after = { ...change.folder, path: before.path };
				const next: Change = { kind: "folder", source: "edit", folder: after, entries: 0 };
				if (editIsDirect(before, after)) return direct(next);
				const lines = await folderLines(after, "edit");
				const added = after.peers.filter((id) => !before.peers.includes(id));
				const removed = before.peers.filter((id) => !after.peers.includes(id));
				if (added.length)
					lines.push(`Starts sharing with: ${added.map((id) => deviceLabel(snapshot, id)).join(", ")}.`);
				if (removed.length)
					lines.push(`Stops sharing with: ${removed.map((id) => deviceLabel(snapshot, id)).join(", ")}.`);
				if (before.direction !== after.direction)
					lines.push(`Direction changes from ${DIRECTIONS[before.direction]} to ${DIRECTIONS[after.direction]}.`);
				lines.push(`Before: ${retentionLine(before)}`);
				return {
					applied: false,
					operation: await review(
						session,
						`Change the folder ${after.label || after.id}`,
						lines,
						{ kind: "change", change: next },
						await manager.fingerprint(next),
						ctx,
					),
				};
			}
			case "dismiss":
				return direct({ kind: "dismiss", device: change.from, folder: change.id });
			case "pause":
			case "resume":
				return direct({ kind: "control", target: "folder", id: change.id, action: change.action });
			case "remove": {
				const found = snapshot.folders.find((f) => f.folder.id === change.id)?.folder;
				if (!found) throw invalid("args", "Folder not found.");
				const next: Change = { kind: "control", target: "folder", id: change.id, action: "remove" };
				return {
					applied: false,
					operation: await review(
						session,
						`Stop syncing the folder ${found.label || found.id}`,
						[
							`Directory: ${snapshot.root}/${found.path}.`,
							found.peers.length
								? `Stops sharing with: ${found.peers.map((id) => deviceLabel(snapshot, id)).join(", ")}.`
								: "Not shared with any device.",
							"Files stay on disk here and on other devices.",
						],
						{ kind: "change", change: next },
						await manager.fingerprint(next),
						ctx,
					),
				};
			}
		}
	}

	contribute(host, syncthingPlugin.id("agent-reviews"), (part) => {
		const runtime = part.registry(ServerRuntime);
		// Resume following reviews raised before a restart. A review raised by the same key
		// keeps its request, so a settlement made while the server was down still applies.
		part.onLive(async (live) => {
			const signal = live.abortSignal;
			if (!signal) return;
			reviewLifetime = signal;
			const store = services.store();
			const pending = await store.pending();
			if (pending.length)
				await runtime.value.host.root(async (ctx) => {
					const owner = await (await ctx.get(Things, {})).owner({}, ctx);
					for (const op of pending) {
						if (!op.request || Date.now() >= op.expires) {
							await store.transition(op.id, "awaiting approval", "refused", {
								detail: "The review was interrupted.",
							});
							continue;
						}
						follow(op.id, op.request, owner);
					}
				}, BACKGROUND_CONTEXT);
			// Stay live until unload: followers stop with this signal.
			await new Promise<void>((resolve) => {
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
			});
		});
	});

	host.serve(
		SyncAgents,
		(_params, principal) => {
			const worker = () => {
				if (principal.kind !== "worker") throw refusedWorker();
				return principal.session;
			};
			return {
				requestAccess: async ({ scope, hours, why }, ctx) => {
					const session = worker();
					if (!(await sessionLive(session, ctx))) throw refusedWorker();
					const operation = await propose(
						session,
						AccessReview,
						{ scope, hours, why: why.trim() },
						"Grant this session’s agents Syncthing access for a limited time. Changes that pair, share, remove or restore still need their own approval.",
						{ kind: "access", scope, hours },
						"",
						`${scope === "operate" ? "Operate" : "Inspect"} Syncthing for ${hours} h`,
						ctx,
					);
					return { operation };
				},
				access: async () => {
					const grant = await services.store().grant(worker());
					return grant ? { grant } : {};
				},
				operation: async ({ operation, wait }, ctx) => {
					const session = worker();
					const deadline = Date.now() + (wait ?? 0) * 1000;
					for (;;) {
						const op = await services.store().operation(operation);
						if (!op || op.session !== session) throw invalid("args", "Unknown operation for this session.");
						if ((op.status !== "awaiting approval" && op.status !== "applying") || Date.now() >= deadline)
							return { status: op.status, summary: op.summary, ...(op.detail ? { detail: op.detail } : {}) };
						await new Promise((resolve) => setTimeout(resolve, 500));
						ctx.abortSignal?.throwIfAborted();
					}
				},
				overview: async (_args, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return services.manager().status();
				},
				daemon: async (_args, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return services.daemon.state();
				},
				directories: async ({ path }, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return services.manager().browse(path);
				},
				versions: async ({ folder, under }, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return listVersions(await services.manager().folderPath(folder), under);
				},
				control: async ({ action }, ctx) => {
					const session = worker();
					await requireGrant(session, "operate", ctx);
					if (action === "start") {
						services.daemon.start();
						return { applied: true };
					}
					const operation = await review(
						session,
						action === "stop" ? "Stop the Syncthing daemon" : "Restart the Syncthing daemon",
						[
							action === "stop"
								? "Synchronisation pauses until the owner or an agent starts it again."
								: "Synchronisation pauses briefly while the daemon restarts.",
							"Device identity, configuration and files stay unchanged.",
						],
						{ kind: "daemon", action },
						"",
						ctx,
					);
					return { applied: false, operation };
				},
				device: async ({ change }, ctx) => {
					const session = worker();
					await requireGrant(session, "operate", ctx);
					return wrap(() => deviceChange(session, change, ctx));
				},
				folder: async ({ change }, ctx) => {
					const session = worker();
					await requireGrant(session, "operate", ctx);
					return wrap(() => folderChange(session, change, ctx));
				},
				restore: async ({ folder, version, to }, ctx) => {
					const session = worker();
					await requireGrant(session, "operate", ctx);
					return wrap(async () => {
						const manager = services.manager();
						const path = await manager.folderPath(folder);
						const plan = await planRestore(path, version, to);
						const snapshot = await manager.status();
						const label = snapshot.folders.find((f) => f.folder.id === folder)?.folder.label || folder;
						return {
							applied: false,
							operation: await review(
								session,
								`Restore a retained version in ${label}`,
								[
									`Retained copy: .stversions/${plan.version} (${plan.size} bytes).`,
									`New file: ${plan.to}. No existing file is replaced.`,
									"The new file syncs to the folder’s devices like any other added file.",
								],
								{ kind: "restore", folder, path, plan },
								plan.fingerprint,
								ctx,
							),
						};
					});
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "worker" ? allow({}) : deny("Session agent required")),
		},
	);

	host.serve(
		SyncOwner,
		() => ({
			daemon: async () => services.daemon.state(),
			control: async ({ action }) => {
				if (action === "start") services.daemon.start();
				else if (action === "stop") services.daemon.stop();
				else services.daemon.restart();
				return services.daemon.state();
			},
			grants: async (_args, ctx) => {
				const named = names(ctx);
				return {
					grants: await Promise.all(
						(await services.store().grants()).map(async (grant) => {
							const name = await named(grant.session);
							return name ? { ...grant, name } : grant;
						}),
					),
				};
			},
			revoke: async ({ session }) => ({ revoked: await services.store().revoke(session) }),
			operations: async (_args, ctx) => {
				const named = names(ctx);
				return {
					operations: await Promise.all(
						(await services.store().recent()).map(
							async ({ id, session, kind, summary, status, created, detail }) => {
								const name = await named(session);
								return {
									id,
									session,
									kind,
									summary,
									status,
									created,
									...(name ? { name } : {}),
									...(detail ? { detail } : {}),
								};
							},
						),
					),
				};
			},
		}),
		{
			admit: (params, principal, admitSelf) =>
				principal?.kind === "person"
					? admitOwner(params, principal, admitSelf)
					: constant(deny("Pi owner required")),
		},
	);
}

/** Session names as the calling owner may see them; missing or hidden sessions stay unnamed. */
function names(ctx: Ctx<PiRoamPrincipal>) {
	const seen = new Map<string, Promise<string | undefined>>();
	return (session: string) => {
		let name = seen.get(session);
		if (!name) {
			name = ctx
				.get(Locate, { ...NOT_ASKED, workspace: session as SessionId })
				.then((located) => {
					const value = located.located.value;
					return value.kind === "ready" ? value.path.at(-1)?.name : undefined;
				})
				.catch(() => undefined);
			seen.set(session, name);
		}
		return name;
	};
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof Error && "code" in error) throw error;
		throw invalid("args", safeMessage(error, "Check the daemon and sync directory permissions, then retry."));
	}
}
