#!/usr/bin/env bun
import { readdir } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { isCommitSha, lastValidatedMainPush, type ReadActions, readActions } from "./lib/main-push-baseline.ts";
import { dependencyUnit, type PluginDependencies, readPluginDependencies } from "./lib/plugin-dependencies.ts";
import { workspaceVersionChanges } from "./lib/workspace-lock-impact.ts";

// Prose, static site changes and repository-only tests do not need plugin integration suites.
const siteFiles = new Set([
	"AGENTS.md",
	"DESIGN.md",
	"PANE-CAPABILITIES.md",
	"PATCHES.md",
	"README.md",
	"build.ts",
	"catalog-contrast.test.ts",
	"catalog-markdown.test.ts",
	"icons.test.ts",
	"route-plugin-checks.test.ts",
	"site-layout.test.ts",
	"sync-catalog.test.ts",
	"triage-issue.test.ts",
	"scripts/lib/catalog-order.ts",
	"scripts/lib/catalog-theme.ts",
	"scripts/lib/social-cards.ts",
	".pi/skills/plugin-docs/SKILL.md",
	"demo-data/README.md",
	"shared/README.md",
	"shared/saved-connection/credential-cleanup.md",
	"tools/hydra/README.md",
	"tools/hydra/forwarding.md",
	"tools/hydra/installation.md",
]);

// These affect the common toolchain, runner or trust in the routing decision.
const globalInputs = new Set([
	"BUN_VERSION",
	"NODE_VERSION",
	"biome.json",
	"bun.lock",
	"bunfig.toml",
	"package.json",
	"scripts/check-plugins.ts",
	"scripts/lib/main-push-baseline.ts",
	"scripts/lib/plugin-dependencies.ts",
	"scripts/lib/workspace-lock-impact.ts",
	"scripts/route-plugin-checks.ts",
	"scripts/run-plugin-tests.ts",
	".github/workflows/build.yml",
]);

function siteFile(file: string): boolean {
	// Hydra's plugin integration verifies this topic against the skill shipped in its archive.
	if (file === "plugins/hydra/docs/hydra-provision.md") return false;
	return (
		siteFiles.has(file) ||
		/^plugins\/[a-z][a-z0-9]*\/(?:(?:README|CHANGELOG)\.md|docs\/[^/]+\.md)$/.test(file) ||
		/^(book|docs|assets\/screenshots|scripts\/site)\//.test(file) ||
		/^shared\/[a-z][a-z0-9-]*\/(?:README\.md|preview\/(?:index\.ts|client\.ts|style\.css))$/.test(file)
	);
}

/** An absent diff (or unavailable graph in CI) is not evidence that no plugin changed. */
export function selectPluginsForChangedFiles(
	changedFiles: readonly string[] | undefined,
	allSlugs: readonly string[],
	dependencies?: PluginDependencies,
): string[] {
	if (!changedFiles || (changedFiles.length > 0 && changedFiles.every((file) => file === "catalog.json"))) {
		return [...allSlugs];
	}
	const known = new Set(allSlugs);
	const touched = new Set<string>();
	const walked = new Set<string>();
	const visit = (key: string) => {
		if (walked.has(key)) return;
		walked.add(key);
		const slug = /^plugins\/([^/]+)$/.exec(key)?.[1];
		if (slug && known.has(slug)) touched.add(slug);
		for (const consumer of dependencies?.get(key) ?? []) visit(consumer);
	};
	for (const file of changedFiles) {
		if (globalInputs.has(file) || file.startsWith(".github/actions/")) return [...allSlugs];
		if (siteFile(file) || /^shared\/.*\.test\.[cm]?[jt]sx?$/.test(file)) {
			// An explicitly imported test or prose fixture still counts.
			visit(file);
			continue;
		}
		if (file === "catalog.json" || file === "scripts/test-shared-components.ts") continue;
		const unit = dependencyUnit(file);
		let hasConsumer = false;
		for (let key = file; key.includes("/"); key = posix.dirname(key)) {
			if (dependencies?.has(key)) hasConsumer = true;
			visit(key);
		}
		if (!file.includes("/")) {
			hasConsumer = dependencies?.has(file) ?? false;
			visit(file);
		}
		if (unit.startsWith("plugins/")) continue; // A removed plugin has no suite of its own.
		if (
			file.startsWith("tools/hydra/") ||
			file === "scripts/route-hydra-checks.ts" ||
			file === ".github/workflows/hydra.yml"
		) {
			visit("plugins/hydra");
			continue;
		}
		if (hasConsumer) continue;
		if (dependencies && /^shared\/(?:test\/|.*(?:\/test\/|\.test\.[cm]?[jt]sx?$))/.test(file)) continue;
		// An unreferenced runtime input may be dynamically located by a plugin.
		return [...allSlugs];
	}
	return [...touched].sort();
}

