import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { type AstEnv, AstGrep, relativeParts, validateGlobs, validateLanguage, validateRule } from "../engine.ts";

const SOURCE = "const a = foo(1);\nconst b = foo(2, 3);\nconsole.log(foo(4));\n";

/** One streamed JSON match in the shape ast-grep --json=stream prints. */
function matchLine(
	file: string,
	text: string,
	byteStart: number,
	extra: Record<string, unknown> = {},
	line = 0,
	column = 10,
): string {
	return JSON.stringify({
		text,
		range: {
			byteOffset: { start: byteStart, end: byteStart + Buffer.byteLength(text) },
			start: { line, column },
			end: { line, column: column + text.length },
		},
		file,
		lines: SOURCE.split("\n")[line] ?? text,
		charCount: { leading: column, trailing: 1 },
		language: "TypeScript",
		metaVariables: {
			single: {
				A: {
					text: text.slice(4, -1),
					range: {
						byteOffset: { start: byteStart + 4, end: byteStart + text.length - 1 },
						start: { line, column: column + 4 },
						end: { line, column: column + text.length - 1 },
					},
				},
			},
			multi: {},
			transformed: {},
		},
		...extra,
	});
}

const FOO_MATCHES = [
	matchLine("src/app.ts", "foo(1)", 10, {}, 0, 10),
	matchLine("src/app.ts", "foo(4)", 51, {}, 2, 12),
].join("\n");

type ExecReply = { exitCode: number; stdout?: string; stderr?: string } | { errorCode: string; message?: string };
type Handler = (argv: readonly string[]) => ExecReply;

