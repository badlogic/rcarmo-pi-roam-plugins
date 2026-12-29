// Daisy pane in Chromium, with fixture machines and scan results.
// catalogue-test: preferences

import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, type Static } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import type { Send } from "@earendil-works/pi-roam/v1/sessions";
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
	type DaisyShared,
	type ScanArgs,
	type ScanResult,
	type SegmentDetailQueryArgs,
	segmentDetail,
} from "../contract.ts";
import { watchKey } from "../updates.ts";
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

const watchOptions = { depth: 6, ignoreDefaults: true, extraIgnores: [], oneFileSystem: false };
const summaryTitle = "Send to Agent";
const askTitle = "Ask Agent about segment";

function resultFor(scanId: string, root: string, machine: string, depth = 6): ScanResult {
	const resolved = root === "~" ? sampleResult.root : root;
	return {
		...sampleResult,
		scanId,
		root: resolved,
		machine,
		depth,
		nodes: sampleResult.nodes.map((node) => ({
			...node,
			path: node.path.replace(sampleResult.root, resolved),
			name: node.depth === 0 ? resolved : node.name,
		})),
		changed: [],
	};
}

async function mountDaisy(
	t: TestContext,
	options: {
		readonly scan?: (args: ScanArgs) => ScanResult | Promise<ScanResult>;
		readonly authorize?: (args: SegmentDetailQueryArgs) => boolean | Promise<boolean>;
		readonly send?: Parameters<typeof sendStandIn>[1];
	} = {},
) {
	const machines = standInValue({ rows, moreAfter: false });
	const scans: ScanArgs[] = [];
	const reads: string[] = [];
	const guards: SegmentDetailQueryArgs[] = [];
	const sent: Static<typeof Send>[] = [];
	const retained = new Map<string, ScanResult>();
	const shared = standInValue<DaisyShared>({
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
	const publish = (next: ScanResult, requestKey: string) => {
		retained.set(next.scanId, next);
		const {
			scanId,
			machine,
			machineName,
			root,
			method,
			totalBytes,
			scannedAt,
			trigger,
			changedCount,
			totalDeltaBytes,
			truncated,
		} = next;
		shared.set({
			...shared.value,
			here: shared.value.here.map((peer) => ({ ...peer, name: scanId, selectedPath: null })),
			snapshot: {
				scanId,
				requestKey,
				machine,
				machineName,
				root,
				method,
				totalBytes,
				scannedAt,
				trigger,
				changedCount,
				totalDeltaBytes,
				truncated,
			},
		});
	};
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
				sendStandIn(session, async (args, conversation) => {
					assert.equal(conversation, ROOT_CONVERSATION);
					sent.push(args);
					await options.send?.(args, conversation);
				}),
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
										const result = options.scan
											? await options.scan(args)
											: resultFor(args.scanId, args.root, args.machine, args.depth);
										retained.set(result.scanId, result);
										return result;
									},
									cancel: async () => ({ cancelled: false }),
									lastResult: async () => {
										throw new Error("Read-only access must not request a private snapshot");
									},
									result: async ({ scanId }) => {
										reads.push(scanId);
										return retained.get(scanId) ?? null;
									},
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
									segment: async (args) => {
										guards.push(args);
										if (options.authorize && !(await options.authorize(args))) return null;
										const result = args.scanId ? retained.get(args.scanId) : undefined;
										const detail =
											result && segmentDetail(result.nodes, args.segmentId, undefined, args.limit);
										if (!result || !detail) return null;
										const {
											scanId,
											machine,
											machineName,
											root,
											scannedAt,
											totalBytes,
											capacityBytes,
											freeBytes,
										} = result;
										return {
											scanId,
											machine,
											machineName,
											root,
											scannedAt,
											totalBytes,
											capacityBytes,
											freeBytes,
											...detail,
											parent: detail.parent ?? null,
										};
									},
								};
							},
							{ admit: () => constant(allow({})) },
						);
						host.serve(
							DaisySession,
							(_params, _principal, _admitted, self) => ({
								shared: shared.watch(self),
								look: async () => ({ ok: true }),
								leave: async () => ({ ok: true }),
								setView: async () => ({ revision: 1, applied: true }),
							}),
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
	return { ...page, scans, reads, guards, sent, machines, publish };
}