export function planPluginChecks(
	event: string,
	changedFiles: readonly string[] | undefined,
	allSlugs: readonly string[],
	dependencies?: PluginDependencies,
) {
	const plugins =
		event === "push" || event === "pull_request"
			? selectPluginsForChangedFiles(changedFiles, allSlugs, dependencies)
			: allSlugs;
	const siteOnly = plugins.length === 0;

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

/** Standalone shared suites can have changes without any affected plugin suite. */
export function needsSharedComponentChecks(files: readonly string[] | undefined, fullPluginRun: boolean): boolean {
	return (
		!files ||
		fullPluginRun ||
		files.some(
			(file) => file === "scripts/test-shared-components.ts" || (file.startsWith("shared/") && !siteFile(file)),
		)
	);
}

export function diffRange(event: string, base: string, head: string): string | undefined {
	if (!isCommitSha(base) || !isCommitSha(head)) return;
	if (event === "pull_request") return `${base}...${head}`;
	if (event === "push") return `${base}..${head}`;
}

export async function changedFilesForEvent(
	cwd: string,
	{
		event,
		ref,
		repository,
		prBase,
		head,
	}: { event: string; ref: string; repository: string; prBase: string; head: string },
	read: ReadActions,
): Promise<string[] | undefined> {
	const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
	let base = prBase;
	if (event === "push") {
		if (ref !== "refs/heads/main" || !isCommitSha(head)) return;
		const checkout = git("rev-parse", "--verify", "HEAD");
		if (checkout.exitCode !== 0 || checkout.stdout.toString().trim() !== head) return;
		// event.before may be a push that was cancelled, replaced, or failed. Only a
		// successfully checked ancestor can be the starting point for selective checks.
		const validated = await lastValidatedMainPush(repository, read);
		if (!validated || git("merge-base", "--is-ancestor", validated, head).exitCode !== 0) return;
		base = validated;
	}
	const range = diffRange(event, base, head);
	if (!range) return;
	// See both ends of a rename. NUL separates paths even when a name contains a newline.
	const diff = git("diff", "--no-renames", "--name-only", "-z", range, "--");
	if (diff.exitCode !== 0) return;
	const files = diff.stdout.toString().split("\0").filter(Boolean);
	if (!files.includes("bun.lock")) return files;

	// PR triple-dot diffs start before changes on the target branch. Compare the
	// lock blobs at the same endpoints used for the path list, not the current index.
	if (event === "pull_request") {
		const mergeBase = git("merge-base", "--all", base, head);
		base = mergeBase.stdout.toString().trim();
		if (mergeBase.exitCode !== 0 || !isCommitSha(base)) return files;
	}
	const before = git("show", `${base}:bun.lock`);
	const after = git("show", `${head}:bun.lock`);
	if (before.exitCode !== 0 || after.exitCode !== 0) return files;
	const bumps = workspaceVersionChanges(before.stdout.toString(), after.stdout.toString());
	if (!bumps) return files;
	return [
		...new Set([
			...files.filter((file) => file !== "bun.lock"),
			...bumps.map((slug) => `plugins/${slug}/package.json`),
		]),
	];
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const entries = await readdir(join(root, "plugins"), { withFileTypes: true });
	const slugs = entries
		.filter((e) => e.isDirectory() && /^[a-z][a-z0-9]*$/.test(e.name))
		.map((e) => e.name)
		.sort();
	const {
		EVENT_NAME = "",
		PR_BASE_SHA = "",
		HEAD_SHA = "",
		GITHUB_REF = "",
		GITHUB_REPOSITORY = "",
		GITHUB_API_URL = "",
		GITHUB_ACTIONS_READ_TOKEN = "",
		GITHUB_OUTPUT,
	} = process.env;
	// Only the API request needs the token; don't pass it on to Git child processes.
	delete process.env.GITHUB_ACTIONS_READ_TOKEN;
	const files = await changedFilesForEvent(
		root,
		{ event: EVENT_NAME, ref: GITHUB_REF, repository: GITHUB_REPOSITORY, prBase: PR_BASE_SHA, head: HEAD_SHA },
		readActions(GITHUB_API_URL, GITHUB_ACTIONS_READ_TOKEN),
	);
	if (files === undefined) console.log("No usable validated diff; running all plugin checks.");
	const dependencies = files?.length ? await readPluginDependencies(root, slugs, files) : undefined;
	const missingGraph = !!files?.length && !dependencies;
	if (missingGraph) console.log("Cannot read plugin dependencies; running all plugin checks.");
	const routedFiles = missingGraph ? undefined : files;
	const { plugins, siteOnly, matrix } = planPluginChecks(EVENT_NAME, routedFiles, slugs, dependencies);
	const sharedChecks = needsSharedComponentChecks(routedFiles, !siteOnly && plugins === slugs.join(","));
	if (GITHUB_OUTPUT) {
		await Bun.write(
			GITHUB_OUTPUT,
			`plugins=${plugins}\nsite_only=${siteOnly}\nshared_checks=${sharedChecks}\ntest_matrix=${JSON.stringify(matrix)}\n`,
		);
	}
	console.log(siteOnly ? "No affected plugin suites: repository tests and static build" : `Plugin checks: ${plugins}`);
}
