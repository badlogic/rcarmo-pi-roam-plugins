import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import {
	capFlatNodes,
	DEFAULT_IGNORES,
	expandRoot,
	flatToTree,
	formatBytes,
	largestEntries,
	parseDfOutput,
	parseDuOutput,
	shouldIgnore,
	validateRoot,
	withRemainders,
} from "../model.ts";
import { filterIgnored, type ScanEnv, type ScanHost, scanHost } from "../scan.ts";

describe("ignore matching", () => {
	it("matches daisy's defaults and glob-lite patterns", () => {
		for (const name of ["node_modules", ".git", ".svn", "dist", "x.swp", "__pycache__"]) {
			assert.ok(shouldIgnore(name, DEFAULT_IGNORES), name);
		}
		assert.ok(!shouldIgnore("src", DEFAULT_IGNORES));
		assert.ok(shouldIgnore("backup.iso", ["*.iso"]));
		assert.ok(shouldIgnore("tmpfile", ["tmp*"]));
		assert.ok(shouldIgnore("my-cache-dir", ["*cache*"]));
	});
});

describe("root validation", () => {
	it("accepts absolute paths and ~, refuses relative and control characters", () => {
		assert.equal(validateRoot("/home/rui", "posix"), undefined);
		assert.equal(validateRoot("~", "posix"), undefined);
		assert.equal(validateRoot("~/Documents", "posix"), undefined);
		assert.ok(validateRoot("relative/path", "posix"));
		assert.ok(validateRoot("/home\nrm", "posix"));
		assert.equal(validateRoot("C:\\Users\\rui", "windows"), undefined);
		assert.ok(validateRoot("/home/rui", "windows"));
		assert.equal(expandRoot("~/Documents", "/home/rui", "posix"), "/home/rui/Documents");
		assert.equal(expandRoot("~", "C:\\Users\\rui", "windows"), "C:\\Users\\rui");
	});
});

describe("du parsing", () => {
	const gnu = [
		"1024\t/home/rui/Videos/holiday clips",
		"4096\t/home/rui/Videos",
		"2048\t/home/rui/Projects",
		"8192\t/home/rui",
	].join("\n");

	it("parses GNU du output with spaces in paths, root last", () => {
		const parsed = parseDuOutput(gnu, "/home/rui");
		assert.equal(parsed.totalBytes, 8192 * 1024);
		const tree = flatToTree(parsed.nodes)!;
		assert.equal(tree.path, "/home/rui");
		assert.deepEqual(
			tree.children.map((c) => c.name),
			["Videos", "Projects", "(other)"],
		);
		// Remainder: 8192 - 4096 - 2048 = 2048 KiB of the root's own files.
		assert.equal(tree.children[2]!.size, 2048 * 1024);
		const videos = tree.children[0]!;
		assert.deepEqual(videos.children.map((c) => c.name).sort(), ["(other)", "holiday clips"]);
	});

	it("tolerates partial output and junk lines", () => {
		const parsed = parseDuOutput(`du: cannot read directory\n512\t/srv/data\n`, "/srv/data");
		assert.equal(parsed.totalBytes, 512 * 1024);
		assert.equal(parsed.nodes.length, 1);
		assert.deepEqual(parseDuOutput("", "/x").nodes, []);
	});

	it("bounds retained nodes and flags truncation", () => {
		const lines = Array.from({ length: 50 }, (_, i) => `${i + 1}\t/r/d${i}`).join("\n");
		const parsed = parseDuOutput(`${lines}\n9999\t/r`, "/r", { maxNodes: 10 });
		assert.equal(parsed.truncated, true);
		assert.ok(parsed.nodes.length <= 11);
	});
});

describe("df parsing", () => {
	it("reads capacity and free space defensively", () => {
		const capacity = parseDfOutput(
			"Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000000 400000 600000 40% /\n",
		);
		assert.deepEqual(capacity, {
			totalBytes: 1000000 * 1024,
			usedBytes: 400000 * 1024,
			freeBytes: 600000 * 1024,
		});
		assert.equal(parseDfOutput("nonsense"), undefined);
	});
});