it("scans the selected machine and draws the sunburst with largest entries", async (t) => {
	const { screen, user, scans, errors } = await mountDaisy(t);
	const scan = await screen.findByRole("button", { name: "Scan" });
	await user.click(scan);
	await screen.findByText(/100 MiB in \/home\/example/);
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

it("adopts only snapshots for the independent pane's exact raw root and options", async (t) => {
	const { screen, user, reads, publish } = await mountDaisy(t);
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	await user.click(document.querySelector("[data-daisy-follow-checkbox]")!);

	const sameFolder = resultFor("expanded-root", "~", thisDevice);
	publish(sameFolder, watchKey(thisDevice, "/home/example", watchOptions));
	await screen.findByText("expanded-root");
	publish(resultFor("different-depth", "~", thisDevice, 9), watchKey(thisDevice, "~", { ...watchOptions, depth: 9 }));
	await screen.findByText("different-depth");
	assert.deepEqual(reads, []);

	const matching = { ...resultFor("matching-request", "~", thisDevice), totalBytes: 120 * 1024 ** 2 };
	publish(matching, watchKey(thisDevice, "~", watchOptions));
	await screen.findByText(/120 MiB in \/home\/example/);
	assert.deepEqual(reads, ["matching-request"]);
});

it("drops a late scan and revokes an open preview even with another target available", async (t) => {
	const release = Promise.withResolvers<void>();
	t.after(() => release.resolve());
	const { screen, user, machines, sent } = await mountDaisy(t, {
		scan: async (args) => {
			if (args.machine === thisDevice) await release.promise;
			return resultFor(args.scanId, args.machine === thisDevice ? "/fixture/old" : "/fixture/current", args.machine);
		},
	});
	const picker = await screen.findByLabelText("Machine");
	machines.set({ rows: [rows[0]!, { ...rows[1]!, access: "use" }], moreAfter: false });
	fireEvent.change(await screen.findByLabelText("Folder to scan"), { target: { value: "/fixture/old" } });
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByRole("button", { name: "Cancel scan" });
	fireEvent.change(picker, { target: { value: watchHost } });
	fireEvent.change(await screen.findByLabelText("Folder to scan"), { target: { value: "/fixture/current" } });
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/fixture\/current/);
	release.resolve();
	await user.click(await screen.findByRole("button", { name: summaryTitle }));
	await screen.findByRole("dialog", { name: summaryTitle });
	assert.match(document.querySelector("[data-pane-send-preview]")?.textContent ?? "", /\/fixture\/current/);
	assert.equal(document.body.textContent?.includes("/fixture/old"), false);

	// First downgrade Use, then remove the source completely; neither can retain the chart or preview.
	machines.set({ rows, moreAfter: false });
	await screen.findByText(/Read only/);
	await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
	assert.equal(document.body.textContent?.includes("/fixture/current"), false);
	assert.equal((screen.getByLabelText("Folder to scan") as HTMLInputElement).value, "");
	assert.equal(sent.length, 0);
	machines.set({ rows: [rows[0]!], moreAfter: false });
	await screen.findByText("Choose a machine");
	assert.equal((picker as HTMLSelectElement).value, "");
	assert.ok(!screen.queryByRole("button", { name: summaryTitle }));
});

it("checks the exact segment at submit, cancels a late guard and safely retries", async (t) => {
	const allow = Promise.withResolvers<boolean>();
	const refuse = Promise.withResolvers<boolean>();
	t.after(() => {
		allow.resolve(false);
		refuse.resolve(false);
	});
	let attempt = 0;
	const { screen, user, guards, scans, sent } = await mountDaisy(t, {
		authorize: async () => {
			attempt++;
			if (attempt === 1) return allow.promise;
			if (attempt === 2) return refuse.promise;
			return true;
		},
	});
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	const segmentId = "/home/example/Videos";
	await user.click(document.querySelector('[data-daisy-segment="/home/example/Videos"] button')!);
	await user.click(await screen.findByRole("button", { name: askTitle }));
	await user.type(await screen.findByLabelText("Optional note"), "Cancelled draft");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => assert.equal(guards.length, 1));
	await user.keyboard("{Escape}");
	await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
	allow.resolve(true);

	await user.click(screen.getByRole("button", { name: askTitle }));
	const dialog = await screen.findByRole("dialog", { name: summaryTitle });
	const text = document.querySelector("[data-pane-send-preview]")?.textContent;
	assert.ok(text?.includes(JSON.stringify({ machine: thisDevice, scanId: scans[0]?.scanId, segmentId })));
	const note = await screen.findByLabelText<HTMLTextAreaElement>("Optional note");
	assert.equal(note.value, "");
	await user.type(note, "Review the folder size");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => {
		assert.equal(guards.length, 2);
		assert.equal(note.readOnly, true);
	});
	assert.equal(sent.length, 0);
	refuse.resolve(false);
	const alert = await screen.findByRole("alert");
	assert.match(alert.textContent ?? "", /This scan is no longer available to share/);
	assert.equal(sent.length, 0);
	assert.equal(note.value, "Review the folder size");
	const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
	// The refusal adds a row before the Popover repositions. Its presence does not mean the retry is ready to click.
	const retryPosition = () => {
		assert.ok(dialog.isConnected && retry.isConnected && !retry.disabled);
		assert.notEqual(retry.getAttribute("aria-disabled"), "true");
		const popup = dialog.getBoundingClientRect();
		const { x, y, width, height } = retry.getBoundingClientRect();
		assert.ok(retry.contains(document.elementFromPoint(x + width / 2, y + height / 2)));
		return [popup.x, popup.y, popup.width, popup.height, x, y, width, height].join(",");
	};
	await waitFor(async () => {
		const position = retryPosition();
		for (let frame = 0; frame < 2; frame++) {
			await new Promise(requestAnimationFrame);
			assert.equal(retryPosition(), position, "retry button and popover must be stable across frames");
		}
	});
	await user.click(retry);
	await waitFor(() => assert.equal(sent.length, 1));
	assert.deepEqual(
		guards,
		Array.from({ length: 3 }, () => ({
			workspace: session,
			machine: thisDevice,
			scanId: scans[0]?.scanId,
			segmentId,
			limit: 1,
		})),
	);
	const message = String(sent[0]?.parts[0]);
	assert.deepEqual(JSON.parse(message.split("\n")[1]!), { source: "Daisy", context: text });
	assert.match(message, /Review the folder size$/);
	assert.doesNotMatch(message, /Cancelled draft|Projects/);
});