/** Real folder through NodeExecutionEnv; only exec is scripted, so argv and writes are genuine. */
async function fixture(test: { after: (fn: () => Promise<void>) => void }, handler: Handler) {
	const root = await mkdtemp(join(tmpdir(), "astgrep-engine-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "app.ts"), SOURCE);
	const real = new NodeExecutionEnv({ cwd: root });
	const calls: (readonly string[])[] = [];
	const env: AstEnv = {
		cwd: root,
		async exec(argv, options, ctx) {
			calls.push(argv);
			const reply = handler(argv);
			if ("errorCode" in reply) {
				return { ok: false, error: { code: reply.errorCode, message: reply.message ?? reply.errorCode } };
			}
			if (reply.stdout) options.onOutput?.(reply.stdout, ctx, { stream: "stdout" });
			if (reply.stderr) options.onOutput?.(reply.stderr, ctx, { stream: "stderr" });
			return { ok: true, value: { exitCode: reply.exitCode } };
		},
		canonicalPath: (path, ctx) => real.canonicalPath(path, ctx),
		joinPath: (parts, ctx) => real.joinPath(parts, ctx),
		fileInfo: (path, ctx) => real.fileInfo(path, ctx),
		openBinaryReader: (path, options, ctx) => real.openBinaryReader(path, options, ctx),
		writeFile: (path, content, ctx) => real.writeFile(path, content, ctx),
		renameFile: (from, to, ctx) => real.renameFile(from, to, ctx),
		remove: (path, options, ctx) => real.remove(path, options, ctx),
		flushFile: (path, ctx) => real.flushFile(path, ctx),
		flushDir: (path, ctx) => real.flushDir(path, ctx),
	};
	const open = (assertCurrent: () => Promise<void> = async () => {}) => AstGrep.open(env, context, assertCurrent);
	return { root, calls, open };
}

const versioned =
	(reply: Handler): Handler =>
	(argv) =>
		argv[1] === "--version" ? { exitCode: 0, stdout: "ast-grep 0.51.4\n" } : reply(argv);

it("searches by pattern with argv only and bounded, presented matches", async (test) => {
	const { calls, open } = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${FOO_MATCHES}\n` })),
	);
	const astgrep = await open();
	const result = await astgrep.search({ pattern: "foo($A)", lang: "typescript", paths: ["src"] });
	assert.equal(result.binary, "ast-grep");
	assert.equal(result.version, "0.51.4");
	assert.equal(result.count, 2);
	assert.equal(result.truncated, false);
	assert.deepEqual(result.matches[0], {
		file: "src/app.ts",
		line: 1,
		column: 11,
		endLine: 1,
		endColumn: 17,
		text: "foo(1)",
		lineText: "const a = foo(1);",
		language: "TypeScript",
		meta: [{ name: "A", text: "1" }],
	});
	assert.equal(result.matches[1]?.line, 3);
	const argv = calls.at(-1)!;
	assert.ok(argv.includes("--pattern=foo($A)"));
	assert.ok(argv.includes("--lang=typescript"));
	assert.ok(argv.includes("--json=stream"));
	assert.ok(argv.includes("--custom-languages=ignore"));
	assert.equal(argv.at(-1), "src");
	assert.ok(!argv.some((arg) => arg.includes("&&") || arg.includes(";")));

	const limited = await astgrep.search({ pattern: "foo($A)", limit: 1 });
	assert.equal(limited.count, 2);
	assert.equal(limited.matches.length, 1);
	assert.equal(limited.truncated, true);
});

it("passes a leading-dash pattern as one argv value, never a flag", async (test) => {
	const { calls, open } = await fixture(
		test,
		versioned(() => ({ exitCode: 1, stdout: "" })),
	);
	const result = await (await open()).search({ pattern: "-foo($A)", lang: "ts" });
	assert.equal(result.count, 0);
	assert.ok(calls.at(-1)!.includes("--pattern=-foo($A)"));
});

it("scans inline rules read-only and previews fixes", async (test) => {
	const scanned = [
		matchLine("src/app.ts", "foo(1)", 10, {
			replacement: "bar(1)",
			ruleId: "no-foo",
			severity: "warning",
			message: "Avoid foo",
		}),
	].join("\n");
	const { root, calls, open } = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${scanned}\n` })),
	);
	const rule =
		"id: no-foo\nlanguage: TypeScript\nseverity: warning\nmessage: Avoid foo\nrule:\n  pattern: foo($A)\nfix: bar($A)";
	const result = await (await open()).scan({ rule, paths: ["src"] });
	assert.equal(result.count, 1);
	assert.equal(result.matches[0]?.ruleId, "no-foo");
	assert.equal(result.matches[0]?.severity, "warning");
	assert.equal(result.matches[0]?.message, "Avoid foo");
	assert.equal(result.matches[0]?.replacement, "bar(1)");
	assert.ok(calls.at(-1)!.some((arg) => arg.startsWith("--inline-rules=id: no-foo")));
	assert.ok(!calls.at(-1)!.includes("--update-all"));
	assert.equal(await readFile(join(root, "src", "app.ts"), "utf8"), SOURCE);
});

