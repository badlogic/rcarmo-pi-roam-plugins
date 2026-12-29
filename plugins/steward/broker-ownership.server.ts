import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	type FacetHost,
	isChordError,
	method,
	obj,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	sessionOf,
	str,
	until,
	untilAborted,
	Workspace,
	WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as serverApi from "@earendil-works/pi-roam/v1/server";
import {
	processLock,
	ServerRuntime,
	Things,
	WorkspaceKindOf,
	workspaceServer,
} from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import { stewardPlugin } from "./plugin.ts";

// The ordinary session kind starts with inherited things visible. Keep this
// server-only workspace private, hidden, and model-free from its first commit.
export const BrokerWorkspace = stewardPlugin.workspace("broker-scope", {
	leaf: true,
	agent: true,
	showsThings: false,
	input: obj({}),
});

// 1.10 admits people only to the built-in SessionWorkspace kind and denies
// other workers, but does not publish WorkerRefusals. On later peers use both
// the server-only kind and the ledger-backed route refusal.
const workerRefusals = Reflect.get(serverApi, "WorkerRefusals") as typeof serverApi.WorkerRefusals | undefined;

const ownerFields = { workspace: WorkspaceId, home: WorkspaceId, generation: str({ max: 64 }) };
type Ownership = { readonly workspace: WorkspaceId; readonly home: WorkspaceId; readonly generation: string };
export const BrokerOwnership = stewardPlugin.local("broker-ownership", {
	version: 1,
	params: {},
	members: {
		ready: method(obj({}), obj({ generation: ownerFields.generation })),
		claim: method(obj(ownerFields)),
		verify: method(obj(ownerFields)),
		clean: method(obj(ownerFields)),
	},
});
const MAX_SCOPES = 256;

// A transaction in this local database is committed before the scope gets Use.
// IDs and generation only: no provider, authorization or conversation data.
class Ledger {
	readonly #db: DatabaseSync;

