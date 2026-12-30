import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { builtInKindOf, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { OneThing, ThingRecords, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { type MaskingEntry, StewardMasking } from "../../../shared/steward-contract.ts";
import type { SubscriptionAccount } from "../contract.ts";
import { SubscriptionsWorkerReader } from "../contract.ts";
import facet, { resolveScopedAccounts } from "../server.ts";

const steward = "steward-1" as ProviderId;
const upstream = "upstream-1" as ProviderId;
const work = "work" as SessionId;

const MASKED_ID = "secret-masked-model";
const EXPOSED_ID = "exposed-model";
const UNAVAILABLE_ID = "gone-model";

function maskingEntry(overrides: Partial<MaskingEntry> = {}): MaskingEntry {
	return {
		meta: steward,
		workspace: "place" as MaskingEntry["workspace"],
		upstream,
		upstreamName: "Upstream Account",
		providerType: "openrouter",
		exposed: [EXPOSED_ID],
		masked: [MASKED_ID],
		unavailable: [UNAVAILABLE_ID],
		revision: 1,
		updatedAt: 1_700_000_000_000 as MaskingEntry["updatedAt"],
		state: "ready",
		...overrides,
	};
}

/**
 * Fake server: a steward and its openrouter upstream are listed; `grants`
 * decides which of them the session may Use. The upstream is listed wider
 * than the grants, as SessionModels does. Calls record metadata, vault and
 * masking reads so tests can prove a hidden upstream is never resolved when
 * it must not surface.
 */
function fakeServer(options: { grants: ProviderId[]; entries?: MaskingEntry[]; maskingFails?: boolean }) {
	const calls: string[] = [];
	const kinds = new Map<string, string>([
		[steward, "rcarmo.steward.models"],
		[upstream, "pi.providers.openrouter"],
	]);
	const rows = [
		{ provider: steward, name: "Careful Steward" },
		{ provider: upstream, name: "Upstream Account" },
	];
	const server = {
		...BACKGROUND_CONTEXT,
		get: async (contract: unknown, params: { thing?: string; workspace?: string }) => {
			if (contract === SessionModels) {
				return {
					complete: constant(true),
					providers: constant(options.grants),
					listed: constant({ rows }),
				};
			}
			if (contract === StewardMasking) {
				calls.push("masking");
				if (options.maskingFails) throw new Error("steward plugin off");
				return { list: async () => ({ entries: options.entries ?? [maskingEntry()] }) };
			}
			if (contract === Things) {
				return {
					kindOf: async ({ thing }: { thing: string }) => {
						calls.push(`kind:${thing}`);
						return kinds.get(thing);
					},
				};
			}
			if (contract === OneThing) return { thing: constant("radius-account") };
			if (contract === ThingRecords) {
				return {
					records: {
						ofThing: {
							page: async ({ thing }: { thing: string }) => {
								calls.push(`records:${thing}`);
								return { items: [{ token: "a" }] };
							},
						},
					},
				};
			}
			if (contract === Secrets) {
				return {
					get: async ({ thing }: { thing: string }) => {
						calls.push(`vault:${thing}`);
						return new TextEncoder().encode(
							JSON.stringify({ type: "oauth", access: "fake-access", expires: Date.now() + 120_000 }),
						);
					},
				};
			}
			if (contract === builtInKindOf("openrouter")?.contract) {
				calls.push(`metadata:${params.thing}`);
				return {
					info: constant({ providerType: "openrouter", method: "oauth", status: "signedIn" }),
					source: constant({ kind: "stored" }),
					authorize: async () => ({ auth: { apiKey: "configured-key" } }),
				};
			}
			throw new Error("Unexpected server contract");
		},
	} as unknown as Ctx<PiRoamPrincipal>;
	return { calls, server };
}

async function resolve(server: Ctx<PiRoamPrincipal>, filter?: ProviderId) {
	const scope = { workspace: work, agents: "own" } as const;
	const models = await server.get(SessionModels, scope);
	return resolveScopedAccounts(server, scope, models, (id) => models.providers.value.includes(id), filter);
}

it("resolves a hidden upstream through its steward, labelled by counts only", async () => {
	const { calls, server } = fakeServer({ grants: [steward] });
	const accounts = await resolve(server);
	assert.equal(accounts.length, 1);
	const account = accounts[0]!;
	assert.equal(account.providerId, steward, "row is keyed by the usable steward");
	assert.equal(account.provider, "openrouter");
	assert.equal(account.accountName, "Upstream Account");
	assert.equal(account.thingKind, "pi.providers.openrouter");
	assert.deepEqual(account.viaSteward, [
		{ stewardId: steward, stewardName: "Careful Steward", exposedModels: 1, maskedModels: 1, unavailableModels: 1 },
	]);
	assert.ok(account.provider === "openrouter" && account.token === "fake-access");
	const { token: _token, ...publicFields } = account as { token?: string };
	const serialised = JSON.stringify(publicFields);
	for (const id of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID]) {
		assert.ok(!serialised.includes(id), `resolved account must not carry model id ${id}`);
	}
	assert.ok(calls.includes(`vault:${upstream}`), "upstream credential resolves server-side");
});

it("shows a directly visible upstream once, annotated, selectable by steward or upstream", async () => {
	const { server } = fakeServer({ grants: [steward, upstream] });
	for (const filter of [undefined, upstream, steward] as const) {
		const accounts = await resolve(server, filter);
		assert.equal(accounts.length, 1, `filter ${filter}`);
		assert.equal(accounts[0]!.providerId, upstream);
		assert.deepEqual(accounts[0]!.aliases, [steward]);
		assert.equal(accounts[0]!.viaSteward?.[0]?.maskedModels, 1);
	}
});

it("never resolves the upstream for an empty whitelist or a missing upstream", async () => {
	for (const entries of [
		[maskingEntry({ state: "empty", exposed: [], unavailable: [] })],
		[maskingEntry({ state: "upstreamMissing", exposed: [], masked: [], unavailable: [EXPOSED_ID] })],
		[maskingEntry({ exposed: [], unavailable: [EXPOSED_ID, UNAVAILABLE_ID] })],
	]) {
		const { calls, server } = fakeServer({ grants: [steward], entries });
		assert.deepEqual(await resolve(server), []);
		assert.ok(!calls.some((call) => call.includes(upstream)), `upstream untouched: ${calls}`);
	}
});

it("confirms nothing when targeted by the hidden upstream id or without steward Use", async () => {
	const targeted = fakeServer({ grants: [steward] });
	assert.deepEqual(await resolve(targeted.server, upstream), []);
	assert.ok(!targeted.calls.some((call) => call.startsWith("vault:") || call.startsWith("metadata:")));

	const ungranted = fakeServer({ grants: [] });
	assert.deepEqual(await resolve(ungranted.server), []);
	assert.ok(!ungranted.calls.some((call) => call.includes(upstream) && !call.startsWith("kind:")));
	assert.ok(!ungranted.calls.some((call) => call.startsWith("vault:")));
});

it("falls back to the plain direct row when the masking entry does not verify", async () => {
	// Provider type in the hook disagrees with the upstream kind.
	const viaOnly = fakeServer({ grants: [steward], entries: [maskingEntry({ providerType: "anthropic" })] });
	assert.deepEqual(await resolve(viaOnly.server), []);
	assert.ok(!viaOnly.calls.some((call) => call.startsWith("vault:")));

	const direct = fakeServer({
		grants: [steward, upstream],
		entries: [maskingEntry({ providerType: "anthropic" })],
	});
	const accounts = await resolve(direct.server);
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0]!.providerId, upstream);
	assert.equal(accounts[0]!.viaSteward, undefined);
});

