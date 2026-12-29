// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { FilesPane } from "@earendil-works/pi-roam/v1/web/files";
import { SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { fixturePage } from "../../../shared/test/component.ts";
import { listSegments, type ScanResult, type SegmentSort } from "../contract.ts";
import web, { DaisyResultView } from "../web.tsx";

const viewport = { width: 1200, height: 900, phone: false };
const root = "/fixture";
const longName = `long-${"b".repeat(230)}`;
const longPath = `${root}/${longName}`;
const sample: ScanResult = {
	scanId: "fixture-result-1",
	machine: "fixture-machine",
	machineName: "Fixture machine",
	root,
	method: "walk",
	totalBytes: 1000,
	capacityBytes: 4000,
	freeBytes: 2000,
	scannedAt: "2026-12-29T10:00:00.000Z",
	depth: 6,
	nodes: [
		{ path: root, name: root, parent: -1, size: 1000, kind: "dir", depth: 0, partial: true },
		{ path: longPath, name: longName, parent: 0, size: 600, kind: "dir", depth: 1, partial: true },
		{ path: `${longPath}/nested`, name: "nested", parent: 1, size: 300, kind: "dir", depth: 2, partial: true },
	],
	truncated: true,
	skipped: 0,
	warnings: [],
	trigger: "manual",
	previousScanId: null,
	changedCount: 0,
	totalDeltaBytes: 0,
	changed: [],
};

const pageResult: ScanResult = {
	...sample,
	truncated: false,
	nodes: [
		{ ...sample.nodes[0]!, size: 30000, partial: false },
		...Array.from({ length: 225 }, (_, index) => {
			const name = `entry-${String(index).padStart(3, "0")}`;
			return {
				path: `${root}/${name}`,
				name,
				parent: 0,
				size: index + 10,
				kind: "dir",
				depth: 1,
				partial: false,
			} as const;
		}),
	],
};

async function openResult(t: TestContext, result: ScanResult) {
	const page = await fixturePage(
		{
			viewport,
			builtIns: ["things", "chrome", "preferences", "transcript"],
			facets: [{ name: "rcarmo.daisy", facet: web }],
		},
		context,
	);
	t.after(() => page.close(context));
	const opened: unknown[][] = [];
	const side = { area: "fixture-area", open: (...args: unknown[]) => opened.push(args) };
	function Harness() {
		const [snapshot, setSnapshot] = useState(result);
		const [search, setSearch] = useState("");
		const [sort, setSort] = useState<SegmentSort>("size");
		const [selection, select] = useState<{ path: string | null; zoom: readonly string[] }>({ path: null, zoom: [] });
		return (
			<SessionSideProvider value={side}>
				<button type="button" onClick={() => setSnapshot({ ...snapshot, scanId: "fixture-new-scan" })}>
					Replace scan snapshot
				</button>
				<div data-result-test-pane="" style={{ width: "720px" }}>
					<DaisyResultView
						result={snapshot}
						search={search}
						onSearch={setSearch}
						sort={sort}
						onSort={setSort}
						selectedPath={selection.path}
						zoomPath={selection.zoom}
						onSelectSegment={(path, zoom) => select({ path, zoom })}
					/>
				</div>
			</SessionSideProvider>
		);
	}
	page.render(<Harness />);
	return { ...page, opened };
}

it("pages beyond the agent limit and resets on filter, sort and a new scan", async (t) => {
	const { screen, user, errors } = await openResult(t, pageResult);
	const paths = () =>
		[...document.querySelectorAll("[data-daisy-segment]")].map((row) => row.getAttribute("data-daisy-segment"));
	assert.equal(listSegments(pageResult.nodes, { limit: 500 }).segments.length, 200);
	await screen.findByText("1–50 of 225 segments");
	const next = screen.getByRole("button", { name: "Next page" });
	const previous = screen.getByRole("button", { name: "Previous page" });
	const seen = [...paths()];
	next.focus();
	for (const range of ["51–100", "101–150", "151–200", "201–225"]) {
		await user.keyboard("{Enter}");
		await screen.findByText(`${range} of 225 segments`);
		seen.push(...paths());
	}
	assert.deepEqual(
		seen,
		pageResult.nodes
			.slice(1)
			.reverse()
			.map((node) => node.path),
	);
	assert.equal(next.getAttribute("aria-disabled"), "true");
	assert.ok(document.activeElement === next);
	await user.keyboard("{Enter}");
	assert.equal(paths().length, 25);
	await user.click(previous);
	await screen.findByText("151–200 of 225 segments");

	const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search segments" });
	await user.type(search, "entry-00");
	await waitFor(() => assert.equal(paths().length, 10));
	assert.ok(!screen.queryByRole("button", { name: "Next page" }));
	await user.click(screen.getByRole("button", { name: "Clear segment search" }));
	await screen.findByText("1–50 of 225 segments");
	assert.ok(document.activeElement === search);

	await user.click(screen.getByRole("button", { name: "Next page" }));
	await screen.findByText("51–100 of 225 segments");
	await user.click(screen.getByRole("button", { name: "Name" }));
	await screen.findByText("1–50 of 225 segments");
	assert.equal(paths()[0], `${root}/entry-000`);
	await user.click(screen.getByRole("button", { name: "Size" }));
	await screen.findByText("1–50 of 225 segments");
	assert.equal(paths()[0], `${root}/entry-224`);

	await user.click(screen.getByRole("button", { name: "Next page" }));
	await screen.findByText("51–100 of 225 segments");
	await user.click(screen.getByRole("button", { name: "Replace scan snapshot" }));
	await screen.findByText("1–50 of 225 segments");
	assert.deepEqual(errors, []);
});

it("names the zoom and scan denominators and warns about incomplete sizes", async (t) => {
	const { screen, errors } = await openResult(t, sample);
	await screen.findByText("Partial scan: some sizes may be missing.");
	await screen.findByText("Scan limited: some entries are not shown.");
	assert.ok(!screen.queryByText(/totals still cover/));
	const chart = within(document.querySelector<HTMLElement>("[data-sunburst]")!);
	const top = chart.getByRole("button", { name: (name) => name.includes(`60% of ${root} — ${longPath}`) });
	fireEvent.click(top);
	await chart.findByRole("button", { name: (name) => name.includes(`50% of ${longPath} — ${longPath}/nested`) });
	await screen.findByText(`${longPath} · 600 B · 60% of measured total`);
	assert.deepEqual(errors, []);
});

it("fits a narrow result pane, preserves long search paths and confirms only successful copies", async (t) => {
	const { behavior, screen, user, opened, errors } = await openResult(t, sample);
	const write = Promise.withResolvers<void>();
	t.after(() => write.resolve());
	let attempt = 0;
	const clipboard = t.mock.method(navigator.clipboard, "writeText", async () => {
		if (++attempt === 1) throw new DOMException("Refused", "NotAllowedError");
		await write.promise;
	});
	const search = await screen.findByRole<HTMLInputElement>("searchbox", { name: "Search segments" });
	search.focus();
	await user.type(search, longPath);
	assert.equal(search.value, longPath);
	assert.equal(screen.getAllByRole("button", { name: /^Copy path:/ }).length, 2);
	const pane = document.querySelector<HTMLElement>("[data-result-test-pane]")!;
	const row = document.querySelector<HTMLElement>(`[data-daisy-segment="${longPath}"]`)!;
	const inspect = row.querySelector<HTMLButtonElement>("button")!;
	const copy = within(row).getByRole("button", { name: `Copy path: ${longPath}` });
	const open = within(row).getByRole("button", { name: `Open in Files: ${longPath}` });
	for (const width of [720, 282]) {
		pane.style.width = `${width}px`;
		for (const scheme of ["light", "dark"] as const) {
			await behavior.setViewport(viewport, scheme);
			assert.ok(document.activeElement === search);
			assert.equal(search.value, longPath);
			assert.ok(pane.scrollWidth <= pane.clientWidth + 1);
			const inspectRect = inspect.getBoundingClientRect();
			const openRect = open.getBoundingClientRect();
			if (width < 300) {
				assert.ok(inspectRect.width >= row.clientWidth - 1);
				assert.ok(openRect.top >= inspectRect.bottom);
			} else {
				assert.ok(openRect.left >= inspectRect.right);
			}
		}
	}
	await user.keyboard("{Escape}");
	assert.equal(search.value, "");
	assert.ok(document.activeElement === search);
	await user.click(open);
	assert.deepEqual(opened, [[FilesPane, { spot: { machine: sample.machine, path: longPath } }]]);

	await user.click(copy);
	await within(row).findByText("Could not copy the path to the clipboard.");
	assert.ok(!within(row).queryByText("Path copied."));
	await user.keyboard("{Enter}");
	await waitFor(() => assert.equal(copy.getAttribute("aria-busy"), "true"));
	assert.ok(document.activeElement === copy);
	assert.ok(!within(row).queryByText("Path copied."));
	write.resolve();
	await within(row).findByText("Path copied.");
	assert.ok(!within(row).queryByRole("alert"));
	assert.deepEqual(
		clipboard.mock.calls.map((call) => call.arguments),
		[[longPath], [longPath]],
	);
	assert.deepEqual(errors, []);
});
