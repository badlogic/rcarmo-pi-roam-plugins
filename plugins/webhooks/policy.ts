// Pure helpers for `rcarmo.webhooks`: tokens, the request a script sees, prompts, previews and rate limits.

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	TOKEN_QUERY,
	WEBHOOK_PAYLOAD_PROMPT_MAX_CHARS,
	WEBHOOK_PREVIEW_MAX_CHARS,
	WEBHOOK_PROMPT_MAX_CHARS,
	type WebhookMethod,
} from "./contract.ts";

/** A fresh webhook token: 32 random bytes, base64url. */
export function createWebhookToken(): string {
	return randomBytes(32).toString("base64url");
}

/** Constant-time token comparison (unequal lengths fail without comparing). */
export function tokensMatch(expected: Uint8Array, provided: string): boolean {
	const given = Buffer.from(provided, "utf8");
	if (expected.byteLength === 0 || given.byteLength !== expected.byteLength) return false;
	return timingSafeEqual(Buffer.from(expected), given);
}

/**
 * The token a request carries: `Authorization: Bearer <token>`, else the `token` query parameter (a bookmarklet's
 * form). `undefined` when it carries none.
 */
export function requestToken(headers: Headers, query: URLSearchParams): string | undefined {
	const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization")?.trim() ?? "")?.[1]?.trim();
	if (bearer) return bearer;
	const fromQuery = query.get(TOKEN_QUERY)?.trim();
	return fromQuery ? fromQuery : undefined;
}

/** The request as a script sees it: the token and credentials left out. */
export type ScriptRequest = {
	readonly method: WebhookMethod;
	readonly path: string;
	readonly query: Record<string, string>;
	readonly headers: Record<string, string>;
	readonly body: string;
	readonly json: unknown;
	readonly webhook: { readonly id: string; readonly name: string };
	readonly receivedAt: string;
};

/** Headers a script never sees: they carry credentials. */
const HIDDEN_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

/** Builds what a script sees of a request. */
export function scriptRequest(input: {
	readonly method: WebhookMethod;
	readonly path: string;
	readonly query: URLSearchParams;
	readonly headers: Iterable<readonly [string, string]>;
	readonly body: string;
	readonly webhook: { readonly id: string; readonly name: string };
	readonly receivedAtMs: number;
}): ScriptRequest {
	const query: Record<string, string> = {};
	for (const [name, value] of input.query) if (name !== TOKEN_QUERY && !(name in query)) query[name] = value;
	const headers: Record<string, string> = {};
	for (const [name, value] of input.headers) {
		const key = name.toLowerCase();
		if (!HIDDEN_HEADERS.has(key)) headers[key] = value;
	}
	let json: unknown = null;
	if (input.body.trim() !== "") {
		try {
			json = JSON.parse(input.body);
		} catch {
			json = null;
		}
	}
	return {
		method: input.method,
		path: input.path,
		query,
		headers,
		body: input.body,
		json,
		webhook: input.webhook,
		receivedAt: new Date(input.receivedAtMs).toISOString(),
	};
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return max <= 1 ? "" : `${text.slice(0, max - 1)}…`;
}

/** The prompt of a webhook without a script: what arrived, framed. */
export function defaultPrompt(request: ScriptRequest): string {
	const lines = [`Webhook "${request.webhook.name}" received a ${request.method} request.`];
	const query = Object.entries(request.query);
	if (query.length > 0) lines.push("", "Query parameters:", ...query.map(([name, value]) => `- ${name}: ${value}`));
	const body = request.body.trim();
	if (body !== "") lines.push("", "Payload:", truncate(body, WEBHOOK_PAYLOAD_PROMPT_MAX_CHARS));
	return truncate(lines.join("\n"), WEBHOOK_PROMPT_MAX_CHARS);
}

/** What a script's value means: a prompt to send, nothing to send, or a mistake. */
export type ScriptDecision =
	| { readonly kind: "prompt"; readonly prompt: string }
	| { readonly kind: "ignore" }
	| { readonly kind: "invalid"; readonly error: string };

/**
 * Reads a script's value: an object with a non-empty string `prompt` is sent, its other keys appended as JSON for
 * the model; `null`, `undefined` or an object without `prompt` sends nothing; anything else is a mistake.
 */