it("resolves direct accounts unchanged when the Steward plugin is off", async () => {
	const { server } = fakeServer({ grants: [steward, upstream], maskingFails: true });
	const accounts = await resolve(server);
	assert.deepEqual(
		accounts.map((account) => account.providerId),
		[upstream],
	);
	assert.equal(accounts[0]!.viaSteward, undefined);
});

it("worker reader payload carries counts, never masked model ids or the token", async (t) => {
	const { server } = fakeServer({ grants: [steward] });
	let fetches = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetches++;
		return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
	});
	type Reader = {
		list: (args: object, ctx: unknown) => Promise<{ accounts: SubscriptionAccount[] }>;
	};
	let factory!: (params: object, principal: object, admitted: object, self: object) => Reader;
	const host = {
		serve(contract: unknown, make: typeof factory) {
			if (contract === SubscriptionsWorkerReader) factory = make;
		},
	};
	facet.setup(
		host as unknown as Parameters<typeof facet.setup>[0],
		{ contribute: () => {} } as unknown as Parameters<typeof facet.setup>[1],
	);
	const runtime = { host: { root: async (fn: (ctx: unknown) => Promise<unknown>) => fn(server) } };
	const reader = factory(
		{},
		{ kind: "worker", session: work },
		{ session: work },
		{ registry: () => ({ value: runtime }) },
	);
	const { accounts } = await reader.list({ refresh: true }, BACKGROUND_CONTEXT);
	assert.equal(fetches, 1, "grouped account fetched exactly once");
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0]!.providerId, steward);
	assert.deepEqual(accounts[0]!.viaSteward, [
		{ stewardId: steward, stewardName: "Careful Steward", exposedModels: 1, maskedModels: 1, unavailableModels: 1 },
	]);
	assert.equal(accounts[0]!.usage?.balance?.available, 35);
	const serialised = JSON.stringify(accounts);
	for (const secret of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID, "fake-access", upstream]) {
		assert.ok(!serialised.includes(secret), `worker payload must not carry ${secret}`);
	}
});
