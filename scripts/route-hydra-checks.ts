#!/usr/bin/env bun
import { resolve } from "node:path";
import { isCommitSha } from "./lib/main-push-baseline.ts";
import { workspaceVersionChanges } from "./lib/workspace-lock-impact.ts";

// Keep these in sync with hydra.yml's trigger paths. The shared input is used
// by the archive smoke test through Hydra's metrics code.
const nativeInputs = new Set([
	".github/workflows/hydra.yml",
	"scripts/route-hydra-checks.ts",
	"scripts/lib/workspace-lock-impact.ts",
	"scripts/lib/main-push-baseline.ts",
	"shared/resource-dashboard/refresh.ts",
	"package.json",
	"BUN_VERSION",
	"NODE_VERSION",
	"LICENSE",
]);

export function shouldTestHydra(files: readonly string[], lockVersions: readonly string[] | undefined): boolean {
	if (
		files.some(
			(path) =>
				path === "plugins/hydra/skills/hydra-provision/SKILL.md" ||
				(!path.endsWith(".md") &&
					(nativeInputs.has(path) ||
						/^(tools\/hydra|plugins\/hydra|\.github\/actions\/setup-pinned-bun)\//.test(path))),
		)
	)
		return true;
	return files.includes("bun.lock") && (lockVersions === undefined || lockVersions.includes("hydra"));
}

export function routeHydra(cwd: string, event: string, base: string, head: string): boolean {
	if ((event !== "push" && event !== "pull_request") || !isCommitSha(base) || !isCommitSha(head)) return true;
	const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
	const common = git("merge-base", base, head);
	const ancestor = common.stdout.toString().trim();
	if (common.exitCode !== 0 || !isCommitSha(ancestor) || (event === "push" && ancestor !== base)) return true;
	const diff = git("diff", "--no-renames", "--name-only", "-z", ancestor, head, "--");
	if (diff.exitCode !== 0) return true;
	const files = diff.stdout.toString().split("\0").filter(Boolean);
	let versions: string[] | undefined;
	if (files.includes("bun.lock")) {
		const before = git("show", `${ancestor}:bun.lock`);
		const after = git("show", `${head}:bun.lock`);
		if (before.exitCode === 0 && after.exitCode === 0)
			versions = workspaceVersionChanges(before.stdout.toString(), after.stdout.toString());
	}
	return shouldTestHydra(files, versions);
}

if (import.meta.main) {
	const { EVENT_NAME = "", BASE_SHA = "", HEAD_SHA = "", GITHUB_OUTPUT } = process.env;
	const native = routeHydra(resolve(import.meta.dir, ".."), EVENT_NAME, BASE_SHA, HEAD_SHA);
	if (GITHUB_OUTPUT) await Bun.write(GITHUB_OUTPUT, `native=${native}\n`);
	console.log(native ? "Validate Hydra's native packages." : "No Hydra native inputs changed.");
}
