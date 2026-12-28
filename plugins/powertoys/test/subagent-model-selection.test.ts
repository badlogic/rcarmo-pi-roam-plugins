import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Host,
	idOf,
	type PiRoamPrincipal,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { InputAuthor, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	callsAnswer,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { ModelAllowlistPreference } from "../contract.ts";
import { CheckSubagentSelection, SubagentSelectionEvidence } from "../subagent-model-selection.ts";
import { filterAgentModelList } from "../subagent-model-selection.worker.ts";
import { fixture, Gate } from "./fixtures/subagent-model-selection/contract.ts";
import { stagePowertoys } from "./stage.ts";

const MODELS = "pi__providers__model_provider__models";
const WAIT = "fixture__model_selection__wait";
const code = (code: string) => callAnswer("codemode", { code });
const catalogProbe = code(`return {nested: await tools.${MODELS}({query:'fixture'})};`);
const directCatalog = callAnswer(MODELS, { query: "fixture" });

type Catalog = { provider: string; models: { model: string }[] }[];
function assertCatalog(rows: Catalog, models: ModelChoice[]) {
	assert.deepEqual(
		rows.flatMap(({ provider, models }) => models.map(({ model }) => `${provider}/${model}`)).sort(),
		models.map(({ provider, model }) => `${provider}/${model}`).sort(),
	);
}

function assertChildCatalog(view: ConversationView, models: ModelChoice[]) {
	const output = content(view, "toolResult");
	const nested = output.flatMap((text) => text.split("\n")).find((line) => line.startsWith('{"nested":'));
	assert.ok(nested, output.join("\n"));
	assertCatalog(JSON.parse(nested).nested, models);
	const direct = output.find((text) => text.startsWith("["));
	assert.ok(direct, output.join("\n"));
	assertCatalog(JSON.parse(direct), models);
}
const choice = (provider: ProviderId): ModelChoice => ({ provider, model: ids.model("faux-1"), thinking: "off" });
const spawn = (name: string, model?: ModelChoice | null, wait = true) =>
	`tools.pi__subagents__tools__spawn(${JSON.stringify({ name, model, task: "Inspect the fixture", wait })})`;
const update = (name: string, model?: ModelChoice | null) =>
	`tools.pi__subagents__tools__update(${JSON.stringify({ name, model })})`;
const send = (to: string) =>
	`tools.pi__subagents__tools__send(${JSON.stringify({ to, message: "Continue fixture inspection", wait: true })})`;
const capture = `const capture = async (call) => { try { return await call(); } catch (error) { return String(error); } };`;
function content(view: ConversationView | null, role: "assistant" | "toolResult") {
	return (view?.entries ?? [])
		.flatMap((e) => e.model ?? [])
		.filter((m) => m.role === role)
		.flatMap((m) =>
			typeof m.content === "string" ? [m.content] : m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])),
		);
}

it("replaces both model-list result channels if the private decision fails", async () => {
	const native = {
		output: [{ type: "text" as const, text: "raw native result" }],
		structuredOutput: [
			{ provider: ids.thing("fixture") as ProviderId, name: "Private fixture", providerName: "Fixture", models: [] },
		],
	};
	const expected = {
		isError: true,
		output: [
			{
				type: "text",
				text: "PowerToys could not verify the model selection for this list. Try from a new message.",
			},
		],
	};
	for (const error of [new Error("callback failed"), new DOMException("fixture timeout", "TimeoutError")]) {
		let checked = 0;
		assert.deepEqual(
			await filterAgentModelList(native, async () => {
				checked += 1;
				throw error;
			}),
			expected,
		);
		assert.equal(checked, 1);
	}
	assert.deepEqual(await filterAgentModelList(native, async () => ({ kind: "unverified" })), expected);
});

