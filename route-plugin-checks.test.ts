import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lastValidatedMainPush, PUSH_VALIDATION_MARKER, readActions } from "./scripts/lib/main-push-baseline.ts";
import { readPluginDependencies } from "./scripts/lib/plugin-dependencies.ts";
import { workspaceVersionChanges } from "./scripts/lib/workspace-lock-impact.ts";
import {
	changedFilesForEvent,
	diffRange,
	needsSharedComponentChecks,
	planPluginChecks,
	selectPluginsForChangedFiles,
} from "./scripts/route-plugin-checks.ts";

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
			"book/memo.md",
			"book/figures/ia.json",
			"scripts/site/book/render-web.ts",
			"build.ts",
			"site-layout.test.ts",
			"scripts/site/previews.ts",
			"scripts/lib/catalog-order.ts",
			"shared/README.md",
			"shared/folder-terminal/README.md",
			"shared/plan-contract/preview/index.ts",
			"shared/steward-contract/preview/index.ts",
			"shared/usage-contract/README.md",
			"shared/send-to-agent/README.md",
			"shared/metric-grid/preview/index.ts",
			"shared/target-picker/preview/client.ts",
			"shared/target-picker/preview/style.css",
			"assets/screenshots/demo.png",
		];
		expect(selectPluginsForChangedFiles(site, slugs)).toEqual([]);
		for (const event of ["pull_request", "push"]) {
			const plan = planPluginChecks(
				event,
				["book/memo.md", "book/figures/ia.json", "scripts/site/book/render-web.ts"],
				slugs,
			);
			expect(plan.siteOnly).toBe(true);
			expect(plan.plugins).toBe("");
		}

		expect(selectPluginsForChangedFiles([...site, "catalog.json"], slugs)).toEqual([]);
		expect(selectPluginsForChangedFiles([...site, "catalog.json", "plugins/alpha/web.tsx"], slugs)).toEqual([
			"alpha",
		]);
		expect(selectPluginsForChangedFiles(["catalog.json"], slugs)).toEqual(slugs);
		for (const file of [
			"shared/send-to-agent/messages.ts",
			"shared/usage-contract.ts",
			"shared/target-picker/preview.ts",
			"bun.lock",
			"shared/metric-grid/test/fixture.md",
			"runtime-data.md",
			"scripts/generate-icons.ts",
			".github/workflows/build.yml",
		]) {
			expect(selectPluginsForChangedFiles([...site, file], slugs)).toEqual(slugs);
		}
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
			expect(planPluginChecks("push", [...docs, path], plugins)).toEqual(pr);
		}
	});

	test("routes one or several changed plugins on PRs and validated main pushes", () => {
		for (const event of ["pull_request", "push"]) {
			expect(planPluginChecks(event, ["plugins/beta/server.ts", "catalog.json"], slugs)).toEqual({
				plugins: "beta",
				siteOnly: false,
				matrix: { include: [{ shard: 1, plugins: "beta" }] },
			});
			expect(
				planPluginChecks(
					event,
					["plugins/gamma/web.tsx", "plugins/alpha/web.tsx", "plugins/gamma/worker.ts"],
					slugs,
				),
			).toEqual({
				plugins: "alpha,gamma",
				siteOnly: false,
				matrix: {
					include: [
						{ shard: 1, plugins: "alpha" },
						{ shard: 2, plugins: "gamma" },
					],
				},
			});
		}
	});

	test("routes standalone shared suite changes without starting plugin suites", () => {
		const consumers = new Map([["shared/viewport", new Set(["plugins/alpha"])]]);
		for (const file of ["shared/viewport/geometry.test.ts", "scripts/test-shared-components.ts"]) {
			expect(planPluginChecks("push", [file], slugs, consumers).plugins).toBe("");
			expect(needsSharedComponentChecks([file], false)).toBe(true);
		}
		expect(needsSharedComponentChecks(["shared/viewport/camera.ts"], false)).toBe(true);
		expect(needsSharedComponentChecks(["shared/README.md"], false)).toBe(false);
		expect(needsSharedComponentChecks(["plugins/beta/server.ts"], false)).toBe(false);
		expect(needsSharedComponentChecks(["NODE_VERSION"], true)).toBe(true);
		expect(needsSharedComponentChecks(undefined, false)).toBe(true);
	});

	test("separates a verified empty diff from an unavailable diff and a manual run", () => {
		const empty = { plugins: "", siteOnly: true, matrix: { include: [] } };
		for (const event of ["pull_request", "push"]) {
			expect(planPluginChecks(event, [], slugs)).toEqual(empty);
			expect(planPluginChecks(event, undefined, slugs).plugins).toBe(slugs.join(","));
		}
		for (const files of [undefined, [], ["README.md"], ["plugins/beta/server.ts"]]) {
			const manual = planPluginChecks("workflow_dispatch", files, slugs);
			expect(manual.plugins).toBe(slugs.join(","));
			expect(manual.siteOnly).toBe(false);
		}
	});

	test("splits the full test set into at most four nonempty, disjoint shards", () => {
		const all = Array.from({ length: 23 }, (_, i) => `plugin${i.toString().padStart(2, "0")}`);
		for (const event of ["pull_request", "push"]) {
			for (const files of [
				undefined,
				["package.json"],
				["bun.lock"],
				["BUN_VERSION"],
				["NODE_VERSION"],
				[".github/workflows/build.yml"],
				[".github/actions/setup-pinned-bun/action.yml"],
				["scripts/run-plugin-tests.ts"],
				["README.md", "catalog.json", "shared/component.ts"],
			]) {
				const plan = planPluginChecks(event, files, all);
				expect(plan.siteOnly).toBe(false);
				expect(plan.plugins).toBe(all.join(","));
				const groups = plan.matrix.include.map(({ plugins }) => plugins.split(","));
				expect(groups.map((group) => group.length)).toEqual([6, 6, 6, 5]);
				expect(groups.flat()).toEqual(all);
			}
		}
	});

	test("does not start a plugin shard for docs, site, or repository-test-only diffs", () => {
		for (const event of ["pull_request", "push"]) {
			for (const docs of [
				["README.md"],
				["plugins/beta/README.md"],
				["plugins/beta/CHANGELOG.md", "catalog.json"],
				["plugins/beta/docs/agent-guide.md"],
				["docs/design.md"],
				["route-plugin-checks.test.ts", "catalog-contrast.test.ts"],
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

const repository = "rcarmo/pi-roam-plugins";
const exampleSha = "a".repeat(40);
const completed = (name: string, conclusion = "success") => ({ name, conclusion, status: "completed" });
const attemptJobs = (siteOnly = false) => [
	{
		...completed("deploy"),
		steps: [completed(PUSH_VALIDATION_MARKER), completed("Deploy to GitHub Pages", "skipped")],
	},
	{
		...completed("build"),
		steps: [
			completed("Build the catalogue and run repository and site tests"),
			completed("Validate catalog, manifests, TypeScript, and Biome", siteOnly ? "skipped" : "success"),
			completed("Validate catalogue metadata for the site", siteOnly ? "success" : "skipped"),
		],
	},
	{
		...completed("Plugin tests (shard 1)", siteOnly ? "skipped" : "success"),
		steps: siteOnly ? [] : [completed("Run plugin test suites")],
	},
];
const pushRun = (head_sha = exampleSha) => ({
	id: 42,
	run_attempt: 2,
	path: ".github/workflows/build.yml",
	event: "push",
	head_branch: "main",
	status: "completed",
	conclusion: "success",
	repository: { full_name: repository },
	head_repository: { full_name: repository },
	head_sha,
});
const jobsPage = (jobs: ReturnType<typeof attemptJobs>, head_sha = exampleSha) => ({
	total_count: jobs.length,
	jobs: jobs.map((job) => ({ ...job, run_id: 42, run_attempt: 2, head_sha })),
});
const fixtureRead = (runs: unknown, jobs: unknown) => async (path: string) => {
	if (path.includes("/workflows/")) return { workflow_runs: runs };
	return jobs;
};

async function withHistory(
	run: (fixture: {
		dir: string;
		git: (...args: string[]) => string;
		commit: (name: string) => string;
	}) => Promise<void>,
) {
	const dir = await mkdtemp(join(tmpdir(), "plugin-route-history-"));
	try {
		const git = (...args: string[]) => {
			const res = Bun.spawnSync(
				[
					"git",
					"-c",
					"user.name=CI fixture",
					"-c",
					"user.email=ci@example.invalid",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				{ cwd: dir },
			);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			return res.stdout.toString().trim();
		};
		const commit = (name: string) => {
			git("add", ".");
			git("commit", "--allow-empty", "-qm", name);
			return git("rev-parse", "HEAD");
		};
		git("init", "-q", "--initial-branch=main", "--object-format=sha1");
		await run({ dir, git, commit });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const checkedHead = (sha: string, siteOnly = false) =>
	fixtureRead([pushRun(sha)], jobsPage(attemptJobs(siteOnly), sha));

async function writeFixture(dir: string, files: Record<string, string>) {
	for (const [relative, content] of Object.entries(files)) {
		const path = join(dir, relative);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
	}
}

describe("validated main push baseline", () => {
	test("reads only the latest main push and the exact successful attempt, including a validated stale tip", async () => {
		const paths: string[] = [];
		for (const siteOnly of [false, true]) {
			const read = fixtureRead([pushRun()], jobsPage(attemptJobs(siteOnly)));
			expect(
				await lastValidatedMainPush(repository, async (path) => {
					paths.push(path);
					return await read(path);
				}),
			).toBe(exampleSha);
		}
		const expected = [
			`repos/${repository}/actions/workflows/build.yml/runs?branch=main&event=push&status=success&per_page=1`,
			`repos/${repository}/actions/runs/42/attempts/2/jobs?per_page=100`,
		];
		expect(paths).toEqual([...expected, ...expected]);
	});

	test("rejects unsuccessful, manual, forked, foreign, or unavailable run records", async () => {
		const run = pushRun();
		for (const runs of [
			[],
			{},
			[{ ...run, status: "in_progress" }],
			[{ ...run, conclusion: "failure" }],
			[{ ...run, conclusion: "cancelled" }],
			[{ ...run, event: "workflow_dispatch" }],
			[{ ...run, event: "pull_request" }],
			[{ ...run, head_branch: "another-branch" }],
			[{ ...run, head_repository: { full_name: "somebody/fork" } }],
			[{ ...run, repository: { full_name: "somebody/other-repo" } }],
			[{ ...run, path: ".github/workflows/other.yml" }],
			[{ ...run, head_sha: "0".repeat(40) }],
			[{ ...run, run_attempt: 0 }],
		]) {
			expect(await lastValidatedMainPush(repository, fixtureRead(runs, jobsPage(attemptJobs())))).toBeUndefined();
		}
	});

	test("rejects truncated jobs pages, deploy-only retries, old marker-less runs and incorrect matrix results", async () => {
		const jobs = attemptJobs();
		const [deploy, build, shard] = jobs;
		const complete = jobsPage(jobs);
		for (const page of [
			{ ...complete, total_count: 101 }, // Do not trust a potentially incomplete page.
			{ ...complete, jobs: complete.jobs.map((job) => ({ ...job, run_attempt: 1 })) },
			jobsPage(jobs, "b".repeat(40)), // Never read results for a different commit.
			jobsPage([deploy!]), // A deploy-only retry is missing this attempt's checks.
			jobsPage([{ ...deploy!, steps: [completed("Deploy to GitHub Pages")] }, build!, shard!]),
			jobsPage([deploy!, build!]),
			jobsPage([deploy!, build!, { ...shard!, conclusion: "skipped" }]),
			jobsPage([deploy!, build!, { ...shard!, conclusion: "failure" }]),
			jobsPage([deploy!, build!, { ...shard!, steps: [completed("Run plugin test suites", "failure")] }]),
		]) {
			expect(await lastValidatedMainPush(repository, fixtureRead([pushRun()], page))).toBeUndefined();
		}
	});

	test("falls back for either API lookup failure without forwarding or exposing the token", async () => {
		const token = "fixture-not-a-real-token";
		const options: RequestInit[] = [];
		const read = readActions("https://api.example.invalid/", token, async (_url, init) => {
			options.push(init);
			return new Response(token, { status: 403 });
		});
		expect(await lastValidatedMainPush(repository, read)).toBeUndefined();
		expect(options).toHaveLength(1);
		expect(options[0]?.redirect).toBe("error");
		expect(new Headers(options[0]?.headers).get("authorization")).toBe(`Bearer ${token}`);
		await expect(read("some-path")).rejects.toThrow(/^GitHub Actions API returned 403$/);
		expect(
			await lastValidatedMainPush(repository, async (path) => {
				if (path.includes("/workflows/")) return { workflow_runs: [pushRun()] };
				throw new Error("jobs request unavailable");
			}),
		).toBeUndefined();
		expect(
			await lastValidatedMainPush(
				repository,
				readActions("https://api.example.invalid", "", async () => {
					throw new Error("should not make an unauthenticated request");
				}),
			),
		).toBeUndefined();
	});

	test("routes queued docs behind unseen runtime commits from a checked ancestor", async () => {
		await withHistory(async ({ dir, git, commit }) => {
			await mkdir(join(dir, "plugins/alpha"), { recursive: true });
			await writeFile(join(dir, "plugins/alpha/server.ts"), "previous runtime");
			await writeFile(join(dir, "README.md"), "previous docs");
			const trusted = commit("verified push");
			await writeFile(join(dir, "plugins/alpha/server.ts"), "unvalidated runtime");
			const pendingCode = commit("pending push replaced by docs");
			await writeFile(join(dir, "README.md"), "new docs");
			const head = commit("docs push");
			const divergent = git("commit-tree", git("rev-parse", `${trusted}^{tree}`), "-p", trusted, "-m", "sibling");
			const context = { repository, ref: "refs/heads/main", event: "push", prBase: pendingCode, head };
			const plugins = ["alpha", "beta"];
			const plan = async (api: ReturnType<typeof fixtureRead>, change = context) =>
				planPluginChecks(change.event, await changedFilesForEvent(dir, change, api), plugins);
			expect(git("diff", "--name-only", `${pendingCode}..${head}`, "--")).toBe("README.md");
			expect(await changedFilesForEvent(dir, context, checkedHead(trusted))).toEqual([
				"README.md",
				"plugins/alpha/server.ts",
			]);
			expect((await plan(checkedHead(trusted))).plugins).toBe("alpha");
			for (const invalid of [divergent, exampleSha]) {
				expect((await plan(checkedHead(invalid))).plugins).toBe("alpha,beta");
			}
			expect((await plan(fixtureRead([], {}))).plugins).toBe("alpha,beta");
			expect((await plan(checkedHead(trusted), { ...context, head: pendingCode })).plugins).toBe("alpha,beta");
			expect((await plan(checkedHead(trusted, true))).plugins).toBe("alpha");
			expect((await plan(checkedHead(pendingCode))).siteOnly).toBe(true);

			let lookups = 0;
			const noLookup = async () => {
				lookups++;
				return {};
			};
			expect((await plan(noLookup, { ...context, event: "pull_request" })).siteOnly).toBe(true);
			expect((await plan(noLookup, { ...context, event: "pull_request", prBase: trusted })).plugins).toBe("alpha");
			expect((await plan(noLookup, { ...context, event: "workflow_dispatch" })).plugins).toBe("alpha,beta");
			expect((await plan(noLookup, { ...context, ref: "refs/heads/other" })).plugins).toBe("alpha,beta");
			expect(lookups).toBe(0);
		});
	});

	test("recognizes a checked ancestry with no file changes, but refuses an unverifiable diff", async () => {
		await withHistory(async ({ dir, commit }) => {
			await writeFixture(dir, { "plugins/alpha/server.ts": "export const fixture = 1;" });
			const ancestor = commit("verified baseline");
			const head = commit("empty commit");
			const context = { repository, ref: "refs/heads/main", event: "push", prBase: ancestor, head };
			for (const event of ["pull_request", "push"]) {
				const verified = await changedFilesForEvent(dir, { ...context, event }, checkedHead(ancestor));
				expect(verified).toEqual([]);
				expect(planPluginChecks(event, verified, ["alpha", "beta"]).matrix.include).toEqual([]);
			}
			expect(await changedFilesForEvent(dir, context, fixtureRead([], {}))).toBeUndefined();
			expect(
				await changedFilesForEvent(
					dir,
					{ ...context, event: "pull_request", prBase: exampleSha },
					checkedHead(ancestor),
				),
			).toBeUndefined();
			expect(
				await changedFilesForEvent(dir, { ...context, event: "workflow_dispatch" }, checkedHead(ancestor)),
			).toBeUndefined();
		});
	});

	test("routes both ends of a rename and safely skips a deletion of an entire plugin", async () => {
		await withHistory(async ({ dir, git, commit }) => {
			await writeFixture(dir, {
				"plugins/alpha/server.ts": "export const fixture = 1;",
				"plugins/alpha/worker.ts": "export const keepAlpha = 1;",
				"plugins/beta/old\nfixture.ts": "export const retiredFixture = 1;",
				"plugins/beta/web.tsx": "export const fixture = 2;",
				"plugins/gamma/server.ts": "export const fixture = 3;",
				"plugins/retired/server.ts": "export const fixture = 4;",
				"catalog.json": "{}",
			});
			const base = commit("verified baseline");
			git("mv", "plugins/alpha/server.ts", "plugins/beta/server.ts");
			git("rm", "plugins/beta/old\nfixture.ts");
			const renamed = commit("move implementation and remove an old fixture");
			for (const event of ["pull_request", "push"]) {
				const context = { repository, ref: "refs/heads/main", event, prBase: base, head: renamed };
				const files = await changedFilesForEvent(dir, context, checkedHead(base));
				expect(files).toEqual([
					"plugins/alpha/server.ts",
					"plugins/beta/old\nfixture.ts",
					"plugins/beta/server.ts",
				]);
				expect(planPluginChecks(event, files, ["alpha", "beta", "gamma", "retired"]).plugins).toBe("alpha,beta");
			}

			git("rm", "-r", "plugins/retired");
			await writeFixture(dir, { "catalog.json": '{"retired":false}' });
			const removed = commit("remove retired plugin");
			for (const event of ["pull_request", "push"]) {
				const context = { repository, ref: "refs/heads/main", event, prBase: renamed, head: removed };
				const files = await changedFilesForEvent(dir, context, checkedHead(renamed));
				expect(files).toEqual(["catalog.json", "plugins/retired/server.ts"]);
				const surviving = ["alpha", "beta", "gamma"];
				const dependencies = await readPluginDependencies(dir, surviving, files);
				expect(dependencies).toBeDefined();
				expect(planPluginChecks(event, files, surviving, dependencies)).toEqual({
					plugins: "",
					siteOnly: true,
					matrix: { include: [] },
				});
			}
		});
	});
});

describe("dependency-aware routing", () => {
	test("includes transitive consumers of shared edits and deletions through imports and plugin requirements", async () => {
		await withHistory(async ({ dir, commit, git }) => {
			await writeFixture(dir, {
				"shared/widget/index.ts": 'export { token } from "../tokens/theme.ts";',
				"shared/tokens/theme.ts": 'export const token = "initial";',
				"plugins/alpha/contract.ts": 'export { token } from "../../shared/widget/index.ts";',
				"plugins/beta/web.tsx": 'import { token } from "../alpha/contract.ts"; export const view = token;',
				"plugins/gamma/server.ts": 'export const unrelated = "gamma";',
				"plugins/delta/plugin.json": '{"name":"rcarmo.delta","requires":["rcarmo.beta"]}',
			});
			const baseline = commit("tracked dependency graph");
			const slugs = ["alpha", "beta", "delta", "gamma"];
			await writeFixture(dir, { "shared/tokens/theme.ts": 'export const token = "changed";' });
			const route = async (before: string, head: string) => {
				for (const event of ["pull_request", "push"]) {
					const context = { repository, ref: "refs/heads/main", event, prBase: before, head };
					const changed = await changedFilesForEvent(dir, context, checkedHead(before));
					expect(changed).toEqual(["shared/tokens/theme.ts"]);
					const dependencies = await readPluginDependencies(dir, slugs, changed);
					expect(dependencies).toBeDefined();
					expect(planPluginChecks(event, changed, slugs, dependencies).matrix.include).toEqual([
						{ shard: 1, plugins: "alpha" },
						{ shard: 2, plugins: "beta" },
						{ shard: 3, plugins: "delta" },
					]);
					// With no reliable graph, don't mistake a shared change for a no-op.
					expect(planPluginChecks(event, changed, slugs).plugins).toBe("alpha,beta,delta,gamma");
					expect(planPluginChecks(event, ["plugins/alpha/contract.ts"], slugs, dependencies).plugins).toBe(
						"alpha,beta,delta",
					);
				}
			};
			const edited = commit("edit a transitive shared dependency");
			await route(baseline, edited);
			git("rm", "shared/tokens/theme.ts");
			await route(edited, commit("remove the shared input while consumer remains"));
		});
	});
});

const lockFixture = () => ({
	lockfileVersion: 1,
	workspaces: {
		"": { name: "synthetic-repo", devDependencies: { "@example/sdk": "1.0.0" } },
		"plugins/alpha": { name: "@example/alpha", version: "0.1.0", dependencies: { "@example/sdk": "1.0.0" } },
		"plugins/beta": { name: "@example/beta", version: "0.2.0" },
	},
	packages: { "@example/sdk": ["@example/sdk@1.0.0", "", {}, "sha512-synthetic"] },
});

function bumpedBeta() {
	const lock = lockFixture();
	lock.workspaces["plugins/beta"].version = "0.2.1";
	return lock;
}

describe("workspace metadata in bun.lock", () => {
	test("narrows only plugin workspace version bumps; unproven resolution is not an empty change", () => {
		const before = JSON.stringify(lockFixture());
		expect(workspaceVersionChanges(before, JSON.stringify(bumpedBeta()))).toEqual(["beta"]);
		expect(workspaceVersionChanges(before, `// unchanged lock metadata\n${before}`)).toEqual([]);

		const resolution = bumpedBeta();
		resolution.packages["@example/sdk"][0] = "@example/sdk@2.0.0";
		const rootMetadata = bumpedBeta();
		rootMetadata.workspaces[""].devDependencies["@example/sdk"] = "2.0.0";
		const workspaceDependency = bumpedBeta();
		workspaceDependency.workspaces["plugins/alpha"].dependencies["@example/sdk"] = "2.0.0";
		for (const next of [resolution, rootMetadata, workspaceDependency, { workspaces: lockFixture().workspaces }]) {
			expect(workspaceVersionChanges(before, JSON.stringify(next))).toBeUndefined();
		}
		for (const unreadable of ["", "{not a lockfile"]) {
			expect(workspaceVersionChanges(before, unreadable)).toBeUndefined();
			expect(workspaceVersionChanges(unreadable, before)).toBeUndefined();
		}
	});

	test("uses the verified range for a lock-only version bump and falls back when a lock endpoint is missing", async () => {
		await withHistory(async ({ dir, commit, git }) => {
			await writeFixture(dir, { "bun.lock": JSON.stringify(lockFixture()) });
			const baseline = commit("initial synthetic lock");
			await writeFixture(dir, { "bun.lock": JSON.stringify(bumpedBeta()) });
			const bumped = commit("only beta workspace version metadata changed");
			const slugs = ["alpha", "beta", "gamma"];
			for (const event of ["pull_request", "push"]) {
				const context = { repository, ref: "refs/heads/main", event, prBase: baseline, head: bumped };
				const files = await changedFilesForEvent(dir, context, checkedHead(baseline));
				expect(files).toEqual(["plugins/beta/package.json"]);
				expect(planPluginChecks(event, files, slugs).plugins).toBe("beta");
			}

			// A base branch's independent SDK update does not belong to this PR's lock diff.
			git("switch", "-qc", "advanced-base", baseline);
			const changedSdk = lockFixture();
			changedSdk.packages["@example/sdk"][0] = "@example/sdk@2.0.0";
			await writeFixture(dir, { "bun.lock": JSON.stringify(changedSdk) });
			const advancedBase = commit("unrelated SDK resolution on the PR base");
			git("switch", "-q", "main");
			const pr = {
				repository,
				ref: "refs/pull/42/merge",
				event: "pull_request",
				prBase: advancedBase,
				head: bumped,
			};
			expect(await changedFilesForEvent(dir, pr, fixtureRead([], {}))).toEqual(["plugins/beta/package.json"]);

			git("rm", "bun.lock");
			const removed = commit("remove synthetic lock");
			for (const event of ["pull_request", "push"]) {
				const context = { repository, ref: "refs/heads/main", event, prBase: bumped, head: removed };
				const files = await changedFilesForEvent(dir, context, checkedHead(bumped));
				expect(files).toEqual(["bun.lock"]);
				expect(planPluginChecks(event, files, slugs).plugins).toBe("alpha,beta,gamma");
			}
		});
	});
});

describe("publication workflow", () => {
	type Step = {
		name?: string;
		id?: string;
		if?: string;
		run?: string;
		env?: Record<string, string>;
		uses?: string;
		with?: Record<string, string>;
	};
	type Job = {
		steps: Step[];
		needs?: string[];
		if?: string;
		permissions?: Record<string, string>;
		strategy?: { matrix?: string };
	};
	const workflow = async () =>
		Bun.YAML.parse(await Bun.file(join(import.meta.dir, ".github/workflows/build.yml")).text()) as {
			permissions: Record<string, string>;
			jobs: Record<string, Job>;
		};

	test("keeps credential and artifact boundaries and the baseline marker on the gated job", async () => {
		const { permissions, jobs } = await workflow();
		expect(permissions).toEqual({ contents: "read" });
		const { routes, deploy, build, "plugin-tests": plugins } = jobs;
		expect(routes?.permissions).toEqual({ contents: "read", actions: "read" });
		const route = routes?.steps.find(({ id }) => id === "route");
		expect(route?.env?.PR_BASE_SHA).toBe(`\${{ github.event.pull_request.base.sha }}`);
		expect(route?.env?.GITHUB_ACTIONS_READ_TOKEN).toBe(
			`\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.token || '' }}`,
		);
		expect(build?.steps.map(({ name }) => name)).toEqual(
			expect.arrayContaining(attemptJobs()[1]!.steps.map(({ name }) => name)),
		);
		expect(build?.steps.find(({ name }) => name === "Validate catalogue metadata for the site")?.if).toBe(
			"needs.routes.outputs.site_only == 'true'",
		);
		expect(
			build?.steps.find(({ name }) => name === "Build the catalogue and run repository and site tests")?.if,
		).toBeUndefined();
		expect(build?.steps.find(({ name }) => name === "Run shared component tests")?.if).toBe(
			"needs.routes.outputs.shared_checks == 'true'",
		);
		expect(build?.steps.find(({ uses }) => uses?.startsWith("actions/setup-node@"))?.if).toContain(
			"needs.routes.outputs.shared_checks == 'true'",
		);
		expect(plugins?.if).toBe("needs.routes.outputs.plugins != ''");
		expect(plugins?.strategy?.matrix).toBe(`\${{ fromJSON(needs.routes.outputs.test_matrix) }}`);
		expect(plugins?.steps.find(({ name }) => name === "Run plugin test suites")?.env?.SELECTED_PLUGINS).toBe(
			`\${{ matrix.plugins }}`,
		);
		expect(deploy?.permissions).toEqual({ contents: "write" });
		expect(deploy?.needs).toEqual(["routes", "build", "plugin-tests"]);
		expect(deploy?.if?.replace(/\s+/g, " ").trim()).toBe(
			"!cancelled() && needs.build.result == 'success' && " +
				"(needs.plugin-tests.result == 'success' || " +
				"(needs.plugin-tests.result == 'skipped' && needs.routes.outputs.site_only == 'true')) && " +
				"github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
		);
		expect(deploy?.steps[0]?.name).toBe(PUSH_VALIDATION_MARKER);
		expect(deploy?.steps.slice(1).map((step) => step.if)).toEqual([
			"steps.main-tip.outputs.current == 'true'",
			"steps.main-tip.outputs.current == 'true'",
		]);
		expect(deploy?.steps[1]?.with).toEqual({ name: "catalog-site", path: "docs/" });
		expect(deploy?.steps.slice(1).map((step) => step.uses?.split("@")[0])).toEqual([
			"actions/download-artifact",
			"peaceiris/actions-gh-pages",
		]);
	});

	test("the live main check skips obsolete publication and fails closed on lookup errors", async () => {
		const { jobs } = await workflow();
		const run = jobs.deploy?.steps[0]?.run;
		expect(run).toBeDefined();
		const dir = await mkdtemp(join(tmpdir(), "plugin-route-tip-"));
		try {
			await writeFile(
				join(dir, "gh"),
				'#!/bin/sh\n[ "$1" = api ] && [ "$2" = "repos/$GITHUB_REPOSITORY/git/ref/heads/main" ] || exit 99\n[ "$LOOKUP_EXIT" = 0 ] || exit "$LOOKUP_EXIT"\nprintf "%s\\n" "$MAIN_TIP"\n',
				{ mode: 0o700 },
			);
			const output = join(dir, "github-output");
			for (const [tip, lookupExit, expectedExit, shouldPublish] of [
				[exampleSha, "0", 0, true],
				["b".repeat(40), "0", 0, false],
				["not-a-commit", "0", 1, false],
				["", "14", 14, false],
			] as const) {
				await writeFile(output, "");
				const result = Bun.spawnSync(["bash", "-c", run!], {
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH}`,
						GITHUB_REPOSITORY: repository,
						GITHUB_SHA: exampleSha,
						GITHUB_OUTPUT: output,
						MAIN_TIP: tip,
						LOOKUP_EXIT: lookupExit,
					},
				});
				expect(result.exitCode).toBe(expectedExit);
				expect(await Bun.file(output).text()).toBe(shouldPublish ? "current=true\n" : "");
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

test("catalogue and Hydra CI install and verify the exact Bun pin", async () => {
	const setup = "./.github/actions/setup-pinned-bun";
	for (const [file, names] of [
		["build", ["routes", "build", "plugin-tests"]],
		["hydra", ["gate", "build"]],
	] as const) {
		const fileBody = await Bun.file(join(import.meta.dir, `.github/workflows/${file}.yml`)).text();
		const workflow = Bun.YAML.parse(fileBody) as {
			jobs: Record<string, { steps: { uses?: string }[] }>;
			on: Record<string, { paths?: string[] }>;
		};
		for (const name of names) expect(workflow.jobs[name]?.steps.some((step) => step.uses === setup)).toBe(true);
		expect(fileBody).not.toContain("bun-version-file:");
		if (file === "hydra") {
			for (const event of ["pull_request", "push"]) {
				expect(workflow.on[event]?.paths).toContain(".github/actions/setup-pinned-bun/**");
			}
		}
	}
	const action = Bun.YAML.parse(await Bun.file(join(import.meta.dir, setup, "action.yml")).text()) as {
		runs: { steps: { id?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[] };
	};
	const [read, install, verify] = action.runs.steps;
	expect(read?.id).toBe("pin");
	expect(install?.with?.["bun-version"]).toBe(`\${{ steps.pin.outputs.version }}`);
	expect(verify?.env?.EXPECTED_BUN_VERSION).toBe(`\${{ steps.pin.outputs.version }}`);
	const dir = await mkdtemp(join(tmpdir(), "ci-bun-pin-"));
	try {
		const version = join(dir, "BUN_VERSION");
		const output = join(dir, "github-output");
		const shell = (source: string, variables: Record<string, string> = {}) =>
			Bun.spawnSync(["bash", "-c", source], {
				env: {
					...process.env,
					PATH: `${dir}:${process.env.PATH}`,
					GITHUB_WORKSPACE: dir,
					GITHUB_OUTPUT: output,
					...variables,
				},
			});
		await writeFile(version, "9.8.7\n");
		expect(shell(read!.run!).exitCode).toBe(0);
		expect(await Bun.file(output).text()).toBe("version=9.8.7\n");
		await writeFile(output, "");
		await writeFile(version, "latest\n");
		expect(shell(read!.run!).exitCode).not.toBe(0);
		expect(await Bun.file(output).text()).toBe("");
		await writeFile(
			join(dir, "bun"),
			'#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "%s\\n" "$FIXTURE_BUN_VERSION"\n',
			{ mode: 0o700 },
		);
		const expected = { EXPECTED_BUN_VERSION: "9.8.7" };
		expect(shell(verify!.run!, { ...expected, FIXTURE_BUN_VERSION: "9.8.7" }).exitCode).toBe(0);
		expect(shell(verify!.run!, { ...expected, FIXTURE_BUN_VERSION: "9.8.8" }).exitCode).not.toBe(0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