	constructor(dataDir: string) {
		const dir = join(dataDir, "steward");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(join(dir, "broker-ownership.sqlite"));
		try {
			this.#db.exec(`
				PRAGMA busy_timeout = 1000;
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS broker (
					workspace TEXT PRIMARY KEY NOT NULL, home TEXT NOT NULL, generation TEXT NOT NULL
				) STRICT;
			`);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	rows(): Ownership[] {
		return this.#db.prepare("SELECT workspace, home, generation FROM broker").all() as unknown as Ownership[];
	}

	entry(workspace: WorkspaceId): Ownership | undefined {
		return this.#db.prepare("SELECT workspace, home, generation FROM broker WHERE workspace = ?").get(workspace) as
			| Ownership
			| undefined;
	}

	claim(entry: Ownership): void {
		const { changes } = this.#db
			.prepare(`
			INSERT INTO broker (workspace, home, generation) SELECT ?, ?, ?
			WHERE (SELECT count(*) FROM broker) < ?
		`)
			.run(entry.workspace, entry.home, entry.generation, MAX_SCOPES);
		if (changes !== 1) throw new Error("Steward broker ownership ledger is full");
	}

	forget(entry: Ownership): void {
		this.#db
			.prepare("DELETE FROM broker WHERE workspace = ? AND home = ? AND generation = ?")
			.run(entry.workspace, entry.home, entry.generation);
	}

	close() {
		this.#db.close();
	}
}

function cleanupTimeout() {
	return withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
}

/** Confirm exact kind, private ownership and parent. The parent handle also
 * checks the parent atomically at the cut, so a concurrent move cannot be cut. */
async function removeScope(entry: Ownership, runtime: ServerRuntime) {
	await runtime.host.root(async (root) => {
		const things = await root.get(Things, {});
		const kind = await root.get(WorkspaceKindOf, { workspace: entry.workspace });
		const known = async () => (await things.archivedOf({ workspaces: [entry.workspace] }, root)).length !== 0;
		if (kind.kind.value !== null || (await known())) {
			if (kind.kind.value !== BrokerWorkspace.name) throw new Error("broker workspace has an unexpected kind");
			const workspace = await root.get(Workspace, { workspace: entry.workspace });
			const info = workspace.info.value;
			if (
				info.workspace !== entry.workspace ||
				info.kind !== BrokerWorkspace.name ||
				info.parent !== entry.home ||
				!info.present ||
				!info.private
			)
				throw new Error("broker workspace was moved or is no longer private");
			const parent = await root.get(Workspace, { workspace: entry.home });
			if (!parent.removeWorkspace) throw new Error("broker workspace cleanup unavailable");
			await parent.removeWorkspace({ workspace: entry.workspace }, root);
			if (await known()) throw new Error("broker workspace cleanup unconfirmed");
		}
		const runner = await runtime.runner(root);
		if (!runner) throw new Error("broker worker cleanup unavailable");
		await runner.remove(sessionOf(entry.workspace), root);
	}, cleanupTimeout());
}

class Generation {
	readonly id = randomUUID();
	readonly #runtime: ServerRuntime;
	readonly #ledger: Ledger;
	readonly #publish: (rows: readonly Ownership[]) => void;
	readonly #cleaning = new Map<WorkspaceId, Promise<void>>();
	accepting = false;

	constructor(runtime: ServerRuntime, ledger: Ledger, publish: (rows: readonly Ownership[]) => void) {
		this.#runtime = runtime;
		this.#ledger = ledger;
		this.#publish = publish;
	}

	assertCurrent(entry: Ownership) {
		if (!this.accepting || entry.generation !== this.id) throw new Error("Steward broker generation unavailable");
	}

	async claim(entry: Ownership, ctx: Ctx<PiRoamPrincipal>) {
		this.assertCurrent(entry);
		const scope = await ctx.get(Workspace, { workspace: entry.workspace });
		const info = scope.info.value;
		if (
			info.workspace !== entry.workspace ||
			info.kind !== BrokerWorkspace.name ||
			info.parent !== entry.home ||
			!info.present ||
			!info.private ||
			info.showsThings
		)
			throw new Error("Steward broker scope not hidden");
		ctx.abortSignal?.throwIfAborted();
		this.assertCurrent(entry);
		this.#ledger.claim(entry);
		this.#publish(this.#ledger.rows());
	}

	verify(entry: Ownership) {
		this.assertCurrent(entry);
		const saved = this.#ledger.entry(entry.workspace);
		if (saved?.home !== entry.home || saved.generation !== entry.generation)
			throw new Error("Steward broker ownership unavailable");
	}

	clean(entry: Ownership, recovery = false) {
		if (!recovery && entry.generation !== this.id) throw new Error("Steward broker generation changed");
		const saved = this.#ledger.entry(entry.workspace);
		if (saved && (saved.home !== entry.home || saved.generation !== entry.generation))
			throw new Error("Steward broker ownership changed");
		const current = this.#cleaning.get(entry.workspace);
		if (current) return current;
		const pending = (async () => {
			await removeScope(entry, this.#runtime);
			if (saved) this.#ledger.forget(saved);
			this.#publish(this.#ledger.rows());
		})();
		this.#cleaning.set(entry.workspace, pending);
		return pending.finally(() => this.#cleaning.delete(entry.workspace));
	}

	async sweep(stale: boolean, ctx?: Ctx<PiRoamPrincipal>) {
		const rows = this.#ledger
			.rows()
			.filter(({ generation }) => (stale ? generation !== this.id : generation === this.id));
		for (let offset = 0; offset < rows.length; offset += 8) {
			if (ctx?.abortSignal?.aborted) return;
			await Promise.all(
				rows.slice(offset, offset + 8).map(async (entry) => {
					try {
						await this.clean(entry, true);
					} catch (error) {
						// The host may already be closed on shutdown. Its rows remain
						// durable and will be fenced/reaped by the next generation.
						if (!stale && isChordError(error, "released")) return;
						reportError(
							`Steward: broker workspace ${entry.workspace} under ${entry.home} remains fenced`,
							error,
							BACKGROUND_CONTEXT,
						);
					}
				}),
			);
		}
	}
}

export function serveBrokerOwnership(host: FacetHost<PiRoamPrincipal>) {
	workspaceServer(host, BrokerWorkspace, {
		making: async ({ by }) => {
			if (by.kind !== "plugin" || by.plugin !== stewardPlugin.name)
				throw new Error("Steward broker scope is server-only");
			return {
				private: true,
				showsThings: false,
				things: [
					{ kind: AgentKind, name: "Agent", fixed: true, input: { model: null, location: { kind: "nowhere" } } },
				],
			};
		},
	});

	let state:
		| {
				wait(ctx: Ctx<PiRoamPrincipal>): Promise<Generation>;
				fence(session: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<void>;
		  }
		| undefined;
	const lifecycle = () => {
		if (!state) throw new Error("Steward broker ledger unavailable");
		return state;
	};
	host.serve(BrokerOwnership, () => ({
		ready: async (_args, ctx) => ({ generation: (await lifecycle().wait(ctx)).id }),
		claim: async (entry, ctx) => {
			const { wait, fence } = lifecycle();
			const owner = await wait(ctx);
			await owner.claim(entry, ctx);
			await fence(sessionOf(entry.workspace), ctx);
			owner.verify(entry);
			return null;
		},
		verify: async (entry, ctx) => {
			const { wait, fence } = lifecycle();
			const owner = await wait(ctx);
			await fence(sessionOf(entry.workspace), ctx);
			owner.verify(entry);
			return null;
		},
		clean: async (entry, ctx) => {
			await (await lifecycle().wait(ctx)).clean(entry);
			return null;
		},
	}));
	contribute(host, stewardPlugin.id("broker-ownership-lifecycle"), (part) => {
		const runtime = part.registry(ServerRuntime);
		const refused = part.writable<Readonly<Record<SessionId, ReturnType<typeof messages.message>>>>({});
		const composed = workerRefusals ? part.registry(workerRefusals) : undefined;
		const ready = part.writable<Generation | null>(null);
		const reason = messages.message("brokerPrivate");
		const publish = (rows: readonly Ownership[]) => {
			refused.set(Object.fromEntries(rows.map(({ workspace }) => [sessionOf(workspace), reason])));
		};
		if (workerRefusals) part.contribute(workerRefusals, refused);
		part.open(
			async () => {
				const ledger = new Ledger(runtime.value.dataDir);
				try {
					publish(ledger.rows());
				} finally {
					ledger.close();
				}
				const current = {
					wait: async (ctx: Ctx<PiRoamPrincipal>) => {
						const generation = await until(ready, (value) => value !== null, ctx);
						if (!generation?.accepting) throw new Error("Steward broker ledger unavailable");
						return generation;
					},
					fence: async (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => {
						if (!composed) return;
						await until(
							composed,
							(value) => value[session]?.namespace === reason.namespace && value[session]?.key === reason.key,
							ctx,
						);
					},
				};
				state = current;
				return current;
			},
			async (current) => {
				if (state === current) state = undefined;
			},
		);
		part.onLive(async (ctx) => {
			const native = runtime.value;
			// Reload may overlap the old facet. Never interpret another live
			// generation's rows as abandoned while it holds this data-dir lock.
			const key = createHash("sha256").update(native.dataDir).digest("hex").slice(0, 24);
			const lock = await processLock(`steward-broker-${key}`, ctx);
			let ledger: Ledger | undefined;
			let owner: Generation | undefined;
			try {
				ctx.abortSignal?.throwIfAborted();
				ledger = new Ledger(native.dataDir);
				publish(ledger.rows());
				owner = new Generation(native, ledger, publish);
				await owner.sweep(true, ctx);
				ctx.abortSignal?.throwIfAborted();
				owner.accepting = true;
				ready.set(owner);
				await untilAborted(ctx);
			} finally {
				try {
					if (owner) {
						owner.accepting = false;
						await owner.sweep(false);
					}
				} finally {
					ledger?.close();
					await lock.release();
				}
			}
		});
	});
}