describe("flat nodes", () => {
	it("filters ignored subtrees and renumbers parents", () => {
		const parsed = parseDuOutput(["100\t/r/node_modules", "50\t/r/src", "200\t/r"].join("\n"), "/r");
		const filtered = filterIgnored(
			parsed.nodes.filter((n) => n.kind !== "other"),
			["node_modules"],
		);
		assert.deepEqual(
			filtered.map((n) => n.name),
			["/r", "src"],
		);
		assert.equal(filtered[1]!.parent, 0);
	});

	it("adds remainders only where children are listed", () => {
		const nodes = withRemainders([
			{ path: "/r", name: "/r", parent: -1, size: 100, kind: "dir", depth: 0, partial: false },
			{ path: "/r/a", name: "a", parent: 0, size: 30, kind: "dir", depth: 1, partial: false },
		]);
		assert.equal(nodes.length, 3);
		assert.equal(nodes[2]!.size, 70);
		assert.equal(largestEntries(nodes)[0]!.name, "a");
	});

	it("caps nodes keeping ancestors of the largest", () => {
		const nodes = [
			{ path: "/r", name: "/r", parent: -1, size: 1000, kind: "dir" as const, depth: 0, partial: false },
			...Array.from({ length: 20 }, (_, i) => ({
				path: `/r/d${i}`,
				name: `d${i}`,
				parent: 0,
				size: 100 - i,
				kind: "dir" as const,
				depth: 1,
				partial: false,
			})),
		];
		const capped = capFlatNodes(nodes, 5);
		assert.equal(capped.length, 5);
		assert.equal(capped[0]!.path, "/r");
		assert.ok(capped.every((n) => n.parent < capped.length));
	});

	it("formats bytes", () => {
		assert.equal(formatBytes(0), "0 B");
		assert.equal(formatBytes(1536), "1.5 KiB");
		assert.equal(formatBytes(5 * 1024 ** 3), "5.0 GiB");
	});
});

/** Fake machine env: a tiny in-memory tree, exec always failing. */
function fakeHost(platform: "posix" | "windows" = "windows"): ScanHost {
	const tree: Record<string, { name: string; kind: "file" | "directory" | "symlink"; size: number }[]> = {
		"/root": [
			{ name: "a", kind: "directory", size: 0 },
			{ name: "b.txt", kind: "file", size: 500 },
			{ name: "link", kind: "symlink", size: 12 },
			{ name: "node_modules", kind: "directory", size: 0 },
			{ name: "secret", kind: "directory", size: 0 },
		],
		"/root/a": [
			{ name: "deep.bin", kind: "file", size: 1500 },
			{ name: "sub", kind: "directory", size: 0 },
		],
		"/root/a/sub": [{ name: "x", kind: "file", size: 250 }],
		"/root/node_modules": [{ name: "big", kind: "file", size: 99999 }],
		"/root/secret": [{ name: "hidden", kind: "file", size: 777 }],
	};
	const env: ScanEnv = {
		exec: async () => ({ ok: false, error: { code: "spawn_error", message: "no exec" } }),
		listDir: async (path) => {
			const entries = tree[path];
			if (!entries) return { ok: false, error: { code: "permission_denied", message: "denied" } };
			return {
				ok: true,
				value: entries.map((e) => ({ ...e, path: `${path}/${e.name}`, mtimeMs: 0 })),
			};
		},
		fileInfo: async (path) => ({
			ok: true,
			value: { name: path, path, kind: "directory", size: 0, mtimeMs: 0 },
		}),
	};
	return { env, home: "/root", hidden: ["/root/secret"], platform };
}

describe("walk scanning", () => {
	it("aggregates apparent sizes, skips ignores and hidden paths, keeps links", async () => {
		const outcome = await scanHost(
			fakeHost(),
			{
				root: "/root",
				depth: 6,
				ignoreDefaults: true,
				extraIgnores: [],
				oneFileSystem: false,
				signal: new AbortController().signal,
			},
			BACKGROUND_CONTEXT,
		);
		assert.equal(outcome.method, "walk");
		assert.equal(outcome.totalBytes, 1500 + 250 + 500 + 12);
		const names = outcome.nodes.map((n) => n.name);
		assert.ok(!names.includes("node_modules"));
		assert.ok(!names.includes("secret"));
		assert.equal(outcome.nodes.find((n) => n.name === "link")!.kind, "link");
		assert.ok(outcome.skipped >= 2);
	});

	it("falls back to the walk when POSIX exec fails, with a warning", async () => {
		const outcome = await scanHost(
			fakeHost("posix"),
			{
				root: "/root",
				depth: 6,
				ignoreDefaults: true,
				extraIgnores: [],
				oneFileSystem: false,
				signal: new AbortController().signal,
			},
			BACKGROUND_CONTEXT,
		);
		assert.equal(outcome.method, "walk");
		assert.match(outcome.warnings[0]!, /du was unavailable/);
	});

	it("honours cancellation", async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			scanHost(
				fakeHost(),
				{
					root: "/root",
					depth: 6,
					ignoreDefaults: true,
					extraIgnores: [],
					oneFileSystem: false,
					signal: controller.signal,
				},
				BACKGROUND_CONTEXT,
			),
		);
	});
});
