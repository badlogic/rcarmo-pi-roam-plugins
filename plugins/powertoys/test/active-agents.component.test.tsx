// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	deny,
	NO_TIME,
	PI_WORKSPACE,
	SelectionList,
	type SelectionRow,
} from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, type ConversationInfo, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { navigate, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { ActiveAgentSessions } from "../active-agents.ts";
import {
	ActiveAgentsPreference,
	PowertoysModelCatalog,
	PowertoysSystemMetrics,
	PowertoysTerminalUpload,
	SystemMetersPreference,
	TerminalDropPastePreference,
} from "../contract.ts";
import powertoysWeb from "../web.tsx";

const pi = ids.workspace("pi");
const open = ids.session("open");
const refused = ids.session("refused");
const thing = ids.thing("agent", AgentKind);
const scout = "2" as ConversationKey;
const coding = "/?app=pi.coding.app";
const trigger = "[data-powertoys-active-agents]";
const popup = "[data-powertoys-active-agents-popover]";
const slot = '[data-rcarmo-rail-foot-slot="powertoys-active-agents"]';
const dock = "[data-rcarmo-rail-dock]";

function Root() {
	const Page = useRegistry(PageRoot);
	return Page ? <Page /> : null;
}

function listed(row: typeof open, name: string, busy: number): SelectionRow {
	return {
		row,
		kind: SessionWorkspace.name,
		name,
		parent: pi,
		touchedAt: NO_TIME,
		marks: {},
		attention: busy ? "working" : "none",
		summary: { busy, run: busy ? "busy" : "idle", main: ROOT_MAIN, answeredAt: 0 },
		g: "",
		m1: false,
		n1: -busy,
		s1: "",
		m2: false,
		n2: 0,
		s2: "",
		t: "",
	};
}

it(
	"uses one activity hold for the desktop and phone footer, with live readable exact chat links",
	{ timeout: 20_000 },
	async () => {
		const base = { model: null, location: null, lastActivityAt: NO_TIME, run: { kind: "busy" } } satisfies Omit<
			ConversationInfo,
			"name" | "conversation"
		>;
		const main = { ...base, name: "main", conversation: ROOT_MAIN };
		const sub = { ...base, name: "Scout", conversation: scout, forked: false };
		const agents = standInValue<ConversationInfo[]>([main, sub]);
		const subagents = standInValue([sub]);
		const rows = standInValue<SelectionRow[]>([]);
		const emptyList = constant({ rows: [], moreAfter: false });
		const noWrites = async (): Promise<never> => {
			throw new Error("Activity must never write to chats");
		};
		let selections = 0;
		let pages = 0;
		const page = await fixturePage(
			{
				as: { person: ids.person("owner"), name: "Alex", owner: true },
				address: `${coding}&modal=pi.chrome.me/powertoys`,
				viewport: { width: 1200, height: 800, phone: false },
				colorScheme: "light",
				preferences: [
					[SystemMetersPreference, false],
					[TerminalDropPastePreference, false],
				],
				builtIns: [
					"things",
					"chrome",
					"commands",
					"preferences",
					"sessions",
					"transcript",
					"mentions",
					"layout",
					"coding",
					"subagents",
				],
				facets: [{ name: "rcarmo.powertoys", facet: powertoysWeb }],
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Root",
					children: [
						{
							workspace: open,
							kind: SessionWorkspace.name,
							name: "Visible chat",
							things: [{ thing, kind: AgentKind.name, name: "Agent", ticks: ["read"] }],
						},
						{ workspace: refused, kind: SessionWorkspace.name, name: "Unreadable chat" },
					],
				},
				serve: [
					standIn(AgentKind, ({ self }) => ({
						main: constant(ROOT_MAIN),
						model: constant(null),
						location: constant(null),
						settings: emptyList,
						conversations: self.derive([agents.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
						subagents: self.derive([subagents.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
						archivedSubagents: emptyList,
						moveLocation: noWrites,
						setModel: noWrites,
						setCompaction: noWrites,
						setMain: noWrites,
						addAgent: noWrites,
						setTools: noWrites,
						archiveAgent: noWrites,
					})),
					{
						serve(host) {
							// Default-on page holds can start before the disabled preferences reach the browser.
							const disabled = { admit: () => constant(deny("Disabled for this fixture")) };
							host.serve(PowertoysSystemMetrics, () => ({ read: noWrites }), disabled);
							host.serve(PowertoysTerminalUpload, () => ({ uploadFiles: noWrites }), disabled);
							host.serve(PiKeys, () => ({ keys: constant({}), admin: constant({}) }), {
								admit: (_params, principal) =>
									constant(
										principal.kind === "person" ? allow({ person: principal.person }) : deny("Signed out"),
									),
							});
							host.serve(PowertoysModelCatalog, () => ({ list: async () => ({ rows: [] }) }), {
								admit: () => constant(allow({})),
							});
							host.serve(
								SelectionList,
								(params, _principal, _admitted, self) => {
									if (params.selection !== ActiveAgentSessions.name)
										return { list: emptyList, more: async () => null };
									assert.equal(params.workspace, PI_WORKSPACE);
									selections++;
									return {
										list: self.derive([rows.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
										more: async () => {
											pages++;
											return null;
										},
									};
								},
								{ admit: () => constant(allow({})) },
							);
						},
					},
				],
			},
			context,
		);
		page.render(<Root />);
		const preference = await page.screen.findByRole("checkbox", { name: /Show active agents in the sidebar footer/ });
		await page.loaded();
		assert.ok(preference.matches('[aria-checked="false"], input:not(:checked)'));
		assert.equal(selections, 0);
		assert.ok(document.querySelector(slot) === null);
		await page.user.click(preference);
		await waitFor(() => assert.equal(selections, 1));
		assert.deepEqual(await page.readPreference(ActiveAgentsPreference), { version: 1, value: true });
		navigate(coding);
		await waitFor(() => assert.ok(document.querySelector("[data-coding-sidebar] [data-coding-rail-foot]") !== null));
		await page.loaded();
		assert.ok(document.querySelector(slot) === null);
		assert.ok(document.querySelector(dock) === null);

		const rail = async (container: string) =>
			within(
				await waitFor(() => {
					const element = document.querySelector<HTMLElement>(container);
					assert.ok(element);
					return element;
				}),
			);
		rows.set([listed(open, "Visible chat", 2), listed(refused, "Unreadable chat", 1)]);
		const desktop = await (await rail("[data-coding-sidebar] [data-coding-rail-foot]")).findByRole("button", {
			name: "2 active agents",
		});
		assert.ok(desktop.closest("[data-coding-sidebar] [data-coding-rail-foot]"));
		assert.ok(desktop.querySelector("[data-working]"));
		assert.ok(document.querySelector("[data-coding-rail-collapse]"));
		assert.ok(document.querySelector(dock) === null);
		desktop.focus();
		await page.user.keyboard("{Enter}");
		const dialog = await page.screen.findByRole("dialog", { name: "Active agents" });
		const links = within(dialog).getAllByRole<HTMLAnchorElement>("link");
		assert.deepEqual(
			links.map((link) => link.getAttribute("href")),
			[`/at/w/${open}?app=pi.coding.app`, `/at/w/${open}/-/~side/pi.subagents.pane/${scout}?app=pi.coding.app`],
		);
		assert.ok(within(dialog).getByRole("link", { name: "Visible chat" }) === links[0]);
		assert.ok(within(dialog).getByRole("link", { name: "Scout in Visible chat" }) === links[1]);
		links[1]!.focus();
		await page.behavior.setViewport({ width: 1200, height: 800, phone: false }, "dark");
		assert.ok(document.activeElement === links[1]);
		assert.ok(document.querySelector(popup) === dialog);
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.ok(document.activeElement === desktop));

		await page.behavior.setViewport({ width: 390, height: 844, phone: true }, "light");
		const drawerOpen = await waitFor(() => {
			const button = document.querySelector<HTMLElement>("[data-coding-rail-open]");
			assert.ok(button);
			return button;
		});
		await page.user.click(drawerOpen);
		const phoneRail = await rail("[data-coding-drawer] [data-coding-rail-foot]");
		const phone = await phoneRail.findByRole("button", { name: "2 active agents" });
		assert.ok(phone.closest("[data-coding-drawer] [data-coding-rail-foot]"));
		await page.user.click(phone);
		const phoneDialog = await page.screen.findByRole("dialog", { name: "Active agents" });
		assert.ok(phoneDialog.closest("[data-coding-drawer]"));
		await page.user.keyboard("{Tab}");
		assert.ok(phoneDialog.contains(document.activeElement));
		await page.behavior.setViewport({ width: 390, height: 844, phone: true }, "dark");
		assert.ok(phoneDialog.contains(document.activeElement));

		subagents.set([]);
		await waitFor(() => assert.equal(within(phoneDialog).getAllByRole("link").length, 1));
		await phoneRail.findByRole("button", { name: "1 active agent" });
		page.behavior.setTicks(thing, []);
		await waitFor(() => assert.ok(document.querySelector(trigger) === null));
		assert.ok(document.querySelector(popup) === null);
		assert.ok(document.querySelector(slot) === null);
		page.behavior.setTicks(thing, ["read"]);
		await phoneRail.findByRole("button", { name: "1 active agent" });
		rows.set([]);
		await waitFor(() => assert.ok(document.querySelector(slot) === null));
		assert.equal(selections, 1);
		assert.equal(pages, 0);
		assert.deepEqual(page.errors, []);
	},
);
