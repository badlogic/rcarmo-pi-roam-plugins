import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	type PiRoamPrincipal,
	type SessionId,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { builtInKindOf, ModelProvider, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { Gives, OneThing, OwnerAccess, SessionAccess, ThingRecords, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { fetchCodexSubscriptionUsage } from "../adapters.ts";
import {
	type SubscriptionAccount,
	type SubscriptionScope,
	Subscriptions,
	SubscriptionsWorkerReader,
} from "../contract.ts";
import facet, { resolveScopedAccounts } from "../server.ts";

const direct = "direct" as ProviderId;
const codex = "codex" as ProviderId;
const mistral = "mistral" as ProviderId;
const work = "work" as SessionId;
const home = "home" as SessionId;
const types = new Map([
	[direct, "openai"],
	[codex, "openai-codex"],
	["key", "openrouter"],
	[mistral, "mistral"],
	["radius", "radius"],
]);
const rows = [...types].map(([thing, type]) => ({
	thing,
	name: thing,
	kind: thing === "radius" ? "pi.radius.models" : `pi.providers.${type}`,
	implements: ModelProvider.name,
}));

// Stand in for the actual server contracts. Keep the listed rows deliberately wider than the live Use grants.
function providers() {
	const calls: string[] = [];
	const grants = new Map<string, string[]>([
		[work, [direct]],
		[home, [codex]],
	]);
	const state = {
		method: "oauth",
		status: "signedIn",
		source: "stored",
		where: "file",
		expires: Date.now() + 120000,
		access: "fake-access",
		accountId: "test-account",
		refresh: () => {},
		multiple: false,
	};
	const server = {
		...BACKGROUND_CONTEXT,
		get: async (
			contract: unknown,
			{ thing, workspace, agents }: { thing: string; workspace: string; agents: string },
		) => {
			if (contract === SessionModels) {
				calls.push(`scope:${workspace}:${agents}`);
				if (!grants.has(workspace)) throw new Error("Unavailable");
				return {
					complete: constant(true),
					providers: {
						get value() {
							return grants.get(workspace);
						},
					},
					listed: constant({ rows: rows.map((r) => ({ provider: r.thing, name: r.name })) }),
				};
			}
			if (contract === Things)
				return {
					kindOf: async ({ thing }: { thing: string }) => {
						calls.push(`kind:${thing}`);
						return rows.find((r) => r.thing === thing)?.kind;
					},
				};
			if (contract === OneThing) return { thing: constant("radius-account") };
			if (contract === ThingRecords)
				return {
					records: {
						ofThing: {
							page: async ({ thing }: { thing: string }) => {
								calls.push(`records:${thing}`);
								if (thing === "key") return { items: [] };
								return { items: state.multiple ? [{ token: "a" }, { token: "b" }] : [{ token: "a" }] };
							},
						},
					},
				};
			if (contract === Secrets)
				return {
					get: async ({ thing }: { thing: string }) => {
						calls.push(`vault:${thing}`);
						return new TextEncoder().encode(
							JSON.stringify({
								type: "oauth",
								access: state.access,
								expires: state.expires,
								accountId: state.accountId,
							}),
						);
					},
				};
			const providerType = types.get(thing);
			if (providerType && contract === builtInKindOf(providerType)?.contract) {
				calls.push(`metadata:${thing}`);
				return {
					info:
						state.method === "missing"
							? undefined
							: constant({ providerType, method: state.method, status: state.status }),
					get source() {
						return state.source === "missing" ? undefined : constant({ kind: state.source, where: state.where });
					},
					authorize: async () => {
						calls.push(`authorize:${thing}`);
						state.refresh();
						return { auth: { apiKey: "configured-key" } };
					},
				};
			}
			throw new Error("Unexpected server contract");
		},
	} as unknown as Ctx<PiRoamPrincipal>;
	return { calls, server, state, grants };
}

async function resolveSessionAccounts(server: Ctx<PiRoamPrincipal>, workspace: SessionId, provider?: ProviderId) {
	const scope = { workspace, agents: "own" } as const;
	const models = await server.get(SessionModels, scope);
	return resolveScopedAccounts(server, scope, models, (id) => models.providers.value.includes(id), provider);
}

it("classifies stored OAuth using both public fields before inspecting any OpenAI or Codex secret", async () => {
	for (const id of [direct, codex]) {
		for (const settings of [
			{ source: "config-value", where: "file" },
			{ source: "config-value", where: "app" },
			{ source: "none" },
			{ source: "missing" },
			{ method: "missing" },
			{ method: "api_key" },
		]) {
			const { calls, server, state, grants } = providers();
			grants.set(work, [direct, codex]);
			Object.assign(state, settings);
			assert.deepEqual(await resolveSessionAccounts(server, work, id), []);
			assert.deepEqual(calls, ["scope:work:own", `kind:${id}`, `metadata:${id}`]);
		}
	}
});

it("returns direct OAuth status only; a targeted read never opens the vault or refreshes Codex", async () => {
	const { calls, server, state } = providers();
	for (const status of ["signedIn", "signInAgain"]) {
		state.status = status;
		assert.deepEqual(await resolveSessionAccounts(server, work, direct), [
			{ providerId: direct, thingKind: "pi.providers.openai", accountName: direct, provider: "openai", status },
		]);
	}
	assert.deepEqual(
		calls.filter((c) => !c.startsWith("scope:")),
		["kind:direct", "metadata:direct", "kind:direct", "metadata:direct"],
	);
});

it("uses only fresh persisted Codex auth and its matching account after refresh", async () => {
	const { calls, server, state } = providers();
	state.expires = 1;
	assert.deepEqual(await resolveSessionAccounts(server, home), []);
	assert.ok(calls.includes("authorize:codex"));
	state.refresh = () => {
		state.expires = Date.now() + 120000;
		state.access = "rotated";
		state.accountId = "rotated-id";
	};
	const [account] = await resolveSessionAccounts(server, home);
	assert.ok(account && account.provider === "openai-codex");
	assert.equal(account.token, "rotated");
	assert.equal(account.accountId, "rotated-id");
	state.multiple = true;
	assert.deepEqual(await resolveSessionAccounts(server, home), []);
	state.multiple = false;
	state.expires = 1;
	state.refresh = () => {
		state.source = "config-value";
		state.expires = Date.now() + 120000;
	};
	calls.length = 0;
	assert.deepEqual(await resolveSessionAccounts(server, home), []);
	assert.equal(calls.filter((c) => c === "vault:codex").length, 1);
	const claim = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "other" } }),
	).toString("base64url");
	let requests = 0;
	await assert.rejects(
		fetchCodexSubscriptionUsage(
			`h.${claim}.sig`,
			async () => {
				requests++;
				return new Response();
			},
			"old",
		),
		/account changed/,
	);
	assert.equal(requests, 0);
});

