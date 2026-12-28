import { describe, expect, test } from "bun:test";
import { diffRange, planPluginChecks, selectPluginsForChangedFiles } from "./scripts/route-plugin-checks.ts";

describe("route-plugin-checks", () => {
	const slugs = ["alpha", "beta", "gamma"];

	test("routes single-plugin changes alongside catalog.json to that plugin only", () => {
		expect(selectPluginsForChangedFiles(["plugins/beta/server.ts", "catalog.json"], slugs)).toEqual(["beta"]);
	});

	test("routes shared source and script changes to all plugins", () => {
		expect(selectPluginsForChangedFiles(["shared/workspace-finder/path-typeahead.tsx"], slugs)).toEqual(slugs);
		expect(selectPluginsForChangedFiles(["scripts/sync-catalog.ts", "plugins/alpha/web.tsx"], slugs)).toEqual(slugs);
	});

	test("routes docs-only and site-only diffs without plugin suites", () => {
		const site = [
			"README.md",
			"DESIGN.md",
			"PANE-CAPABILITIES.md",
			"plugins/beta/CHANGELOG.md",
			"plugins/beta/README.md",
			"plugins/beta/docs/agent-guide.md",
			"tools/hydra/README.md",
			"build.ts",
			"site-layout.test.ts",
			"scripts/site/previews.ts",
			"scripts/lib/catalog-order.ts",
			"shared/README.md",
			"shared/send-to-agent/README.md",
			"shared/metric-grid/preview/index.ts",
			"shared/target-picker/preview/client.ts",
			"shared/target-picker/preview/style.css",
			"assets/screenshots/demo.png",
		];
		expect(selectPluginsForChangedFiles(site, slugs)).toEqual([]);
		expect(selectPluginsForChangedFiles([...site, "plugins/alpha/web.tsx"], slugs)).toEqual(["alpha"]);
		for (const file of [
			"shared/send-to-agent/messages.ts",
			"shared/target-picker/preview.ts",
			"plugins/deleted/web.tsx",
			"bun.lock",
			"catalog.json",
			"scripts/generate-icons.ts",
			".github/workflows/build.yml",
		]) {
			expect(selectPluginsForChangedFiles([...site, file], slugs)).toEqual(slugs);
		}
		expect(selectPluginsForChangedFiles([], slugs)).toEqual(slugs);
	});

	test("builds one test shard per selected plugin for small PRs", () => {
		expect(planPluginChecks("pull_request", ["plugins/beta/server.ts", "catalog.json"], slugs)).toEqual({
			plugins: "beta",
			siteOnly: false,
			matrix: { include: [{ shard: 1, plugins: "beta" }] },
		});
		expect(
			planPluginChecks("pull_request", ["plugins/gamma/web.tsx", "plugins/alpha/web.tsx"], slugs).matrix.include,
		).toEqual([
			{ shard: 1, plugins: "alpha" },
			{ shard: 2, plugins: "gamma" },
		]);
	});

	test("splits the full test set into at most four nonempty, disjoint shards", () => {
		const all = Array.from({ length: 23 }, (_, i) => `plugin${i.toString().padStart(2, "0")}`);
		for (const [event, files] of [
			["push", ["plugins/plugin00/web.tsx"]],
			["pull_request", ["shared/component.ts"]],
			["pull_request", []], // If the diff is unavailable, test everything.
			["workflow_dispatch", []],
		] as const) {
			const plan = planPluginChecks(event, files, all);
			expect(plan.siteOnly).toBe(false);
			expect(plan.plugins).toBe(all.join(","));
			const groups = plan.matrix.include.map(({ plugins }) => plugins.split(","));
			expect(groups.map((group) => group.length)).toEqual([6, 6, 6, 5]);
			expect(groups.flat()).toEqual(all);
		}
	});

	test("does not start any plugin test shard for site-only PRs or pushes", () => {
		for (const event of ["pull_request", "push"]) {
			expect(planPluginChecks(event, ["plugins/beta/README.md"], slugs)).toEqual({
				plugins: "",
				siteOnly: true,
				matrix: { include: [] },
			});
		}
	});

	test("uses a merge base for PRs and the full before/after range for pushes", () => {
		const a = "a".repeat(40),
			b = "b".repeat(40);
		expect(diffRange("pull_request", a, b)).toBe(`${a}...${b}`);
		expect(diffRange("push", a, b)).toBe(`${a}..${b}`);
		expect(diffRange("push", "0".repeat(40), b)).toBeUndefined();
		expect(diffRange("push", a, "")).toBeUndefined();
		expect(diffRange("workflow_dispatch", a, b)).toBeUndefined();
	});
});