it("rewrites as a dry run by default and applies only on request", async (test) => {
	const rewritten = [
		matchLine("src/app.ts", "foo(1)", 10, { replacement: "bar(1)" }, 0, 10),
		matchLine("src/app.ts", "foo(4)", 51, { replacement: "bar(4)" }, 2, 12),
	].join("\n");
	const { root, calls, open } = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${rewritten}\n` })),
	);
	const astgrep = await open();
	const preview = await astgrep.rewrite({ pattern: "foo($A)", rewrite: "bar($A)", lang: "ts", paths: ["src"] });
	assert.equal(preview.dryRun, true);
	assert.equal(preview.totalReplacements, 2);
	assert.deepEqual(preview.changedFiles, []);
	assert.match(preview.files[0]!.preview, /- const a = foo\(1\);/);
	assert.match(preview.files[0]!.preview, /\+ const a = bar\(1\);/);
	assert.equal(await readFile(join(root, "src", "app.ts"), "utf8"), SOURCE);
	assert.ok(!calls.at(-1)!.includes("--update-all"));

	const applied = await astgrep.rewrite({
		pattern: "foo($A)",
		rewrite: "bar($A)",
		lang: "ts",
		paths: ["src"],
		dryRun: false,
	});
	assert.equal(applied.dryRun, false);
	assert.deepEqual(applied.changedFiles, ["src/app.ts"]);
	assert.equal(
		await readFile(join(root, "src", "app.ts"), "utf8"),
		"const a = bar(1);\nconst b = foo(2, 3);\nconsole.log(bar(4));\n",
	);
	assert.deepEqual(await readdir(join(root, "src")), ["app.ts"]);
});

it("refuses paths, globs, languages and rules that escape or do not validate", async (test) => {
	const { root, open } = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: "" })),
	);
	await symlink(join(root, "src"), join(root, "alias"));
	await symlink(join(root, "src", "app.ts"), join(root, "link.ts"));
	const astgrep = await open();
	for (const paths of [["../outside"], ["/etc"], ["alias"], ["link.ts"], ["missing"], ["-rf"]]) {
		await assert.rejects(astgrep.search({ pattern: "foo($A)", paths }), /workspace-relative|symbolic|does not exist/);
	}
	await assert.rejects(astgrep.search({ pattern: "foo($A)", globs: ["../*.ts"] }), /inside the working folder/);
	await assert.rejects(astgrep.search({ pattern: "  " }), /Pattern/);
	await assert.rejects(astgrep.scan({ rule: "language: TypeScript\nrule:\n  pattern: foo($A)" }), /needs an id/);
	await assert.rejects(
		astgrep.scan({ rule: "id: x\nlanguage: Nosuch\nrule:\n  pattern: foo($A)" }),
		/Unsupported language/,
	);
	await assert.rejects(
		astgrep.scan({ rule: "id: x\nlanguage: TypeScript\nseverity: loud\nrule:\n  pattern: foo($A)" }),
		/severity/,
	);
	assert.throws(() => relativeParts("a/../b"));
	assert.deepEqual(relativeParts("src/"), ["src"]);
	assert.deepEqual(relativeParts("./src/app.ts"), ["src", "app.ts"]);
	assert.throws(() => validateGlobs(["/abs/**"]));
	assert.equal(validateLanguage("TypeScript"), "typescript");
	assert.throws(() => validateLanguage("cobol"), /Unsupported language/);
	validateRule(
		"id: a\nlanguage: Python\nrule:\n  pattern: foo($A)\n---\nid: b\nlanguage: Rust\nrule:\n  pattern: bar($A)",
	);
});

it("drops results outside the folder and redacts CLI failures", async (test) => {
	const outside = [matchLine("../evil.ts", "foo(9)", 0), matchLine("src/app.ts", "foo(1)", 10)].join("\n");
	const first = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${outside}\n` })),
	);
	const result = await (await first.open()).search({ pattern: "foo($A)" });
	assert.equal(result.count, 1);
	assert.match(result.warnings.join(" "), /outside the working folder/);

	let secondRoot = "";
	const second = await fixture(
		test,
		versioned(() => ({ exitCode: 2, stderr: `error: cannot read ${secondRoot}/secret\n` })),
	);
	secondRoot = second.root;
	await assert.rejects((await second.open()).search({ pattern: "foo($A)" }), (error: Error) => {
		assert.match(error.message, /ast-grep failed \(exit 2\)/);
		assert.ok(!error.message.includes(second.root));
		return true;
	});
});

