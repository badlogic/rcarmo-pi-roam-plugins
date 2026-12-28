import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { parseSnapshots, type ResticEnv, resticArgs, runRestic } from "../runner.ts";

const credential = { password: "correct horse battery", env: { AWS_SECRET_ACCESS_KEY: "shhh-secret" } };

function fakeEnv(options?: {
	readonly exitCode?: number;
	readonly stdout?: string;
	readonly targetEntries?: readonly string[];
}) {
	const calls: { argv: readonly string[]; env?: Record<string, string> }[] = [];
	const files = new Map<string, string>();
	const removed: string[] = [];
	const env: ResticEnv = {
		exec: async (argv, execOptions) => {
			calls.push({ argv, env: execOptions.env });
			if (argv[0] === "restic") {
				execOptions.onOutput?.(options?.stdout ?? "", context, { stream: "stdout" });
				execOptions.onOutput?.("password is correct horse battery\n", context, { stream: "stderr" });
			}
			return { ok: true, value: { exitCode: options?.exitCode ?? 0 } };
		},
		createTempFile: async () => ({ ok: true, value: "/tmp/rcarmo-restic-test" }),
		writeFile: async (path, content) => {
			files.set(path, String(content));
			return { ok: true, value: undefined };
		},
		remove: async (path) => {
			removed.push(path);
			files.delete(path);
		},
		fileInfo: async () =>
			options?.targetEntries
				? { ok: true, value: { isDirectory: true } }
				: { ok: false, error: { code: "not_found", message: "missing" } },
		listDir: async () => ({ ok: true, value: options?.targetEntries ?? [] }),
	};
	return { env, calls, files, removed };
}

it("builds argv without a shell and without secrets", () => {
	assert.deepEqual(resticArgs("backup", { repository: "s3:bucket/path", paths: ["/home/user"] }), [
		"restic",
		"--repo",
		"s3:bucket/path",
		"--no-cache",
		"backup",
		"--json",
		"--",
		"/home/user",
	]);
	assert.throws(
		() =>
			resticArgs("forget", {
				repository: "/srv/repo",
				retention: { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 },
			}),
		/retention policy/,
	);
});

it("runs backup with the password in a 0600 file, redacts output, and removes the file", async () => {
	const { env, calls, removed } = fakeEnv({
		stdout: '{"message_type":"summary","snapshot_id":"abcdef123456","total_files_processed":42}\n',
	});
	const outcome = await runRestic(
		env,
		"backup",
		{ repository: "s3:bucket/path", credential, paths: ["/home/user"] },
		context,
	);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.snapshotId, "abcdef123456");
	assert.match(outcome.summary, /snapshot abcdef12, 42 file/);
	assert.doesNotMatch(outcome.outputTail, /correct horse/);
	assert.match(outcome.outputTail, /\[redacted\]/);
	// chmod 600 ran before restic, and no argv carried the password or cloud secret.
	assert.deepEqual(calls[0]?.argv, ["chmod", "600", "/tmp/rcarmo-restic-test"]);
	for (const call of calls) {
		assert.ok(!call.argv.join(" ").includes("correct horse"));
		assert.ok(!call.argv.join(" ").includes("shhh-secret"));
	}
	const resticCall = calls.find((call) => call.argv[0] === "restic");
	assert.equal(resticCall?.env?.RESTIC_PASSWORD_FILE, "/tmp/rcarmo-restic-test");
	assert.equal(resticCall?.env?.AWS_SECRET_ACCESS_KEY, "shhh-secret");
	assert.deepEqual(removed, ["/tmp/rcarmo-restic-test"]);
});

it("parses snapshots and refuses a non-empty restore target without overwrite", async () => {
	const rows = parseSnapshots(
		JSON.stringify([
			{ id: "abcdef123456", short_id: "abcdef12", time: "2026-12-28T00:00:00Z", hostname: "nas", paths: ["/home"] },
		]),
	);
	assert.equal(rows[0]?.shortId, "abcdef12");
	assert.deepEqual(rows[0]?.tags, []);

	const { env, calls } = fakeEnv({ targetEntries: ["existing.txt"] });
	await assert.rejects(
		runRestic(
			env,
			"restore",
			{ repository: "/srv/repo", credential, snapshotId: "abcdef12", target: "/srv/restore" },
			context,
		),
		/not empty/,
	);
	assert.equal(calls.length, 0, "restic never ran");

	const allowed = fakeEnv({ targetEntries: ["existing.txt"], stdout: '{"total_files":3}\n' });
	const outcome = await runRestic(
		allowed.env,
		"restore",
		{ repository: "/srv/repo", credential, snapshotId: "abcdef12", target: "/srv/restore", overwrite: true },
		context,
	);
	assert.equal(outcome.ok, true);
	assert.match(outcome.summary, /restored 3/);
});
