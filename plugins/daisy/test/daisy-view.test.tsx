// Daisy pane in Chromium, with fixture machines and scan results.
// catalogue-test: preferences

import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, type Static } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { fireEvent, waitFor } from "@testing-library/dom";
import { sendStandIn } from "../../../shared/send-to-agent/test/stand-in.ts";
import { fixturePage, standInValue } from "../../../shared/test/component.ts";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyLivePreference,
	DaisyPanePreference,
	DaisyPollPreference,
	DaisySession,
	type ScanResult,
} from "../contract.ts";
import daisyWeb, { DaisySidePane } from "../web.tsx";

const pi = ids.workspace("pi");
const session = ids.session("daisy-demo");
const thisDevice = ids.thing("this-device", Machine);
const watchHost = ids.thing("watch-host", Machine);

const rows = [
	{
		machine: thisDevice,
		name: "This device",
		sortName: "this device",
		access: "use",
		agentsWork: true,
		status: "ready",
	},
	{
		machine: watchHost,
		name: "Watch host",
		sortName: "watch host",
		access: "read",
		agentsWork: false,
		status: "unavailable",
	},
] as Static<typeof MachineRow>[];

const sampleResult: ScanResult = {
	scanId: "fixture-1",
	machine: thisDevice,
	machineName: "This device",
	root: "/home/example",
	method: "du",
	totalBytes: 100 * 1024 ** 2,
	capacityBytes: 500 * 1024 ** 3,
	freeBytes: 200 * 1024 ** 3,
	scannedAt: "2026-12-29T10:00:00.000Z",
	depth: 6,
	nodes: [
		{
			path: "/home/example",
			name: "/home/example",
			parent: -1,
			size: 100 * 1024 ** 2,
			kind: "dir",
			depth: 0,
			partial: false,
		},
		{
			path: "/home/example/Videos",
			name: "Videos",
			parent: 0,
			size: 60 * 1024 ** 2,
			kind: "dir",
			depth: 1,
			partial: false,
		},
		{
			path: "/home/example/Projects",
			name: "Projects",
			parent: 0,
			size: 30 * 1024 ** 2,
			kind: "dir",
			depth: 1,
			partial: false,
		},
		{
			path: "/home/example/(other)",
			name: "(other)",
			parent: 0,
			size: 10 * 1024 ** 2,
			kind: "other",
			depth: 1,
			partial: false,
		},
	],
	truncated: false,
	skipped: 2,
	warnings: [],
	trigger: "manual",
	previousScanId: null,
	changedCount: 1,
	totalDeltaBytes: 5 * 1024 ** 2,
	changed: [{ path: "/home/example/Videos", deltaBytes: 5 * 1024 ** 2 }],
};

async function mountDaisy(t: TestContext) {
	const machines = standInValue({ rows, moreAfter: false });
	const scans: unknown[] = [];
	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Fixture session" }],
			},
			preferences: [
				[DaisyPanePreference, true],
				[DaisyDepthPreference, 6],
				[DaisyPollPreference, 0],
				[DaisyLivePreference, false],
			],
			serve: [
				sendStandIn(session),
				{
					serve: (host) => {
						host.serve(
							Machines,
							(_params, _principal, _admitted, self) => ({
								machines: machines.watch(self),
							}),
							{ admit: () => constant(allow({})) },
						);
						host.serve(
							DaisyAdmin,
							(_params, _principal, _admitted, self) => {
								const cell = self.writable({ active: [] });
								return {
									progress: self.derive([cell], ([value]) => value),
									targets: async () =>
										rows.map((row) => ({
											machine: row.machine,
											name: row.name,
											kind: "pi.environments.this-device",
											kindLabel: "This device",
											access: row.access,
											agentsWork: row.agentsWork,
											status: row.status,
										})),
									scan: async (args) => {
										scans.push(args);
										return { ...sampleResult, scanId: args.scanId, root: args.root };
									},
									cancel: async () => ({ cancelled: false }),
									lastResult: async () => null,
									result: async () => sampleResult,
									segments: async () => ({
										scanId: "fixture-1",
										machine: thisDevice,
										machineName: "This device",
										root: "/home/example",
										scannedAt: sampleResult.scannedAt,
										total: 0,
										offset: 0,
										segments: [],
									}),
									segment: async () => null,
								};
							},
							{ admit: () => constant(allow({})) },
						);
						host.serve(
							DaisySession,
							(_params, _principal, _admitted, self) => {
								const cell = self.writable({
									view: null,
									here: [
										{
											tab: "peer-tab",
											by: { kind: "person", person: "peer" } as never,
											name: "Peer",
											machine: thisDevice,
											root: "~",
											zoomPath: [],
											selectedPath: "/home/example/Videos",
											hoverPath: null,
											following: true,
											visible: true,
											updatedAt: "2026-12-29T10:00:00.000Z",
										},
									],
									snapshot: null,
									updating: false,
									watching: false,
									lastError: null,
								});
								return {
									shared: self.derive([cell], ([value]) => value),
									look: async () => ({ ok: true }),
									leave: async () => ({ ok: true }),
									setView: async () => ({ revision: 1, applied: true }),
								};
							},
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: ["things", "chrome", "preferences", "sessions", "transcript", "mentions", "layout", "coding"],
			facets: [{ name: "rcarmo.daisy", facet: daisyWeb }],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<DaisySidePane session={session} conversation={ROOT_CONVERSATION} />);
	return { ...page, scans };
}

it("scans the selected machine and draws the sunburst with largest entries", async (t) => {
	const { screen, user, scans, errors } = await mountDaisy(t);
	const scan = await screen.findByRole("button", { name: "Scan" });
	await user.click(scan);
	await screen.findByText(/100 MiB in ~/);
	assert.equal(scans.length, 1);
	assert.ok(document.querySelector("[data-sunburst]") !== null);
	assert.ok(document.querySelector('[data-sunburst-segment="Videos"]') !== null);
	await screen.findByText("Segments");
	await screen.findByText("/home/example/Videos");
	// Zoom into Videos, then back out through the breadcrumb.
	fireEvent.click(document.querySelector('[data-sunburst-segment="Videos"]')!);
	await waitFor(() =>
		assert.ok(document.querySelector('[data-sunburst] [aria-current="true"]')?.textContent === "Videos"),
	);
	// Presence: the peer viewer chip is shown; search filters the segment list.
	await screen.findByText(/people here/);
	const search = screen.getByLabelText("Search segments");
	fireEvent.change(search, { target: { value: "Videos" } });
	await waitFor(() => assert.ok(document.querySelector('[data-daisy-segment="/home/example/Projects"]') === null));
	assert.ok(document.querySelector('[data-daisy-segment="/home/example/Videos"]') !== null);
	assert.deepEqual(errors, []);
});

it("disables scanning for a read-only machine and says why", async (t) => {
	const { screen } = await mountDaisy(t);
	const picker = await screen.findByLabelText("Machine");
	fireEvent.change(picker, { target: { value: watchHost } });
	await screen.findByText(/Read only/);
	const scan = screen.getByRole("button", { name: "Scan" }) as HTMLButtonElement;
	assert.equal(scan.disabled, true);
});
