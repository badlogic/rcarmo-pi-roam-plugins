import { once } from "node:events";
import { createConnection } from "node:net";
// Disposable broker proof. Payload and response remain in this worker's memory;
// only a random request id is stored by Durable. This is not yet a production
// streaming interface and must not be used by StewardProxy.
import {
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	type JsonValue,
	type PiRoamPrincipal,
	type RegistryValue,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { defineExtension, defineTask, type TaskId, type TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { StewardBroker } from "./broker.contract.ts";
import { LocalFrames, MAX_LOCAL_REQUEST_BYTES } from "./broker.local-wire.ts";
import { verifiedFetchApi } from "./fetch-observer.ts";
import { stewardPlugin } from "./plugin.ts";
import { jsonBytes, MAX_CONTEXT_BYTES, sanitizeOptions, secretsOfAuth } from "./proxy.ts";

type Pending = {
	provider: string;
	model: string;
	context: TranscriptContext;
	options?: Record<string, unknown>;
	allowFetch?: boolean;
	response?: JsonValue;
	failed?: "not-offered" | "runtime-failed";
	stream?: {
		events: { value: { event: JsonValue } | { secrets: string[] } | { endpoint: string }; bytes: number }[];
		done: boolean;
		bytes: number;
		task?: TaskId;
		expires?: ReturnType<typeof setTimeout>;
	};
};

export function serveBroker(host: FacetHost<PiRoamPrincipal>, _self: FacetSelf) {
	const pending = new Map<string, Pending>();
	const Task = defineTask<{ id: string }, { phase: "run" }, null>({
		name: stewardPlugin.id("broker-proof-task"),
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, ctx) => {
				const request = pending.get(task.input.id);
				if (request) {
					try {
						let model = runtime.models.getModel(request.provider, request.model);
						const until = Date.now() + 5_000;
						while (!model && Date.now() < until && !ctx.abortSignal?.aborted) {
							await new Promise((resolve) => setTimeout(resolve, 25));
							model = runtime.models.getModel(request.provider, request.model);
						}
						if (!model || model.provider !== request.provider || model.id !== request.model) {
							request.failed = "not-offered";
							return runtime.commit(
								() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
								ctx,
							);
						}
						if (request.stream) {
							const stream = request.stream;
							const enqueue = (value: { event: JsonValue } | { secrets: string[] } | { endpoint: string }) => {
								const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
								if (stream.events.length >= 512 || stream.bytes + bytes > 1_000_000)
									throw new Error("buffer limit");
								stream.events.push({ value, bytes });
								stream.bytes += bytes;
							};
							const seen = new Set<string>();
							const noteSecrets = (candidates: readonly string[]) => {
								const fresh = candidates.filter((value) => !seen.has(value));
								for (const value of fresh) seen.add(value);
								if (seen.size > 256 || [...seen].reduce((n, value) => n + value.length, 0) > 65536)
									throw new Error("secret limit");
								if (fresh.length) enqueue({ secrets: fresh });
							};
							const auth = await runtime.models
								.getAuth(model, { signal: ctx.abortSignal })
								.catch(() => undefined);
							ctx.abortSignal?.throwIfAborted();
							noteSecrets(secretsOfAuth(auth));
							for await (const event of runtime.models.streamSimple(model, request.context, {
								...request.options,
								signal: ctx.abortSignal,
								transformHeaders: (headers) => {
									noteSecrets(secretsOfAuth({ auth: { headers } }));
									return headers;
								},
								...(request.allowFetch && verifiedFetchApi(model.api)
									? {
											fetch: (
												input: Parameters<typeof globalThis.fetch>[0],
												init?: Parameters<typeof globalThis.fetch>[1],
											) => {
												const url = input instanceof Request ? input.url : String(input);
												const headers = new Headers(input instanceof Request ? input.headers : undefined);
												if (init?.headers)
													new Headers(init.headers).forEach((value, key) => {
														headers.set(key, value);
													});
												noteSecrets(
													secretsOfAuth({
														auth: { baseUrl: url, headers: Object.fromEntries(headers.entries()) },
													}),
												);
												if (url.length > 16_384 || stream.events.length >= 512)
													throw new Error("transport limit");
												enqueue({ endpoint: url });
												return globalThis.fetch(input, init);
											},
										}
									: {}),
							})) {
								// Proof transport is server-only and unprojected: never forward it to a caller worker.
								const raw = event.type === "error" ? { type: "error" } : event;
								const text = JSON.stringify(raw);
								enqueue({ event: JSON.parse(text) as JsonValue });
							}
						} else {
							request.response = (await runtime.models.completeSimple(model, request.context, {
								signal: ctx.abortSignal,
							})) as unknown as JsonValue;
						}
					} catch {
						request.failed = "runtime-failed";
					} finally {
						if (request.stream) request.stream.done = true;
					}
				}
				return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			},
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	let source: RegistryValue<OpenHarness | undefined> | undefined;
	contribute(host, stewardPlugin.id("broker-proof"), (part) => {
		const harness = part.registry(SessionHarness);
		part.contribute(HarnessPlugins, [
			defineExtension({ name: stewardPlugin.id("broker-proof-extension"), tasks: [Task] }),
		]);
		part.open(
			async () => {
				source = harness;
				return harness;
			},
			async (value) => {
				if (source === value) source = undefined;
			},
		);
	});
	const perform = async (
		{ provider, model, context }: { provider: string; model: string; context: unknown },
		ctx: Context,
	) => {
		if (
			pending.size >= 4 ||
			jsonBytes(context) < 0 ||
			jsonBytes(context) > MAX_CONTEXT_BYTES ||
			!context ||
			typeof context !== "object" ||
			!("messages" in context) ||
			!Array.isArray(context.messages)
		)
			throw new Error("broker request refused");
		if (!source) throw new Error("broker not ready");
		const open = await until(source, (value) => value !== undefined && !value.closing, ctx);
		if (!open) throw new Error("broker not ready");
		await open.ready(ctx);
		const id = crypto.randomUUID();
		const req: Pending = { provider, model, context: context as unknown as TranscriptContext };
		pending.set(id, req);
		let taskId: TaskId | undefined;
		try {
			const root = await open.durable.root(ctx);
			const task = await root.commit(
				(tx) =>
					tx.createTask(
						Task,
						{ id },
						{ ownership: { kind: "conversation" }, background: true, abandonOnRestart: true },
					),
				ctx,
			);
			taskId = task;
			const settled = await open.durable.waitForTask(task, ctx);
			if (settled.state.outcome.status !== "completed" || req.failed || !req.response)
				throw new Error(`broker request failed: ${req.failed ?? settled.state.outcome.status}`);
			return { response: req.response, taskInput: settled.input };
		} finally {
			pending.delete(id);
			if (taskId) await open.durable.abortTask(taskId, BACKGROUND_CONTEXT).catch(() => {});
		}
	};
	const startStream = async (
		{
			provider,
			model,
			context,
			options,
			allowFetch,
		}: { provider: string; model: string; context: unknown; options?: unknown; allowFetch?: boolean },
		ctx: Context,
	) => {
		if (
			pending.size >= 4 ||
			jsonBytes(context) < 0 ||
			jsonBytes(context) > MAX_CONTEXT_BYTES ||
			!context ||
			typeof context !== "object" ||
			!("messages" in context) ||
			!Array.isArray(context.messages) ||
			!source
		)
			throw new Error("broker request refused");
		const open = await until(source, (value) => value !== undefined && !value.closing, ctx);
		if (!open) throw new Error("broker not ready");
		await open.ready(ctx);
		const id = crypto.randomUUID();
		const stream: NonNullable<Pending["stream"]> = { events: [], done: false, bytes: 0 };
		pending.set(id, {
			provider,
			model,
			context: context as unknown as TranscriptContext,
			options: sanitizeOptions(options),
			allowFetch: allowFetch === true,
			stream,
		});
		try {
			const root = await open.durable.root(ctx);
			stream.task = await root.commit(
				(tx) =>
					tx.createTask(
						Task,
						{ id },
						{ ownership: { kind: "conversation" }, background: true, abandonOnRestart: true },
					),
				ctx,
			);
			stream.expires = setTimeout(() => {
				pending.delete(id);
				if (stream.task) void open.durable.abortTask(stream.task, BACKGROUND_CONTEXT).catch(() => {});
			}, 30 * 60_000);
			stream.expires.unref?.();
			return { id };
		} catch (error) {
			pending.delete(id);
			throw error;
		}
	};
	host.serve(
		StewardBroker,
		() => ({
			localProof: async ({ path, challenge }, ctx) => {
				if (process.platform === "win32" || !path.startsWith("/") || challenge.length < 32)
					throw new Error("local broker unavailable");
				const socket = createConnection(path);
				const frames = new LocalFrames(socket, MAX_LOCAL_REQUEST_BYTES);
				const disconnected = new AbortController();
				socket.once("close", () => disconnected.abort());
				const signal = AbortSignal.any([disconnected.signal, ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
				const localCtx = withAbortSignal(signal, ctx);
				try {
					await once(socket, "connect", { signal });
					frames.write({ challenge });
					const input = await frames.next(signal);
					if (
						!input ||
						typeof input !== "object" ||
						!("provider" in input) ||
						!("model" in input) ||
						!("context" in input) ||
						typeof input.provider !== "string" ||
						typeof input.model !== "string"
					)
						throw new Error("invalid local request");
					const args = {
						provider: input.provider,
						model: input.model,
						context: input.context,
						options: "options" in input ? input.options : undefined,
						allowFetch: "allowFetch" in input && input.allowFetch === true,
					};
					if ("stream" in input && input.stream === true) {
						const { id } = await startStream(args, localCtx);
						const req = pending.get(id);
						const stream = req?.stream;
						if (!stream) throw new Error("local stream unavailable");
						try {
							for (;;) {
								signal.throwIfAborted();
								if (socket.destroyed) throw new Error("local socket closed");
								while (stream.events.length) {
									const frame = stream.events.shift()!;
									stream.bytes -= frame.bytes;
									if (!frames.write(frame.value)) await once(socket, "drain", { signal });
								}
								if (stream.done) {
									if (req.failed) throw new Error("local stream failed");
									break;
								}
								await new Promise((resolve) => setTimeout(resolve, 10));
							}
							const open = source?.value;
							if (!open || !stream.task) throw new Error("local stream unavailable");
							const settled = await open.durable.waitForTask(stream.task, localCtx);
							if (settled.state.outcome.status !== "completed") throw new Error("local stream failed");
							frames.write({ done: true });
						} finally {
							pending.delete(id);
							if (stream.expires) clearTimeout(stream.expires);
							const open = source?.value;
							if (stream.task && open) {
								const cleanup = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
								await open.durable.abortTask(stream.task, cleanup);
								await open.durable.waitForTask(stream.task, cleanup);
							}
						}
					} else {
						const result = await perform(args, localCtx);
						frames.write(result);
					}
					socket.end();
					return { ok: true };
				} finally {
					if (!socket.writableEnded) socket.destroy();
				}
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal?.kind === "server" ? allow({}) : deny("broker: server only")),
		},
	);
}
