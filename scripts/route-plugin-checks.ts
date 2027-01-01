#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { isCommitSha, lastValidatedMainPush, type ReadActions, readActions } from "./lib/main-push-baseline.ts";

const slugPattern = /^[a-z][a-z0-9]*$/u;

export function selectPluginsForChangedFiles(files: readonly string[], allSlugs: readonly string[]) {
	const known = new Set(allSlugs);
	const affected = new Set<string>();
	for (const file of files) {
		const match = /^plugins\/([a-z][a-z0-9]*)\/([\s\S]+)$/u.exec(file);
		if (!match || !known.has(match[1]!)) continue;
		const path = match[2]!;
		// Ordinary catalogue prose isn't a plugin suite input. Packaged skills and
		// tests (including Markdown fixtures) aren't covered by this exception.
		if (
			file !== "plugins/hydra/docs/hydra-provision.md" &&
			/^(?:(?:README|CHANGELOG)\.md|docs\/[\s\S]*\.md)$/u.test(path)
		)
			continue;
		affected.add(match[1]!);
	}
	return [...affected].sort();
}

const siteInputs = new Set([
	"build.ts",
	"catalog.json",
	"DESIGN.md",
	"scripts/generate-icons.ts",
	"scripts/lib/catalog-order.ts",
	"scripts/lib/catalog-theme.ts",
	"scripts/lib/social-cards.ts",
	"scripts/lib/markdown-comments.ts",
	"shared/kurowire-MIT.txt",
]);
export function affectsSite(file: string, shipped: ReadonlySet<string>) {
	if (siteInputs.has(file)) return true;
	if (file.startsWith("book/") || /^assets\/(?:icons|screenshots)\//u.test(file)) return true;
	if (/^scripts\/site\//u.test(file) && !/\.test\.[cm]?[jt]sx?$/u.test(file)) return true;
	if (/^shared\/[a-z][a-z0-9-]*\/(?:README\.md|preview\/(?:index\.ts|client\.ts|style\.css))$/u.test(file))
		return true;
	const plugin = /^plugins\/([a-z][a-z0-9]*)\/(?:README\.md|CHANGELOG\.md|icon\.svg)$/u.exec(file)?.[1];
	return plugin !== undefined && shipped.has(plugin);
}

export function planChecks(
	event: string,
	files: readonly string[],
	publishedFiles: readonly string[],
	slugs: readonly string[],
	previewInputs: ReadonlySet<string> = new Set(),
) {
	const selected = selectPluginsForChangedFiles(files, slugs);
	const shipped = new Set(slugs);
	const siteChanged = publishedFiles.some((file) => affectsSite(file, shipped) || previewInputs.has(file));
	return {
		plugins: selected.join(","),
		matrix: { include: selected.map((plugin) => ({ plugin })) },
		sharedChecks: files.some(
			(file) =>
				file.startsWith("shared/") ||
				file === "scripts/test-shared-components.ts" ||
				["BUN_VERSION", "NODE_VERSION", "bunfig.toml", "bun.lock", "package.json"].includes(file),
		),
		siteCheck: siteChanged || files.includes("site-layout.test.ts"),
		publish: event !== "pull_request" && siteChanged,
	};
}

function gitReader(cwd: string) {
	return (...args: string[]): string | undefined => {
		const git = Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
		return git.exitCode === 0 ? git.stdout.toString() : undefined;
	};
}

function changedPaths(git: ReturnType<typeof gitReader>, base: string, head: string) {
	// Don't coalesce renames: both the removed and added paths affect surviving plugins.
	return git("diff", "--no-renames", "--name-only", "-z", base, head, "--")?.split("\0").filter(Boolean);
}

/** Collect literal local imports reachable from real preview entries at either
 * committed endpoint. Do not scan plugin consumers: usage and rank are snapshots
 * of a genuine site publish, not reasons to publish on their own. */
function sharedPreviewInputs(git: ReturnType<typeof gitReader>, commit: string) {
	const tree = git("ls-tree", "-r", "--name-only", "-z", commit, "--", "shared", "scripts/site");
	if (tree === undefined) throw new Error("Cannot read the preview input tree");
	const files = new Set(tree.split("\0").filter(Boolean));
	const visited = new Set<string>();
	const scanner = new Bun.Transpiler({ loader: "tsx" });
	const visit = (file: string) => {
		if (visited.has(file)) return;
		visited.add(file);
		if (!/\.(?:css|[cm]?[jt]sx?)$/u.test(file)) return;
		const text = git("show", `${commit}:${file}`);
		if (text === undefined) throw new Error(`Cannot read preview input ${file}`);
		const imports = file.endsWith(".css")
			? [...text.matchAll(/(?:@import\s+(?:url\(\s*)?|url\(\s*)["']?([^"'\s);]+)/gu)].map((m) => m[1]!)
			: scanner.scanImports(text).map(({ path }) => path);
		for (const name of imports) {
			if (!/^\.\.?\//u.test(name)) continue;
			const path = posix.join(posix.dirname(file), name.split(/[?#]/u)[0]!);
			const stem = path.replace(/\.jsx?$/u, "");
			const candidates = [path, `${stem}.ts`, `${stem}.tsx`, `${path}/index.ts`];
			const local = candidates.find((item) => files.has(item));
			if (local) visit(local);
			// A preview path that leaves these trees (or was removed) is surfaced by
			// the site build whenever its importing entry changes.
		}
	};
	for (const file of files)
		if (/^shared\/[a-z][a-z0-9-]*\/preview\/(?:index\.ts|client\.ts|style\.css)$/u.test(file)) visit(file);
	return visited;
}

export function deployedSource(cwd: string, head: string) {
	const git = gitReader(cwd);
	// The authenticated checkout fetches this fixed ref from the repository. No
	// user-supplied refs and no Pages content is checked out or executed.
	const message = git("show", "-s", "--format=%B", "refs/remotes/origin/gh-pages", "--");
	const source = /^deploy: ([0-9a-f]{40})\n+$/u.exec(message ?? "")?.[1];
	if (!isCommitSha(head) || !isCommitSha(source) || git("merge-base", "--is-ancestor", source, head) === undefined) {
		throw new Error("Cannot verify the deployed Pages source as an ancestor of main; refusing site routing.");
	}
	return source;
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
) {
	const git = gitReader(cwd);
	if (!isCommitSha(head) || git("rev-parse", "--verify", "HEAD")?.trim() !== head) {
		throw new Error("Cannot verify the checkout matches the requested commit.");
	}
	let base: string | undefined;
	if (event === "pull_request" && isCommitSha(prBase)) {
		base = git("merge-base", "--all", prBase, head)?.trim();
	} else if ((event === "push" || event === "workflow_dispatch") && ref === "refs/heads/main") {
		base = await lastValidatedMainPush(repository, read);
		if (!isCommitSha(base) || git("merge-base", "--is-ancestor", base, head) === undefined) {
			throw new Error("No independently validated main push ancestor is available; refusing plugin routing.");
		}
	}
	if (!isCommitSha(base)) throw new Error("No unique trusted diff base for this event; refusing plugin routing.");
	const files = changedPaths(git, base, head);
	const publishedBase = event === "pull_request" ? base : deployedSource(cwd, head);
	const publishedFiles = publishedBase === base ? files : changedPaths(git, publishedBase, head);
	if (!files || !publishedFiles) throw new Error("Cannot verify both source diffs; refusing routing.");
	const previewInputs = publishedFiles.some((file) => file.startsWith("shared/"))
		? new Set([...sharedPreviewInputs(git, publishedBase), ...sharedPreviewInputs(git, head)])
		: new Set<string>();
	return { base, publishedBase, files, publishedFiles, previewInputs };
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const slugs = (await readdir(join(root, "plugins"), { withFileTypes: true }))
		.filter(
			(entry) =>
				entry.isDirectory() &&
				slugPattern.test(entry.name) &&
				existsSync(join(root, "plugins", entry.name, "plugin.json")),
		)
		.map(({ name }) => name)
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
		GITHUB_STEP_SUMMARY,
	} = process.env;
	delete process.env.GITHUB_ACTIONS_READ_TOKEN;
	const { base, publishedBase, files, publishedFiles, previewInputs } = await changedFilesForEvent(
		root,
		{ event: EVENT_NAME, ref: GITHUB_REF, repository: GITHUB_REPOSITORY, prBase: PR_BASE_SHA, head: HEAD_SHA },
		readActions(GITHUB_API_URL, GITHUB_ACTIONS_READ_TOKEN),
	);
	const { plugins, matrix, sharedChecks, siteCheck, publish } = planChecks(
		EVENT_NAME,
		files,
		publishedFiles,
		slugs,
		previewInputs,
	);
	if (GITHUB_OUTPUT)
		await Bun.write(
			GITHUB_OUTPUT,
			`plugins=${plugins}\ntest_matrix=${JSON.stringify(matrix)}\nshared_checks=${sharedChecks}\nsite_check=${siteCheck}\npublish=${publish}\n`,
		);
	const summary = `Validation base: ${base}\nPages diff base: ${publishedBase}\nDirect plugin checks: ${plugins || "none"}\nShared checks: ${sharedChecks}\nSite checks: ${siteCheck}\nPublish: ${publish}\n`;
	if (GITHUB_STEP_SUMMARY)
		await Bun.write(GITHUB_STEP_SUMMARY, `${await Bun.file(GITHUB_STEP_SUMMARY).text()}\n${summary}`);
	console.log(summary);
}