it("retains key-based adapters and resolves the singleton Radius account only with model Use", async () => {
	const { server, state, grants, calls } = providers();
	state.source = "config-value";
	grants.set(work, ["key", "radius"]);
	const [key, radius] = await resolveSessionAccounts(server, work);
	assert.ok(key && key.provider === "openrouter" && key.token === "configured-key");
	assert.ok(radius && radius.provider === "radius" && radius.token === "fake-access");
	assert.deepEqual(
		calls.filter((c) => c.startsWith("vault")),
		["vault:radius-account"],
	);
});

it("only gets a Mistral inference API key for a session granted Use", async () => {
	const { calls, server, grants, state } = providers();
	assert.deepEqual(await resolveSessionAccounts(server, work, mistral), []);
	assert.ok(!calls.includes(`metadata:${mistral}`));
	grants.set(work, [mistral]);
	assert.deepEqual(await resolveSessionAccounts(server, work, mistral), [], "never uses an OAuth token");
	assert.ok(!calls.some((entry) => entry.startsWith("authorize:") || entry.startsWith("vault:")));
	state.method = "api_key";
	const [account] = await resolveSessionAccounts(server, work, mistral);
	assert.ok(account && account.provider === "mistral");
	assert.equal(account.token, "configured-key");
	assert.ok(!calls.some((entry) => entry.startsWith("vault:")));
	state.refresh = () => {
		throw new Error("This key requires a model binding");
	};
	assert.deepEqual(await resolveSessionAccounts(server, work, mistral), []);
	assert.ok(!calls.some((entry) => entry.startsWith("vault:")));
	state.refresh = () => grants.set(work, []);
	assert.deepEqual(await resolveSessionAccounts(server, work, mistral), []);
});

