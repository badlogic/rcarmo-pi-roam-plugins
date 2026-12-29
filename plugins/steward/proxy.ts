// Server-side request proxy core: pure logic shared by the server facet and
// unit tests. Upstream credentials exist only inside the server facet; the
// session worker sends a request (model, context, options) and polls for
// stream events. Nothing in this module ever carries auth material toward
// the worker: options are allowlisted (apiKey/headers/env/callbacks are
// dropped), events are snapshotted and secret-redacted, and errors are
// scrubbed before they cross.

export const MAX_CONTEXT_BYTES = 32 * 1024 * 1024;
export const MAX_OPTIONS_BYTES = 64 * 1024;
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
export const MAX_ACTIVE_REQUESTS = 32;
export const MAX_ACTIVE_PER_SESSION = 4;
export const REQUEST_IDLE_TIMEOUT_MS = 10 * 60_000;
export const REQUEST_MAX_MS = 30 * 60_000;
export const DONE_RETENTION_MS = 60_000;
export const POLL_WAIT_MS = 25_000;
export const MAX_POLL_EVENTS = 64;

/** Option fields a worker may pass through to the upstream request code. */
const OPTION_ALLOWLIST = new Set([
	"temperature",
	"maxTokens",
	"transport",
	"cacheRetention",
	"sessionId",
	"disableContinuation",
	"websocketConnectTimeoutMs",
	"timeoutMs",
	"maxRetries",
	"maxRetryDelayMs",
	"toolChoice",
	"reasoning",
	"thinkingBudgets",
	"samplingParams",
	"metadata",
	"identity",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Allowlisted, JSON-safe copy of worker-supplied stream options. Credentials
 * (`apiKey`, `headers`, `env`), callbacks (`onPayload`, `onResponse`,
 * `onProviderStreamEvent`, `signal`) and anything unknown are dropped, so a
 * worker can neither inject auth nor observe the upstream exchange.
 */
export function sanitizeOptions(input: unknown): Record<string, unknown> {
	if (!isPlainRecord(input)) return {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (!OPTION_ALLOWLIST.has(key) || value === undefined) continue;
		try {
			out[key] = JSON.parse(JSON.stringify(value)) as unknown;
		} catch {
			// Non-JSON option values are dropped, never forwarded.
		}
	}
	if (JSON.stringify(out).length > MAX_OPTIONS_BYTES) return {};
	return out;
}

/** Byte size of a JSON value, or -1 when it is not JSON-serializable. */
export function jsonBytes(value: unknown): number {
	try {
		const text = JSON.stringify(value);
		return text === undefined ? -1 : new TextEncoder().encode(text).length;
	} catch {
		return -1;
	}
}

/** Deep JSON snapshot; pi-ai events carry a live `partial` that mutates. */
export function snapshotJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

const SECRET_KEY = /api[-_]?key|authorization|token|secret|password|credential/i;

/** Recursively strips credential-shaped keys (model definitions, payloads). */
export function stripSecretKeys<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => stripSecretKeys(item)) as T;
	if (!isPlainRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		if (key === "headers" || key === "env" || SECRET_KEY.test(key)) continue;
		out[key] = stripSecretKeys(item);
	}
	return out as T;
}

/** Replaces every known secret occurrence in text with `[redacted]`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("[redacted]");
	return out;
}

/** Secret strings inside an upstream auth object, for redaction only. */
export function secretsOfAuth(auth: unknown): string[] {
	if (!isPlainRecord(auth)) return [];
	const inner = isPlainRecord(auth.auth) ? auth.auth : {};
	const values: unknown[] = [
		inner.apiKey,
		...(isPlainRecord(inner.headers) ? Object.values(inner.headers) : []),
		...(isPlainRecord(auth.env) ? Object.values(auth.env) : []),
	];
	return values.filter((value): value is string => typeof value === "string" && value.length >= 4);
}

/**
 * Redacts an event's error message (the only free-text field upstream errors
 * control) and returns a snapshot safe to send to the worker.
 */
export function sanitizeEvent(event: unknown, secrets: readonly string[]): unknown {
	const snap = snapshotJson(event) as Record<string, unknown>;
	const error = isPlainRecord(snap.error) ? snap.error : undefined;
	if (error && typeof error.errorMessage === "string") error.errorMessage = redactSecrets(error.errorMessage, secrets);
	const partial = isPlainRecord(snap.partial) ? snap.partial : undefined;
	if (partial && typeof partial.errorMessage === "string")
		partial.errorMessage = redactSecrets(partial.errorMessage, secrets);
	const message = isPlainRecord(snap.message) ? snap.message : undefined;
	if (message && typeof message.errorMessage === "string")
		message.errorMessage = redactSecrets(message.errorMessage, secrets);
	return snap;
}

