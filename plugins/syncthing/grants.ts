// Agent access and pending agent operations for this Pi's managed daemon, persisted under
// Pi's data directory so a restart neither forgets a grant nor loses an approval in flight.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type Scope = "inspect" | "operate";
export type Grant = {
	readonly session: string;
	readonly scope: Scope;
	readonly granted: number;
	readonly until: number;
};
export type OperationStatus = "awaiting approval" | "applying" | "applied" | "refused" | "stale" | "failed";
export type StoredOperation = {
	readonly id: string;
	readonly session: string;
	readonly kind: "access" | "change" | "daemon" | "restore";
	/** The reviewed action, as the executor needs it. Never shown to other sessions. */
	readonly payload: unknown;
	readonly fingerprint: string;
	readonly summary: string;
	readonly created: number;
	readonly expires: number;
	request?: string;
	status: OperationStatus;
	detail?: string;
	settled?: number;
};
type File = { version: 1; grants: Grant[]; operations: StoredOperation[] };

const KEEP_SETTLED_MS = 24 * 60 * 60_000;
const MAX_OPERATIONS = 256;

export class AgentStore {
	private readonly file: string;
	private data: File | undefined;
	private tail: Promise<unknown> = Promise.resolve();
	constructor(dataDir: string) {
		this.file = join(dataDir, "rcarmo.syncthing-agents.json");
	}
	private async load(): Promise<File> {
		if (this.data) return this.data;
		try {
			const parsed = JSON.parse(await readFile(this.file, "utf8")) as File;
			this.data =
				parsed?.version === 1 && Array.isArray(parsed.grants) && Array.isArray(parsed.operations)
					? parsed
					: { version: 1, grants: [], operations: [] };
		} catch {
			this.data = { version: 1, grants: [], operations: [] };
		}
		return this.data;
	}
	private async persist(data: File) {
		const now = Date.now();
		data.grants = data.grants.filter((g) => g.until > now);
		data.operations = data.operations
			.filter((o) => !o.settled || o.settled + KEEP_SETTLED_MS > now)
			.slice(-MAX_OPERATIONS);
		await mkdir(dirname(this.file), { recursive: true });
		const temp = `${this.file}.${randomUUID()}`;
		await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
		await rename(temp, this.file);
	}
	/** Serialise reads and writes of the store file. */
	private locked<T>(fn: (data: File) => Promise<T> | T): Promise<T> {
		const result = this.tail.then(async () => fn(await this.load()));
		this.tail = result.catch(() => undefined);
		return result;
	}
	grant(session: string, now = Date.now()): Promise<Grant | undefined> {
		return this.locked((d) => d.grants.find((g) => g.session === session && g.until > now));
	}
	grants(): Promise<Grant[]> {
		const now = Date.now();
		return this.locked((d) => d.grants.filter((g) => g.until > now).map((g) => ({ ...g })));
	}
	setGrant(grant: Grant): Promise<void> {
		return this.locked(async (d) => {
			d.grants = [...d.grants.filter((g) => g.session !== grant.session), grant];
			await this.persist(d);
		});
	}
	revoke(session: string): Promise<boolean> {
		return this.locked(async (d) => {
			const before = d.grants.length;
			d.grants = d.grants.filter((g) => g.session !== session);
			if (d.grants.length !== before) await this.persist(d);
			return d.grants.length !== before;
		});
	}
	add(operation: Omit<StoredOperation, "id" | "status" | "created">): Promise<StoredOperation> {
		return this.locked(async (d) => {
			const open = d.operations.filter((o) => o.status === "awaiting approval" || o.status === "applying");
			if (open.length >= 32)
				throw new Error("Too many Syncthing changes await approval. Retry after the owner answers.");
			if (open.filter((o) => o.session === operation.session).length >= 8)
				throw new Error("This session already has several Syncthing changes awaiting approval.");
			const stored: StoredOperation = {
				...operation,
				id: randomUUID(),
				status: "awaiting approval",
				created: Date.now(),
			};
			d.operations.push(stored);
			await this.persist(d);
			return { ...stored };
		});
	}
	operation(id: string): Promise<StoredOperation | undefined> {
		return this.locked((d) => {
			const found = d.operations.find((o) => o.id === id);
			return found ? { ...found } : undefined;
		});
	}
	recent(): Promise<StoredOperation[]> {
		return this.locked((d) =>
			d.operations
				.slice(-50)
				.reverse()
				.map((o) => ({ ...o })),
		);
	}
	pending(): Promise<StoredOperation[]> {
		return this.locked((d) => d.operations.filter((o) => o.status === "awaiting approval").map((o) => ({ ...o })));
	}
	/** Move an operation from one state to another once. Answers false if it already moved. */
	transition(
		id: string,
		from: OperationStatus,
		to: OperationStatus,
		extra: { request?: string; detail?: string } = {},
	): Promise<boolean> {
		return this.locked(async (d) => {
			const found = d.operations.find((o) => o.id === id);
			if (!found || found.status !== from) return false;
			found.status = to;
			if (extra.request) found.request = extra.request;
			if (extra.detail) found.detail = extra.detail;
			if (to !== "awaiting approval" && to !== "applying") found.settled = Date.now();
			await this.persist(d);
			return true;
		});
	}
	setRequest(id: string, request: string): Promise<void> {
		return this.locked(async (d) => {
			const found = d.operations.find((o) => o.id === id);
			if (found && !found.request) {
				found.request = request;
				await this.persist(d);
			}
		});
	}
}
