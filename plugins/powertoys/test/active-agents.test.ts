import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	NO_TIME,
	PI_WORKSPACE,
	SelectionList,
	ThingsList,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { makeWorkspace, setRowFacts, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, ROOT_MAIN, type RunState, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, Place, person, TEST_PLACES, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { ActiveAgentSessions, activeAgents, activeSessions, sameActiveAgents } from "../active-agents.ts";
import { ActiveAgentsPreference } from "../contract.ts";
import { stagePowertoys } from "./stage.ts";

it("counts only working, linkable conversations after an admitted agent read", () => {
	const session = { session: ids.session("arrival"), name: "Arrival", main: ROOT_MAIN };
	const row = (conversation: string, name: string, kind: "busy" | "idle") => ({
		conversation: conversation as ConversationKey,
		name,
		run: { kind } as RunState,
	});
	const main = row("1", "main", "busy");
	const draft = row("2", "Draft", "busy");
	const idle = row("3", "Pause", "idle");
	const archived = row("4", "Hidden", "busy");
	const data = { main: ROOT_MAIN, conversations: [main, draft, idle, archived], subagents: [draft, idle] };
	const agents = activeAgents(session, data);
	assert.deepEqual(
		agents.map(({ agentName, conversation }) => [agentName, conversation]),
		[
			["Arrival", "1"],
			["Draft", "2"],
		],
	);
	assert.deepEqual(activeAgents(session, undefined), []);
	assert.deepEqual(
		activeAgents(session, { ...data, main: "5" as ConversationKey }).map((row) => row.agentName),
		["Draft"],
	);
	assert.ok(sameActiveAgents(agents, activeAgents(session, data)));
	assert.ok(!sameActiveAgents(agents, activeAgents({ ...session, name: "New title" }, data)));
});

it("follows Pi's session facts as the person, including failed mains with active subagents, without waking workers", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "powertoys-active-agents-"));
	try {
		await stagePowertoys(isolated);
		const server = await testServer({ plugins: [isolated, TEST_PLACES] }, context);
		try {
			const by = await owner(server, context);
			const maker = { kind: "person", person: by.person } as const;
			const { pi, visible, hidden, settled } = await server.host.root(async (call) => {
				const things = await call.get(Things, {});
				const pi = await things.pi({}, call);
				const { workspace } = await makeWorkspace(
					things,
					Place,
					{ workspace: pi, name: "Project", input: {}, by: maker },
					call,
				);
				const make = async (name: string, shared: boolean) =>
					(
						await makeWorkspace(
							things,
							SessionWorkspace,
							{
								workspace,
								name,
								input: { shared, model: null, location: null },
								by: maker,
							},
							call,
						)
					).workspace;
				return {
					pi,
					visible: await make("Working here", true),
					hidden: await make("Private", false),
					settled: await make("Failed and idle", true),
				};
			}, context);
			const viewer = await person(server, { name: "Reader", in: [pi], role: "viewer" }, context);
			const reader = await server.client(viewer, context);
			const guest = await server.client(
				await person(server, { name: "Session guest", in: [visible], role: "viewer" }, context),
				context,
			);
			const listParams = { selection: ActiveAgentSessions.name, workspace: PI_WORKSPACE, screen: "test" };
			await assert.rejects(guest.root((call) => call.get(SelectionList, listParams), context));
			await guest.close(context);
			const publish = (row: WorkspaceId, run: RunState["kind"], busy: number) =>
				server.host.root(async (call) => {
					const things = await call.get(Things, {});
					return setRowFacts(
						things,
						SessionWorkspace,
						{
							row,
							attention: run === "failed" ? "failed" : busy > 0 ? "working" : "none",
							summary: { run, busy, answeredAt: NO_TIME, main: ROOT_MAIN },
						},
						call,
					);
				}, context);
			assert.deepEqual(await server.workers(context), {});
			await reader.root(async (call) => {
				const pref = await call.get(MyPreferences, { key: ActiveAgentsPreference.name });
				const preference = await pref.current.watch(call);
				assert.deepEqual(preference.value, { version: 1, value: false });
				await preference.stop();
				pref.release();

				const selection = await call.get(SelectionList, listParams);
				const watch = await selection.list.watch(call);
				watch.start(async () => {});
				try {
					assert.equal(watch.value.rows.length, 0);
					await publish(hidden, "busy", 1);
					await publish(settled, "failed", 0);
					await publish(visible, "failed", 1);
					const busy = await until(
						selection.list,
						({ rows }) => rows[0]?.row === visible && rows.some((row) => row.row === settled),
						call,
					);
					assert.deepEqual(
						busy.rows.map((row) => row.name),
						["Working here", "Failed and idle"],
					);
					// Selection's key generic is inferred by useSelection. Server-side SelectionList has no kind generic.
					assert.deepEqual(
						activeSessions(busy.rows.map((row) => ({ ...row, row: row.row as WorkspaceId }))).map(
							(row) => row.session,
						),
						[visible],
					);

					// Use the same admitted server-side list and object as the browser's useSessionAgent, no AgentConversation.
					const listed = await call.get(ThingsList, { workspace: visible, kind: AgentKind.name, from: "here" });
					const things = await listed.list.watch(call);
					const agent = things.value.rows[0];
					assert.ok(agent?.ticks.includes("read"));
					const thing = idOf(AgentKind, agent);
					assert.ok(thing);
					const held = await call.get(AgentKind.contract, { workspace: visible, thing });
					const conversations = await held.conversations.watch(call);
					await conversations.stop();
					held.release();
					await things.stop();
					listed.release();
					assert.deepEqual(await server.workers(context), {});

					await publish(visible, "idle", 0);
					await until(selection.list, ({ rows }) => rows.length === 1 && rows[0]?.row === settled, call);
					await publish(visible, "busy", 1);
					await until(selection.list, ({ rows }) => rows[0]?.row === visible, call);

					const store = await thingsStore(server.host, context);
					await store.setRole(
						{
							workspace: visible,
							party: { kind: "person", person: viewer.person },
							role: "none",
							source: { kind: "manual" },
							by: maker,
						},
						context,
					);
					const remaining = await until(
						selection.list,
						({ rows }) => rows.length === 1 && rows[0]?.row === settled,
						call,
					);
					assert.deepEqual(
						remaining.rows.map((row) => row.name),
						["Failed and idle"],
					);
				} finally {
					await watch.stop();
					selection.release();
				}
			}, context);
			assert.deepEqual(server.errors, []);
		} finally {
			await server.close(context);
		}
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});