export type ProxyRequest = {
	readonly id: string;
	readonly meta: string;
	readonly session: string;
	readonly controller: AbortController;
	events: unknown[];
	/** Absolute index of events[0]; drained events are dropped. */
	baseCursor: number;
	bufferedBytes: number;
	done: boolean;
	createdAt: number;
	lastEventAt: number;
	doneAt: number;
	waiters: Set<() => void>;
};

/**
 * Bounded in-memory store of in-flight proxied requests. Events are pulled
 * from the upstream stream only while the buffer is below its cap
 * (backpressure), long-poll waiters wake on each event, and finished
 * requests are retained briefly so the worker can drain the tail.
 */
export class ProxyStore {
	readonly #requests = new Map<string, ProxyRequest>();

	get size(): number {
		return this.#requests.size;
	}

	activeFor(session: string): number {
		let count = 0;
		for (const request of this.#requests.values()) if (!request.done && request.session === session) count++;
		return count;
	}

	activeTotal(): number {
		let count = 0;
		for (const request of this.#requests.values()) if (!request.done) count++;
		return count;
	}

	create(id: string, meta: string, session: string, now = Date.now()): ProxyRequest {
		const request: ProxyRequest = {
			id,
			meta,
			session,
			controller: new AbortController(),
			events: [],
			baseCursor: 0,
			bufferedBytes: 0,
			done: false,
			createdAt: now,
			lastEventAt: now,
			doneAt: 0,
			waiters: new Set(),
		};
		this.#requests.set(id, request);
		return request;
	}

	/** The request only for its owning steward + session; otherwise undefined. */
	get(id: string, meta: string, session: string): ProxyRequest | undefined {
		const request = this.#requests.get(id);
		return request && request.meta === meta && request.session === session ? request : undefined;
	}

	push(request: ProxyRequest, event: unknown): void {
		request.events.push(event);
		request.bufferedBytes += Math.max(0, jsonBytes(event));
		request.lastEventAt = Date.now();
		this.#wake(request);
	}

	finish(request: ProxyRequest): void {
		if (request.done) return;
		request.done = true;
		request.doneAt = Date.now();
		this.#wake(request);
	}

	/** Events from `cursor`, waiting up to `waitMs` for at least one. */
	async poll(
		request: ProxyRequest,
		cursor: number,
		waitMs = POLL_WAIT_MS,
	): Promise<{ events: unknown[]; nextCursor: number; done: boolean }> {
		const deadline = Date.now() + waitMs;
		while (request.baseCursor + request.events.length <= cursor && !request.done) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					request.waiters.delete(wake);
					resolve();
				}, remaining);
				const wake = () => {
					clearTimeout(timer);
					resolve();
				};
				request.waiters.add(wake);
			});
		}
		const from = Math.max(0, cursor - request.baseCursor);
		const events = request.events.slice(from, from + MAX_POLL_EVENTS);
		// Drained events leave the buffer; the cursor still counts them.
		if (events.length > 0) {
			request.events.splice(0, from + events.length);
			request.baseCursor = cursor + events.length;
			request.bufferedBytes = Math.max(
				0,
				request.bufferedBytes - events.reduce<number>((sum, event) => sum + Math.max(0, jsonBytes(event)), 0),
			);
			this.#wake(request);
		}
		return {
			events,
			nextCursor: cursor + events.length,
			done: request.done && request.events.length === 0,
		};
	}

	/** True while the pump should pause pulling upstream events. */
	shouldPause(request: ProxyRequest): boolean {
		return request.bufferedBytes >= MAX_BUFFERED_BYTES && !request.done;
	}

	async waitForDrain(request: ProxyRequest, waitMs = 1_000): Promise<void> {
		if (!this.shouldPause(request)) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, waitMs);
			const wake = () => {
				clearTimeout(timer);
				resolve();
			};
			request.waiters.add(wake);
		});
	}

	/** Aborts and forgets expired/idle/overlong requests; returns their ids. */
	sweep(now = Date.now()): string[] {
		const dropped: string[] = [];
		for (const request of this.#requests.values()) {
			const expired = request.done && now - request.doneAt > DONE_RETENTION_MS;
			const idle = !request.done && now - request.lastEventAt > REQUEST_IDLE_TIMEOUT_MS;
			const overlong = !request.done && now - request.createdAt > REQUEST_MAX_MS;
			if (!expired && !idle && !overlong) continue;
			if (!request.done) request.controller.abort();
			this.finish(request);
			this.#requests.delete(request.id);
			dropped.push(request.id);
		}
		return dropped;
	}

	#wake(request: ProxyRequest): void {
		const waiters = [...request.waiters];
		request.waiters.clear();
		for (const wake of waiters) wake();
	}
}