it(
	"uses the authenticated run's picker intersection for model discovery and subagent tool choices",
	{ timeout: 58_000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "powertoys-model-selection-"));
		try {
			await stagePowertoys(root);
			const t = await testServer(
				{
					plugins: [
						root,
						TEST_MODEL_PROVIDER,
						fileURLToPath(new URL("./fixtures/subagent-model-selection/", import.meta.url)),
					],
					idleMs: 30_000,
				},
				context,
			);
			try {
				const alice = await owner(t, context);
				const aliceClient = await t.client(alice, context);
				const pi = (await thingsStore(t.host, context)).pi;
				const allowed = choice(
					await testModelProvider(
						t,
						{
							workspace: pi,
							by: alice,
							name: "Fixture common",
							script: [
								catalogProbe,
								directCatalog,
								"Common provider ran.",
								catalogProbe,
								directCatalog,
								"Common provider resumed.",
							],
						},
						context,
					),
				);
				const aliceOnly = choice(
					await testModelProvider(
						t,
						{
							workspace: pi,
							by: alice,
							name: "Fixture Alice only",
							script: [
								catalogProbe,
								directCatalog,
								code(
									`${capture} const current = await tools.pi__sessions__session__config({}); return { explicit: await capture(()=>tools.pi__sessions__session__configure({model:current.model})), inherited: await capture(()=>tools.pi__sessions__session__configure({model:null})) };`,
								),
								"Delegated probe done.",
							],
						},
						context,
					),
				);
				const bobOnly = choice(
					await testModelProvider(
						t,
						{ workspace: pi, by: alice, name: "Fixture Bob only", script: ["Bob provider ran."] },
						context,
					),
				);
				const unoffered = { ...allowed, model: ids.model("fixture-unoffered") };
				const hidden = choice(
					await testModelProvider(
						t,
						{
							workspace: pi,
							by: alice,
							name: "Fixture hidden",
							script: [catalogProbe, directCatalog, "Hidden provider ran."],
						},
						context,
					),
				);
				const overlap = choice(
					await testModelProvider(
						t,
						{
							workspace: pi,
							by: alice,
							name: "Fixture overlapping work",
							script: [callAnswer(WAIT, {}), catalogProbe, directCatalog, "Overlap child answered."],
						},
						context,
					),
				);
				const reportProbe = (name: string) =>
					code(
						`${capture} return {nested: await capture(()=>tools.${MODELS}({query:'fixture'})), followUp: await capture(()=>${send(name)})};`,
					);
				const primary = choice(
					await testModelProvider(
						t,
						{
							workspace: pi,
							by: alice,
							name: "Fixture primary",
							script: [
								callAnswer(WAIT, {}),
								"Barrier completed.",
								code(
									`${capture} const models = await tools.${MODELS}({query:'fixture'}); return { providers: models.map(x=>x.provider), explicit: await capture(()=>${spawn("common", allowed)}), mismatch: await capture(()=>${spawn("wrong-provider", aliceOnly)}), bobOnly: await capture(()=>${spawn("bob-only", bobOnly)}), unoffered: await capture(()=>${spawn("unoffered", unoffered)}), omitted: await capture(()=>${spawn("omitted")}), reset: await capture(()=>${spawn("reset", null)}), update: await capture(()=>${update("common", hidden)}), allowedReset: await capture(()=>${update("common", null)}) };`,
								),
								"Shared completed.",
								callAnswer(MODELS, { query: "fixture" }),
								"Direct list completed.",
								callAnswer(MODELS, { query: "malformed" }),
								"Malformed completed.",
								code(
									`${capture} return { omitted: await capture(()=>${spawn("blocked-omission")}), reset: await capture(()=>${update("common", null)}) };`,
								),
								"Changed default completed.",
								callsAnswer([
									{
										tool: "pi__subagents__tools__spawn",
										args: { name: "direct-denied", model: hidden, task: "Test only", wait: true },
									},
									{ tool: "pi__subagents__tools__update", args: { name: "common", model: hidden } },
								]),
								"Direct choices completed.",
								code(`${capture} return capture(()=>${spawn("no-default")});`),
								"Null default completed.",
								code(`return ${spawn("off", hidden)};`),
								"Off completed.",
								code(`return ${spawn("empty", hidden)};`),
								"Empty completed.",
								code(
									`${capture} return { list: await capture(()=>tools.${MODELS}({})), spawn: await capture(()=>${spawn("unverified", hidden)}) };`,
								),
								"Unknown completed.",
								code(`return ${spawn("autonomous", hidden)};`),
								"Autonomous completed.",
								code(
									`${capture} return { resume: await capture(()=>${send("common")}), refuse: await capture(()=>${send("off")}) };`,
								),
								"Send completed.",
								code(
									`${capture} return { child: await capture(()=>${spawn("delegated", aliceOnly)}), main: await capture(async()=>{ const current=await tools.pi__sessions__session__config({}); return tools.pi__sessions__session__configure({model:current.model}); }) };`,
								),
								"Send and configure completed.",
								code(`return ${spawn("overlap-alice", overlap, false)};`),
								"Alice launch completed.",
								code(`return ${spawn("overlap-bob", overlap, false)};`),
								"Bob launch completed.",
								reportProbe("overlap-bob"),
								"Bob report handled.",
								reportProbe("overlap-alice"),
								"Alice report handled.",
								reportProbe("overlap-bob"),
								"Unverified report handled.",
							],
						},
						context,
					),
				);
				const session = await t.host.root(
					async (ctx) =>
						sessionOf(
							(
								await makeWorkspace(
									await ctx.get(Things, {}),
									SessionWorkspace,
									{
										workspace: pi,
										name: "Model selection test",
										input: { model: primary },
										by: { kind: "person", person: alice.person },
									},
									ctx,
								)
							).workspace,
						),
					context,
				);
				const bob = await person(t, { name: "Second fixture person", in: [session] }, context);
				const bobClient = await t.client(bob, context);
				type Client = Host<PiRoamPrincipal>;
				async function save(client: Client, enabled: boolean, models: readonly ModelChoice[]) {
					await client.root(async (ctx) => {
						const ref = await ctx.get(MyPreferences, { key: ModelAllowlistPreference.name });
						const value = { enabled, models: models.map(({ provider, model }) => ({ provider, model })) };
						await ref.set({ version: 1, value }, ctx);
						await until(
							ref.current,
							(next) => next.version === 1 && JSON.stringify(next.value) === JSON.stringify(value),
							within("saved selection", ctx),
						);
					}, context);
				}
				await save(aliceClient, true, [allowed, aliceOnly, unoffered]);
				await save(bobClient, true, [allowed, bobOnly, unoffered]);
				const { agentParams, main } = await aliceClient.root(async (ctx) => {
					const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
					const [row] = (await until(things.list, (list) => list.rows.length === 1, within("agent thing", ctx)))
						.rows;
					const agentParams = { workspace: session, thing: idOf(AgentKind, row!)! };
					const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "configure")!;
					const main = (await until(agent.main, (key) => key !== null, within("main", ctx)))!;
					await agent.setModel({ conversation: main, model: primary }, ctx);
					await agent.setModel({ model: allowed }, ctx); // The session default and main's actual model differ.
					return { agentParams, main };
				}, context);
				async function setDefault(model: ModelChoice | null) {
					await aliceClient.root(async (ctx) => {
						const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "configure")!;
						await agent.setModel({ model }, ctx);
					}, context);
				}
				async function submit(client: Client, text: string) {
					await client.root(async (ctx) => {
						const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
						await feed.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
					}, context);
				}
				async function submitted(initial: string, final: string) {
					return aliceClient.root(async (ctx) => {
						const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "read")!;
						const view = (await until(
							feed.view,
							(value) => content(value as ConversationView | null, "assistant").includes(final),
							within(final, ctx),
						)) as ConversationView;
						const entries = view.entries;
						const first =
							initial === ""
								? 0
								: entries.findIndex((e) =>
										e.model?.some(
											(m) =>
												m.role === "assistant" &&
												m.content.some((c) => c.type === "text" && c.text === initial),
										),
									) + 1;
						assert.ok(initial === "" || first > 0);
						return content({ ...view, entries: entries.slice(first) }, "toolResult").join("\n");
					}, context);
				}
				await submit(aliceClient, "Enter barrier");
				const gate = (release: boolean, options?: { min?: number; latest?: boolean }) =>
					t.host.root(async (ctx) => {
						const remote = await ctx.get(Gate, { session });
						return release
							? remote.unblock({ latest: options?.latest }, ctx)
							: remote.waiting({ min: options?.min }, ctx);
					}, context);
				const barrierDeadline = AbortSignal.timeout(10_000);
				while ((await gate(false)) !== true) await delay(15, undefined, { signal: barrierDeadline });
				await submit(aliceClient, "First queued input");
				await submit(bobClient, "Second queued input");
				await gate(true);
				const shared = await submitted("Barrier completed.", "Shared completed.");
				assert.match(shared, new RegExp(allowed.provider));
				assert.doesNotMatch(
					shared,
					new RegExp(`${aliceOnly.provider}|${bobOnly.provider}|${hidden.provider}|could not verify`),
				);
				assert.equal(shared.match(/Common provider ran\./g)?.length, 3, shared);
				assert.equal(shared.match(/outside the active model selection/g)?.length, 3, shared);
				assert.match(shared, /not offered in this session/);
				assert.match(shared, /"updated"\s*:\s*true/);

				await submit(bobClient, "Direct native model inventory");
				const direct = await submitted("Shared completed.", "Direct list completed.");
				const listed = JSON.parse(direct) as { provider: string; models: { model: string }[] }[];
				assert.deepEqual(listed.map((row) => row.provider).sort(), [allowed.provider, bobOnly.provider].sort());
				for (const row of listed)
					assert.deepEqual(
						row.models.map((item) => item.model),
						[allowed.model],
					);
				await submit(bobClient, "Malformed native model inventory");
				const malformed = await submitted("Direct list completed.", "Malformed completed.");
				assert.doesNotMatch(malformed, /sentinel/);
				assert.match(malformed, /could not verify/);

				await setDefault(hidden);
				await submit(aliceClient, "Current default is outside the selection");
				const changed = await submitted("Malformed completed.", "Changed default completed.");
				assert.equal(changed.match(/outside the active model selection/g)?.length, 2, changed);
				await submit(aliceClient, "Direct native model-changing calls");
				const directChoices = await submitted("Changed default completed.", "Direct choices completed.");
				assert.equal(directChoices.match(/outside the active model selection/g)?.length, 2, directChoices);
				await setDefault(null);
				await submit(aliceClient, "No session default is set");
				assert.match(
					await submitted("Direct choices completed.", "Null default completed."),
					/choose an explicit offered model/,
				);
				await setDefault(hidden);
				await save(aliceClient, false, [allowed]);
				await submit(aliceClient, "Turn off the filter");
				assert.match(await submitted("Null default completed.", "Off completed."), /Hidden provider ran/);
				await save(bobClient, true, []);
				await submit(bobClient, "Empty selection");
				assert.match(await submitted("Off completed.", "Empty completed."), /Hidden provider ran/);

				async function systemSend(author: InputAuthor) {
					await t.host.root(async (ctx) => {
						const control = await ctx.get(SessionControl, { session });
						await control.send(
							{ text: "Synthetic server input", author, requestId: uuidv7(), whenBusy: "followUp" },
							ctx,
						);
					}, context);
				}
				await systemSend(alice); // Author text without the authenticated composer submission marker.
				const unknown = await submitted("Empty completed.", "Unknown completed.");
				assert.equal(unknown.match(/could not verify/g)?.length, 2, unknown);
				assert.doesNotMatch(unknown, new RegExp(`${allowed.provider}|${hidden.provider}|${alice.person}`));
				await systemSend({ kind: "plugin", plugin: fixture.name, name: "Fixture automation" });
				assert.match(await submitted("Unknown completed.", "Autonomous completed."), /Hidden provider ran/);

				await save(aliceClient, true, [allowed, aliceOnly]);
				await aliceClient.root(async (ctx) => {
					const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "archive")!;
					const roster = await until(
						agent.subagents,
						(list) => list.rows.length === 6,
						within("ready to archive", ctx),
					);
					for (const name of ["common", "off"]) {
						const child = roster.rows.find((row) => row.name === name)!;
						await agent.archiveAgent({ conversation: child.conversation, archived: true }, ctx);
					}
				}, context);
				await save(bobClient, true, [allowed, bobOnly]);
				await submit(
					bobClient,
					"Resume both archived agents using Bob's selection, not the original shared selection",
				);
				const resumed = await submitted("Autonomous completed.", "Send completed.");
				assert.match(resumed, /Common provider resumed/);
				assert.match(resumed, /outside the active model selection/);
				await submit(aliceClient, "Probe a delegated child");
				const sendResult = await submitted("Send completed.", "Send and configure completed.");
				assert.match(sendResult, /Delegated probe done/);
				assert.match(sendResult, /Settings written/); // The main agent can still choose its own pair.
				await setDefault(hidden);
				await save(aliceClient, true, [allowed]);
				await aliceClient.root(async (ctx) => {
					const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "configure")!;
					const children = await until(
						agent.subagents,
						(list) => list.rows.length >= 6,
						within("registered subagents", ctx),
					);
					assert.deepEqual(children.rows.map((row) => row.name).sort(), [
						"autonomous",
						"common",
						"delegated",
						"empty",
						"omitted",
						"reset",
					]);
					const archived = await until(
						agent.archivedSubagents,
						(list) => list.rows.length === 1,
						within("one child stayed archived", ctx),
					);
					assert.deepEqual(
						archived.rows.map((row) => row.name),
						["off"],
					);
					async function childView(name: string, marker: string) {
						const { conversation } = [...children.rows, ...archived.rows].find((row) => row.name === name)!;
						const feed = withTicks(await ctx.get(AgentConversation, { session, conversation }), "read")!;
						return (await until(
							feed.view,
							(view) => content(view as ConversationView | null, "assistant").includes(marker),
							within(`${name}: ${marker}`, ctx),
						)) as ConversationView;
					}
					const child = children.rows.find((row) => row.name === "delegated")!;
					assert.deepEqual(child.model, aliceOnly);
					const delegated = await childView("delegated", "Delegated probe done.");
					assertChildCatalog(delegated, [allowed, aliceOnly]);
					const configured = content(delegated, "toolResult").join("\n");
					assert.match(configured, /Settings written/);
					assert.match(configured, /outside the active model selection/);
					const common = children.rows.find((row) => row.name === "common")!;
					assert.deepEqual(common.model, allowed);
					const commonView = await childView("common", "Common provider resumed.");
					const firstChildAnswer = commonView.entries.findIndex((entry) =>
						content({ ...commonView, entries: [entry] }, "assistant").includes("Common provider ran."),
					);
					assert.ok(firstChildAnswer > 0);
					assertChildCatalog({ ...commonView, entries: commonView.entries.slice(0, firstChildAnswer) }, [allowed]);
					assertChildCatalog({ ...commonView, entries: commonView.entries.slice(firstChildAnswer + 1) }, [
						allowed,
						bobOnly,
					]);
					for (const name of ["off", "empty", "autonomous"]) {
						const models = [allowed, aliceOnly, bobOnly, hidden, primary, overlap];
						assertChildCatalog(
							await childView(name, "Hidden provider ran."),
							models.flatMap((model) => [model, { ...model, model: ids.model("faux-thinking") }]),
						);
					}
					// Native configure stays outside the tool guard. Null copies the stored default,
					// and a later default change does not change the child’s stored choice.
					await agent.setModel({ conversation: common.conversation, model: null }, ctx);
					await agent.setModel({ model: bobOnly }, ctx);
					await until(
						agent.settings,
						(state) =>
							state.rows.some(
								(row) => row.conversation === common.conversation && row.model?.provider === hidden.provider,
							),
						within("direct configure", ctx),
					);
					await assert.rejects(async () =>
						(await ctx.get(CheckSubagentSelection, { session })).check({ ticket: "fixture" }, ctx),
					);
					await assert.rejects(async () =>
						(await ctx.get(SubagentSelectionEvidence, { session })).read({ ticket: "fixture" }, ctx),
					);
				}, context);
				assert.deepEqual(
					await t.host.root(
						async (ctx) => {
							const gate = await ctx.get(CheckSubagentSelection, { session });
							return gate.check({ ticket: "missing-fixture-ticket" }, ctx);
						},
						context,
						{ principal: { kind: "worker", session } },
					),
					{ kind: "unverified" },
				);
				await assert.rejects(
					t.host.root(
						async (ctx) => {
							const gate = await ctx.get(CheckSubagentSelection, { session });
							return gate.check({ ticket: "fixture" }, ctx);
						},
						context,
						{ principal: { kind: "worker", session: ids.session("another-fixture") } },
					),
				);

				await save(aliceClient, true, [overlap, aliceOnly]);
				await save(bobClient, true, [overlap, bobOnly]);
				await submit(aliceClient, "Start Alice's background child and leave it at the barrier");
				assert.match(await submitted("Send and configure completed.", "Alice launch completed."), /overlap-alice/);
				const overlapDeadline = AbortSignal.timeout(10_000);
				while ((await gate(false)) !== true) await delay(15, undefined, { signal: overlapDeadline });
				await submit(bobClient, "Start Bob's background child while Alice's is still running");
				assert.match(await submitted("Alice launch completed.", "Bob launch completed."), /overlap-bob/);
				while ((await gate(false, { min: 2 })) !== true) await delay(15, undefined, { signal: overlapDeadline });
				await save(aliceClient, true, [overlap, allowed]); // The child's in-flight receipt holds people, not a preference snapshot.
				await gate(true, { latest: true });
				const bobReport = await submitted("Bob launch completed.", "Bob report handled.");
				await gate(true);
				const aliceReport = await submitted("Bob report handled.", "Alice report handled.");
				await aliceClient.root(async (ctx) => {
					const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "configure")!;
					for (const [name, expected] of [
						["overlap-alice", allowed],
						["overlap-bob", bobOnly],
					] as const) {
						const roster = await until(
							agent.subagents,
							(value) => value.rows.some((row) => row.name === name),
							within(name, ctx),
						);
						const row = roster.rows.find((row) => row.name === name)!;
						const feed = withTicks(
							await ctx.get(AgentConversation, { session, conversation: row.conversation }),
							"read",
						)!;
						const view = await until(
							feed.view,
							(value) =>
								content(value as ConversationView | null, "assistant").includes("Overlap child answered."),
							within(name, ctx),
						);
						assertChildCatalog(view as ConversationView, [overlap, expected]);
					}
				}, context);
				for (const [report, expected] of [
					[bobReport, bobOnly],
					[aliceReport, allowed],
				] as const) {
					const line = report.split("\n").find((line) => line.startsWith('{"nested":'));
					assert.ok(line, report);
					const outcome = JSON.parse(line);
					assert.ok(Array.isArray(outcome.nested), report);
					assertCatalog(outcome.nested, [overlap, expected]);
					assert.deepEqual(outcome.followUp, { text: "Overlap child answered." });
				}

				const bobChild = await aliceClient.root(async (ctx) => {
					const agent = withTicks(await ctx.get(AgentKind.contract, agentParams), "configure")!;
					const roster = await until(
						agent.subagents,
						(value) => value.rows.some((row) => row.name === "overlap-bob"),
						within("Bob's child", ctx),
					);
					return roster.rows.find((row) => row.name === "overlap-bob")!.conversation;
				}, context);
				// Even a server-supplied report author with the exact real sender cannot reuse a previous causal receipt.
				await systemSend({ kind: "subagent", conversation: bobChild, name: "overlap-bob", outcome: "answered" });
				const fake = await submitted("Alice report handled.", "Unverified report handled.");
				assert.equal(fake.match(/could not verify/g)?.length, 2, fake);
				assert.doesNotMatch(
					fake,
					new RegExp(`${hidden.provider}|${bobOnly.provider}|${alice.person}|${bob.person}`),
				);

				const offers = await t.host.root(async (ctx) => {
					const ref = await ctx.get(SessionModels, { workspace: session, agents: "own" });
					return ref.list!({}, ctx);
				}, context);
				assert.ok(offers.some((row) => row.provider === hidden.provider));
			} finally {
				await t.close(context);
			}
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
);
