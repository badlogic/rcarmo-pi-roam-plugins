// roam-test: server plugins/restic/test/snapshots-shot.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, invalid } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { Settings, useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { RepositoryKind, type RepositorySummary } from "../contract.ts";
import web, { RepositoryScreen } from "../web.tsx";
import { captureRestic } from "./snapshots-shot.node.ts";

const workspace = ids.workspace("restic-preview");
const repository = ids.thing("project-backups", RepositoryKind);
const prunePreviewId = "a8300e2d-a62c-4c55-834e-0e22e028f020";
const snapshotId = "a4f2c83d108b5e9f20cd4066efd012a97610a70ffa6fb57b262de93cb350e814";
const summary: RepositorySummary = {
	configRevision: 7,
	repository: "/srv/restic/projects",
	machine: ids.thing("build-box", Machine),
	paths: ["/srv/projects"],
	retention: { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 },
	credentialConfigured: true,
	running: null,
	progress: null,
	snapshotsAt: Date.parse("2026-12-28T10:16:00Z"),
	snapshots: [
		{
			id: snapshotId,
			shortId: snapshotId.slice(0, 8),
			time: "2026-12-28T10:14:08Z",
			hostname: "build-box",
			paths: ["/srv/projects", "/srv/build-manifests"],
			tags: ["daily", "projects"],
		},
		{
			id: "c7126ebb".padEnd(64, "f"),
			shortId: "c7126ebb",
			time: "2026-12-27T10:09:25Z",
			hostname: "build-box",
			paths: ["/srv/projects"],
			tags: [],
		},
	],
	history: [
		{
			kind: "backup",
			startedAt: Date.parse("2026-12-28T10:12:00Z"),
			finishedAt: Date.parse("2026-12-28T10:14:08Z"),
			ok: true,
			exitCode: 0,
			summary: "Snapshot a4f2c83d · 42 files",
			trigger: "scheduled",
		},
	],
};

function Snapshots() {
	const hold = useThing(RepositoryKind, workspace, repository, ["summary"] as const);
	return hold.kind === "ready" ? (
		<div style={{ maxWidth: "54rem", margin: "1.5rem auto", paddingInline: "1rem" }}>
			<h1>Project backups</h1>
			<RepositoryScreen held={hold.held} />
		</div>
	) : null;
}

it("shows full cached details to viewers and pins restore and prune to the reviewed revision", async (test) => {
	const sample = standInValue(summary);
	const seen: unknown[] = [];
	let previewHasMatches = true;
	const unexpected = async () => {
		throw new Error("This fixture only reviews restores and pruning");
	};
	const page = await fixturePage(
		{
			viewport: DESKTOP,
			builtIns: ["things", "chrome", "preferences", "transcript", "mentions", "environments"],
			facets: [{ name: "rcarmo.restic", facet: web }],
			tree: {
				workspace,
				kind: ids.kind("pi.things.pi"),
				name: "Pi",
				things: [
					{
						thing: repository,
						kind: RepositoryKind.name,
						name: "Project backups",
						ticks: ["read", "run", "destructive", "edit"],
					},
				],
			},
			serve: [
				standIn(RepositoryKind, ({ self }) => ({
					summary: () => sample.watch(self),
					schedule: () => self.derive([], () => null),
					scheduleAudit: () => self.derive([], () => []),
					setSchedule: unexpected,
					pauseSchedule: unexpected,
					fireScheduledBackup: unexpected,
					backup: unexpected,
					check: unexpected,
					listSnapshots: unexpected,
					init: unexpected,
					setRepository: unexpected,
					setCredential: unexpected,
					clearCredential: unexpected,
					restore: async (input) => {
						seen.push(input);
						throw invalid("args", "Restic: choose a new folder");
					},
					previewPrune: async (input) => {
						seen.push(input);
						return {
							previewId: previewHasMatches ? prunePreviewId : null,
							expiresAt: Date.now() + 60_000,
							snapshotIds: previewHasMatches ? [snapshotId] : [],
						};
					},
					forgetPrune: async (input) => {
						seen.push(input);
						throw invalid("args", "Restic: review the updated retention policy");
					},
				})),
			],
		},
		context,
	);
	test.after(() => page.close(context));
	await page.render(<Snapshots />);
	await page.screen.findByText(/Scheduled · Succeeded/);
	const details = await page.screen.findByRole("button", { name: "Details for snapshot a4f2c83d" });
	details.focus();
	await page.user.keyboard("{Enter}");
	await page.screen.findByText(snapshotId);
	assert.ok(page.screen.getByText("/srv/build-manifests"));
	assert.ok(page.screen.getByText("daily, projects"));
	for (const scheme of ["light", "dark"] as const) {
		await page.behavior.setViewport(DESKTOP, scheme);
		assert.equal(details.getAttribute("aria-expanded"), "true");
		await captureRestic(scheme);
		await page.behavior.setViewport(PHONE, scheme);
		assert.equal(document.documentElement.scrollWidth <= document.documentElement.clientWidth, true);
	}
	const restore = page.screen.getByRole("button", { name: "Restore snapshot a4f2c83d" });
	await page.user.click(restore);
	const target = await page.screen.findByRole("textbox", { name: "New restore folder (absolute path)" });
	assert.equal(page.screen.queryByRole("checkbox", { name: /overwrite/i }), null);
	await page.user.type(target, "/srv/restore");
	await page.behavior.setViewport(PHONE, "light");
	assert.equal(document.activeElement === target, true);
	assert.equal((target as HTMLInputElement).value, "/srv/restore");
	await page.user.type(page.screen.getByRole("textbox", { name: "Type a4f2c83d to confirm" }), "a4f2c83d");
	sample.set({ ...summary, configRevision: 8 });
	await page.user.click(page.screen.getByRole("button", { name: "Restore" }));
	await page.screen.findByText(/choose a new folder/);
	assert.deepEqual(seen, [{ snapshotId, expectedRevision: 7, target: "/srv/restore", confirm: "a4f2c83d" }]);
	await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
	await waitFor(() => assert.equal(document.activeElement === restore, true));
	page.behavior.setTicks(repository, ["read"]);
	await waitFor(() => assert.equal(page.screen.queryByRole("button", { name: "Restore snapshot a4f2c83d" }), null));
	assert.ok(page.screen.getByText(snapshotId));
	page.behavior.setTicks(repository, ["read", "run", "destructive", "edit"]);
	await page.render(<Settings target={{ kind: "thing", workspace, thing: repository }} />);
	await page.user.click(await page.screen.findByRole("button", { name: "Review pruning…" }));
	assert.ok(await page.screen.findByRole("list", { name: "Reviewed snapshot IDs" }));
	assert.ok(page.screen.getByText(snapshotId));
	assert.deepEqual(seen.at(-1), { expectedRevision: 8 });
	await page.user.type(await page.screen.findByRole("textbox", { name: "Type prune to confirm" }), "prune");
	sample.set({ ...summary, configRevision: 9, retention: { ...summary.retention, keepLast: 3 } });
	await page.user.click(page.screen.getByRole("button", { name: "Forget and prune" }));
	await page.screen.findByText(/review the updated retention policy/);
	assert.deepEqual(seen.at(-1), { confirm: "prune", expectedRevision: 8, previewId: prunePreviewId });
	await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
	previewHasMatches = false;
	await page.user.click(page.screen.getByRole("button", { name: "Review pruning…" }));
	await page.screen.findByText(/found no snapshots to remove/i);
	assert.equal(page.screen.queryByRole("button", { name: "Forget and prune" }), null);
	assert.deepEqual(page.errors, []);
});