export function decideScriptValue(value: unknown): ScriptDecision {
	if (value === null || value === undefined) return { kind: "ignore" };
	if (typeof value !== "object" || Array.isArray(value))
		return { kind: "invalid", error: "The script must return an object with a `prompt` string, or null." };
	const { prompt, ...rest } = value as Record<string, unknown>;
	if (prompt === undefined || prompt === null || prompt === "") return { kind: "ignore" };
	if (typeof prompt !== "string") return { kind: "invalid", error: "The script's `prompt` must be a string." };
	const data = Object.keys(rest).length === 0 ? "" : JSON.stringify(rest, null, 2);
	const whole = data === "" ? prompt : `${prompt}\n\nWebhook data:\n\`\`\`json\n${data}\n\`\`\``;
	// Never cut JSON short: a prompt with its data past the limit is refused whole.
	if (whole.length > WEBHOOK_PROMPT_MAX_CHARS) {
		return {
			kind: "invalid",
			error: `The script's prompt and data are ${whole.length} characters; at most ${WEBHOOK_PROMPT_MAX_CHARS}.`,
		};
	}
	return { kind: "prompt", prompt: whole };
}

/** A single-line preview of a request for the history. */
export function payloadPreview(method: WebhookMethod, body: string, query: Record<string, string>): string {
	const collapsed = body.replace(/\s+/g, " ").trim();
	if (collapsed !== "") return truncate(collapsed, WEBHOOK_PREVIEW_MAX_CHARS);
	if (method === "GET") {
		const search = new URLSearchParams(query).toString();
		return truncate(search, WEBHOOK_PREVIEW_MAX_CHARS);
	}
	return "";
}

/** A delivery's idempotency key from its headers, trimmed and bounded. */
export function deliveryId(headers: Headers): string | undefined {
	const value = (headers.get("x-pi-delivery-id") ?? headers.get("idempotency-key"))?.trim();
	return value ? value.slice(0, 200) : undefined;
}

/** A sliding one-minute window per key: `take` answers whether one more request fits under `perMinute`. */
export class MinuteWindow {
	readonly #hits = new Map<string, number[]>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	take(key: string, perMinute: number): boolean {
		if (perMinute <= 0) return true;
		const now = this.#now();
		const kept = (this.#hits.get(key) ?? []).filter((at) => now - at < 60_000);
		if (kept.length >= perMinute) {
			this.#hits.set(key, kept);
			return false;
		}
		kept.push(now);
		this.#hits.set(key, kept);
		this.#sweep(now);
		return true;
	}

	/** Whether `key` already used `perMinute` requests in the last minute (nothing is taken). */
	full(key: string, perMinute: number): boolean {
		const now = this.#now();
		return (this.#hits.get(key) ?? []).filter((at) => now - at < 60_000).length >= perMinute;
	}

	/** Seconds until `key` is under `perMinute` again (at least 1): a 429's `Retry-After`. */
	retryAfter(key: string, perMinute: number): number {
		const now = this.#now();
		const kept = (this.#hits.get(key) ?? []).filter((at) => now - at < 60_000);
		const freeing = kept[Math.max(0, kept.length - Math.max(1, perMinute))];
		return freeing === undefined ? 1 : Math.max(1, Math.ceil((freeing + 60_000 - now) / 1_000));
	}

	/** Counts one request for `key`, unconditionally. */
	note(key: string): void {
		const now = this.#now();
		const kept = (this.#hits.get(key) ?? []).filter((at) => now - at < 60_000);
		kept.push(now);
		this.#hits.set(key, kept);
		this.#sweep(now);
	}

	forget(key: string): void {
		this.#hits.delete(key);
	}

	/** Keys seen at most `MAX_KEYS` at a time: past it, keys with no request in the last minute go. */
	#sweep(now: number): void {
		if (this.#hits.size <= MAX_KEYS) return;
		for (const [key, hits] of this.#hits) if (hits.every((at) => now - at >= 60_000)) this.#hits.delete(key);
	}
}

/** How many keys a window keeps before it sweeps stale ones. */
const MAX_KEYS = 10_000;

/** Runs work one at a time per key, in arrival order; a failure doesn't stop the next. */
export class KeyedQueue {
	readonly #tails = new Map<string, Promise<void>>();

	run<T>(key: string, work: () => Promise<T>): Promise<T> {
		const before = this.#tails.get(key) ?? Promise.resolve();
		const result = before.then(work);
		const tail = result.then(
			() => undefined,
			() => undefined,
		);
		this.#tails.set(key, tail);
		void tail.then(() => {
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		});
		return result;
	}

	/** How many keys have work queued or running. */
	get size(): number {
		return this.#tails.size;
	}
}