function workerReader(server: Ctx<PiRoamPrincipal>) {
	type Reader = {
		list: (
			args: { refresh: boolean; providerId?: ProviderId },
			ctx: unknown,
		) => Promise<{ accounts: SubscriptionAccount[] }>;
	};
	type Admission = { kind: string; value?: { session: string } };
	type Factory = (params: object, principal: object, admitted: object, self: object) => Reader;
	type Options = { admit: (params: object, principal: object) => { value: Admission } };
	let factory!: Factory;
	let options!: Options;
	const host = {
		serve(contract: unknown, make: Factory, policy: Options) {
			if (contract === SubscriptionsWorkerReader) {
				factory = make;
				options = policy;
			}
		},
	};
	facet.setup(
		host as unknown as Parameters<typeof facet.setup>[0],
		{ contribute: () => {} } as unknown as Parameters<typeof facet.setup>[1],
	);
	for (const kind of ["server", "person"]) assert.equal(options.admit({}, { kind }).value.kind, "deny");
	function reader(session: string) {
		const principal = { kind: "worker", session };
		const admission = options.admit({}, principal).value;
		assert.deepEqual(admission, { kind: "allow", value: { session } });
		const runtime = { host: { root: async (fn: (ctx: unknown) => Promise<unknown>) => fn(server) } };
		const service = factory({}, principal, admission.value!, { registry: () => ({ value: runtime }) });
		return async (providerId?: ProviderId) =>
			(await service.list({ refresh: true, ...(providerId ? { providerId } : {}) }, BACKGROUND_CONTEXT)).accounts;
	}
	return reader;
}

it("binds the worker reader to its authenticated session and filters before metadata, credentials and usage", async (t) => {
	const { server, calls, grants } = providers();
	let requests = 0;
	t.mock.method(globalThis, "fetch", async () => {
		requests++;
		return Response.json({ plan_type: "pro" });
	});
	const reader = workerReader(server);
	const one = reader(work),
		two = reader(home);
	assert.deepEqual(await one(codex), []);
	assert.deepEqual(await reader("missing")(), []);
	assert.deepEqual(calls, ["scope:work:own", "scope:missing:own"]);
	assert.deepEqual(
		(await one()).map((a) => a.providerId),
		[direct],
	);
	assert.equal(requests, 0);
	assert.ok(!calls.some((c) => /codex|vault|authorize/.test(c)));
	const accounts = await two();
	assert.deepEqual(
		accounts.map((a) => [a.providerId, a.usage?.plan]),
		[[codex, "pro"]],
	);
	assert.doesNotMatch(JSON.stringify(accounts), /fake-access|test-account/);
	assert.equal(requests, 1);
	calls.length = 0;
	grants.set(home, []);
	assert.deepEqual(await two(), []);
	assert.deepEqual(calls, ["scope:home:own"]);
	assert.equal(requests, 1);
});

it("drops a ready status row when its Use grant is revoked during another provider's fetch", async (t) => {
	const { server, grants, calls } = providers();
	grants.set(work, [direct, codex]);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	t.mock.method(globalThis, "fetch", async () => {
		started.resolve();
		await release.promise;
		return Response.json({ plan_type: "pro" });
	});
	const pending = workerReader(server)(work)();
	await started.promise;
	grants.set(work, [codex]);
	release.resolve();
	assert.deepEqual(
		(await pending).map((a) => a.providerId),
		[codex],
	);
	// Initial read and Codex's credential recheck only; final scope checking cannot open the vault.
	assert.deepEqual(
		calls.filter((c) => c.startsWith("vault:")),
		["vault:codex", "vault:codex"],
	);
});

