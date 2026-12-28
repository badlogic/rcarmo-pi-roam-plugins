#!/usr/bin/env bun
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

// Prose and static site changes use the catalogue workflow, not plugin integration suites.
const siteFiles = new Set([
	"build.ts",
	"site-layout.test.ts",
	"scripts/lib/catalog-order.ts",
	"scripts/lib/catalog-theme.ts",
	"scripts/lib/social-cards.ts",
]);

function siteFile(file: string): boolean {
	return (
		file.endsWith(".md") ||
		siteFiles.has(file) ||
		/^(docs|assets\/screenshots|scripts\/site)\//.test(file) ||
		/^shared\/[a-z][a-z0-9-]*\/preview\/(?:index\.ts|client\.ts|style\.css)$/.test(file)
	);
}

export function selectPluginsForChangedFiles(changedFiles: readonly string[], allSlugs: readonly string[]): string[] {
	if (!changedFiles.length) return [...allSlugs];
	if (changedFiles.every(siteFile)) return [];
	const touched = new Set<string>();
	for (const file of changedFiles) {
		if (file === "catalog.json" || siteFile(file)) continue;
		const match = /^plugins\/([^/]+)\//.exec(file);
		if (match && allSlugs.includes(match[1]!)) {
			touched.add(match[1]!);
			continue;
		}
		return [...allSlugs];
	}
	return touched.size > 0 ? [...touched].sort() : [...allSlugs];
}

export function planPluginChecks(event: string, changedFiles: readonly string[], allSlugs: readonly string[]) {
	const selected = selectPluginsForChangedFiles(changedFiles, allSlugs);
	const siteOnly = changedFiles.length > 0 && selected.length === 0 && changedFiles.every(siteFile);
	// Keep the full integration suite on main whenever a runtime file changes.
	const plugins = event === "push" && !siteOnly ? allSlugs : selected;

	// Cap startup overhead on broad changes without running empty jobs on small PRs.
	const count = Math.min(4, plugins.length);
	const include = Array.from({ length: count }, (_, i) => ({
		shard: i + 1,
		plugins: plugins
			.slice(Math.ceil((i * plugins.length) / count), Math.ceil(((i + 1) * plugins.length) / count))
			.join(","),
	}));
	return { plugins: plugins.join(","), siteOnly, matrix: { include } };
}

export function diffRange(event: string, base: string, head: string): string | undefined {
	const valid = (sha: string) => /^[0-9a-f]{40}$/.test(sha) && !/^0+$/.test(sha);
	if (!valid(base) || !valid(head)) return;
	if (event === "pull_request") return `${base}...${head}`;
	if (event === "push") return `${base}..${head}`;
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const entries = await readdir(join(root, "plugins"), { withFileTypes: true });
	const slugs = entries
		.filter((e) => e.isDirectory() && !e.name.startsWith("."))
		.map((e) => e.name)
		.sort();
	const { EVENT_NAME = "", BASE_SHA = "", HEAD_SHA = "", GITHUB_OUTPUT } = process.env;
	const range = diffRange(EVENT_NAME, BASE_SHA, HEAD_SHA);
	let files: string[] = [];
	if (range) {
		// See both ends of a rename. NUL separates paths even when a name contains a newline.
		const diff = Bun.spawnSync(["git", "diff", "--no-renames", "--name-only", "-z", range, "--"], { cwd: root });
		if (diff.exitCode === 0) files = diff.stdout.toString().split("\0").filter(Boolean);
	}
	const { plugins, siteOnly, matrix } = planPluginChecks(EVENT_NAME, files, slugs);
	if (GITHUB_OUTPUT) {
		await Bun.write(
			GITHUB_OUTPUT,
			`plugins=${plugins}\nsite_only=${siteOnly}\ntest_matrix=${JSON.stringify(matrix)}\n`,
		);
	}
	console.log(siteOnly ? "Site only: repository tests and static build" : `Plugin checks: ${plugins}`);
}