it("reports a missing or impostor binary without installing anything", async (test) => {
	const missing = await fixture(test, (argv) =>
		argv[0] === "ast-grep"
			? { errorCode: "spawn_error", message: "not found" }
			: { exitCode: 1, stderr: "Usage: sg group [[-c] command]\n" },
	);
	await assert.rejects((await missing.open()).search({ pattern: "foo($A)" }), /not available on the session machine/);
	assert.deepEqual(
		missing.calls.map((argv) => argv[0]),
		["ast-grep", "sg"],
	);

	const viaSg = await fixture(test, (argv) => {
		if (argv[0] === "ast-grep") return { errorCode: "spawn_error" };
		if (argv[1] === "--version") return { exitCode: 0, stdout: "ast-grep 0.40.0\n" };
		return { exitCode: 1, stdout: "" };
	});
	const result = await (await viaSg.open()).search({ pattern: "foo($A)" });
	assert.equal(result.binary, "sg");
	assert.equal(result.version, "0.40.0");
});

it("bounds output, refuses truncated or oversized applies, and times out cleanly", async (test) => {
	const huge = `${matchLine("src/app.ts", "foo(1)", 10, { replacement: "bar(1)" })}\n${"x".repeat(2_200_000)}`;
	const truncatedRun = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: huge })),
	);
	const astgrep = await truncatedRun.open();
	const preview = await astgrep.rewrite({ pattern: "foo($A)", rewrite: "bar($A)" });
	assert.equal(preview.truncated, true);
	await assert.rejects(
		astgrep.rewrite({ pattern: "foo($A)", rewrite: "bar($A)", dryRun: false }),
		/Refusing to apply: the match set was truncated/,
	);
	assert.equal(await readFile(join(truncatedRun.root, "src", "app.ts"), "utf8"), SOURCE);

	const many = Array.from({ length: 65 }, (_, i) =>
		matchLine(`src/f${i}.ts`, "foo(1)", 0, { replacement: "bar(1)" }),
	).join("\n");
	const oversized = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${many}\n` })),
	);
	await assert.rejects(
		(await oversized.open()).rewrite({ pattern: "foo($A)", rewrite: "bar($A)", dryRun: false }),
		/exceeds the apply budget/,
	);

	const slow = await fixture(
		test,
		versioned(() => ({ errorCode: "timeout", message: "timed out" })),
	);
	await assert.rejects((await slow.open()).search({ pattern: "foo($A)" }), /timed out after 30s/);
});

it("refuses stale, overlapping and moved-session rewrites before writing", async (test) => {
	const stale = await fixture(
		test,
		versioned(() => ({
			exitCode: 0,
			stdout: `${matchLine("src/app.ts", "foo(9)", 10, { replacement: "bar(9)" })}\n`,
		})),
	);
	await assert.rejects(
		(await stale.open()).rewrite({ pattern: "foo($A)", rewrite: "bar($A)", dryRun: false }),
		/changed since ast-grep scanned/,
	);
	assert.equal(await readFile(join(stale.root, "src", "app.ts"), "utf8"), SOURCE);

	const overlapping = [
		matchLine("src/app.ts", "foo(1)", 10, { replacement: "bar(1)" }),
		matchLine("src/app.ts", "foo(1)", 10, { replacement: "bar(1)" }),
	].join("\n");
	const overlap = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${overlapping}\n` })),
	);
	await assert.rejects(
		(await overlap.open()).rewrite({ pattern: "foo($A)", rewrite: "bar($A)", dryRun: false }),
		/overlapping/,
	);

	const rewritten = matchLine("src/app.ts", "foo(1)", 10, { replacement: "bar(1)" });
	const moved = await fixture(
		test,
		versioned(() => ({ exitCode: 0, stdout: `${rewritten}\n` })),
	);
	let checks = 0;
	const astgrep = await moved.open(async () => {
		if (++checks > 1) throw Error("The conversation moved");
	});
	await assert.rejects(astgrep.rewrite({ pattern: "foo($A)", rewrite: "bar($A)", dryRun: false }), /moved/);
	assert.equal(await readFile(join(moved.root, "src", "app.ts"), "utf8"), SOURCE);
	assert.deepEqual(await readdir(join(moved.root, "src")), ["app.ts"]);
});