function ownerReader(server: Ctx<PiRoamPrincipal>) {
	type Reader = {
		list: (
			args: { refresh?: boolean; providerId?: ProviderId },
			ctx: unknown,
		) => Promise<{ accounts: SubscriptionAccount[] }>;
	};
	type Factory = (scope: SubscriptionScope, principal: object, admitted: object, self: object) => Reader;
	type Options = { admit: (scope: SubscriptionScope, principal: object, self: object) => { value: { kind: string } } };
	let factory!: Factory;
	let options!: Options;
	facet.setup(
		{
			serve(contract: unknown, make: Factory, policy: Options) {
				if (contract === Subscriptions) {
					factory = make;
					options = policy;
				}
			},
		} as unknown as Parameters<typeof facet.setup>[0],
		{
			contribute: () => {},
		} as unknown as Parameters<typeof facet.setup>[1],
	);
	const flags = { owner: true, sessionTicks: ["read"], present: true, canMake: true };
	const self = {
		get(contract: unknown, key: { workspace?: string; session?: string }) {
			if (contract === OwnerAccess)
				return {
					owner: {
						get value() {
							return flags.owner;
						},
					},
				};
			if (contract === SessionAccess)
				return {
					answer: {
						get value() {
							return { ticks: flags.sessionTicks };
						},
					},
				};
			if (contract === Gives)
				return {
					answers: {
						get value() {
							return flags.present ? { [key.workspace!]: {} } : {};
						},
					},
				};
			throw new Error("Unexpected access contract");
		},
		derive(sources: { value: unknown }[], fn: (values: unknown[]) => unknown) {
			return {
				get value() {
					return fn(sources.map((source) => source.value));
				},
			};
		},
	};
	const person = { kind: "person", person: "viewer" };
	return {
		flags,
		admit: (scope: SubscriptionScope, principal: object = person) => options.admit(scope, principal, self),
		hold(scope: SubscriptionScope, principal: object = person) {
			const admission = options.admit(scope, principal, self);
			assert.equal(admission.value.kind, "allow");
			const runtime = { host: { root: async (fn: (ctx: unknown) => Promise<unknown>) => fn(server) } };
			const model = factory(scope, principal, {}, { registry: () => ({ value: runtime }) });
			return async (providerId?: ProviderId) =>
				(
					await model.list(
						{ refresh: true, providerId },
						{
							...BACKGROUND_CONTEXT,
							get: async (contract: unknown) => {
								assert.equal(contract === Workspace, true);
								return {
									makeWorkspace: () => {
										throw new Error("read only");
									},
									makes: constant(flags.canMake ? ["pi.sessions.session"] : []),
								};
							},
						},
					)
				).accounts;
		},
	};
}

it("requires a person who is owner and still has Read or workspace presence, according to the requested mode", () => {
	const { server } = providers();
	const reader = ownerReader(server);
	const own = { workspace: work, agents: "own" } as const;
	const start = { workspace: work, agents: "new" } as const;
	for (const kind of ["server", "worker"]) assert.equal(reader.admit(own, { kind }).value.kind, "deny");
	const sessionAdmission = reader.admit(own);
	const startAdmission = reader.admit(start);
	assert.equal(sessionAdmission.value.kind, "allow");
	assert.equal(startAdmission.value.kind, "allow");
	reader.flags.owner = false;
	assert.equal(sessionAdmission.value.kind, "deny");
	assert.equal(startAdmission.value.kind, "deny");
	reader.flags.owner = true;
	reader.flags.sessionTicks = ["use"];
	assert.equal(sessionAdmission.value.kind, "deny");
	assert.equal(startAdmission.value.kind, "allow", "start uses workspace presence, not the session's Read tick");
	reader.flags.present = false;
	assert.equal(startAdmission.value.kind, "deny");
});

it("scopes owner UI refreshes before credential reads and keeps a late result out of another scope and the worker cache", async (t) => {
	const { server, calls, grants } = providers();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string) => {
		requests.push(url);
		if (requests.length === 1) {
			started.resolve();
			await release.promise;
		}
		return Response.json({ plan_type: "pro" });
	});
	const reader = ownerReader(server);
	const one = reader.hold({ workspace: work, agents: "own" });
	const two = reader.hold({ workspace: home, agents: "new" });
	assert.deepEqual(await one(codex), []);
	assert.deepEqual(await two(direct), []);
	assert.deepEqual(calls, ["scope:work:own", "scope:home:new"], "forged refreshes cannot touch metadata or secrets");
	reader.flags.canMake = false;
	assert.deepEqual(await two(), []);
	assert.deepEqual(calls, ["scope:work:own", "scope:home:new"], "new mode cannot bypass Make");
	reader.flags.canMake = true;
	const late = two();
	try {
		await Promise.race([
			started.promise,
			late.then(() => {
				throw new Error("No Codex request started");
			}),
		]);
		assert.deepEqual(
			(await one()).map((account) => account.providerId),
			[direct],
		);
		// Use disappears while a provider responds. Do not publish it or let it prime either cache.
		grants.set(home, []);
	} finally {
		release.resolve();
	}
	assert.deepEqual(await late, []);
	assert.deepEqual(await two(), []);
	assert.equal(requests.length, 1);
	grants.set(home, [codex]);
	assert.deepEqual(
		(await two()).map((account) => [account.providerId, account.usage?.plan]),
		[[codex, "pro"]],
	);
	assert.equal(requests.length, 2);
	assert.equal((await workerReader(server)(home)()).length, 1);
	assert.equal(requests.length, 3, "the worker cannot reuse richer owner UI responses");
});
