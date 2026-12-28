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
			"plugins/beta/docs/help.md",
			"tools/hydra/README.md",
			"docs/pages.md",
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
		expect(selectPluginsForChangedFiles([...site, "catalog.json"], slugs)).toEqual([]);
		expect(selectPluginsForChangedFiles([...site, "catalog.json", "plugins/alpha/web.tsx"], slugs)).toEqual([
			"alpha",
		]);
		expect(selectPluginsForChangedFiles(["catalog.json"], slugs)).toEqual(slugs);
		for (const file of [
			"shared/send-to-agent/messages.ts",
			"shared/target-picker/preview.ts",
			"plugins/deleted/web.tsx",
			"bun.lock",
			"shared/metric-grid/test/fixture.md",
			"runtime-data.md",
			"scripts/generate-icons.ts",
			".github/workflows/build.yml",
		]) {
			expect(selectPluginsForChangedFiles([...site, file], slugs)).toEqual(slugs);
		}
		expect(selectPluginsForChangedFiles([], slugs)).toEqual(slugs);
	});

	test("keeps packaged skill Markdown and plugin fixtures in the plugin checks", () => {
		const plugins = [...slugs, "hydra"];
		const docs = ["README.md", "plugins/hydra/README.md", "catalog.json"];
		for (const path of [
			"plugins/hydra/docs/hydra-provision.md",
			"plugins/hydra/skills/hydra-provision/SKILL.md",
			"plugins/hydra/test/fixtures/example.md",
			"plugins/hydra/vendor/PROVENANCE.md",
		]) {
			const pr = planPluginChecks("pull_request", [...docs, path], plugins);
			expect(pr.siteOnly).toBe(false);
			expect(pr.plugins).toBe("hydra");
			expect(pr.matrix.include).toEqual([{ shard: 1, plugins: "hydra" }]);
			expect(planPluginChecks("push", [...docs, path], plugins).plugins).toBe(plugins.join(","));
		}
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
			["pull_request", ["catalog.json"]],
			["pull_request", ["README.md", "catalog.json", "shared/component.ts"]],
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
			for (const docs of [
				["README.md"],
				["plugins/beta/README.md"],
				["plugins/beta/CHANGELOG.md", "catalog.json"],
				["plugins/beta/docs/agent-guide.md"],
				["docs/design.md"],
			]) {
				expect(planPluginChecks(event, docs, slugs)).toEqual({
					plugins: "",
					siteOnly: true,
					matrix: { include: [] },
				});
			}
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
