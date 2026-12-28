import assert from "node:assert/strict";
import { it } from "node:test";
import {
	parseCredentialEnv,
	redactSecrets,
	retentionArgs,
	validateAbsolutePath,
	validateBackupPaths,
	validateCredential,
	validateRepositoryUri,
	validateSnapshotId,
} from "../validate.ts";

it("accepts backend URIs and local paths, refuses embedded passwords", () => {
	assert.equal(validateRepositoryUri("s3:s3.amazonaws.com/bucket/path"), "s3:s3.amazonaws.com/bucket/path");
	assert.equal(validateRepositoryUri("sftp:user@host:/srv/repo"), "sftp:user@host:/srv/repo");
	assert.equal(validateRepositoryUri("/srv/restic-repo"), "/srv/restic-repo");
	assert.throws(() => validateRepositoryUri("rest:https://user:secret@host/repo"), /embed a password/);
	assert.throws(() => validateRepositoryUri("relative/path"), /absolute path or start with/);
	assert.throws(() => validateRepositoryUri("--repo"), /dash/);
	assert.throws(() => validateRepositoryUri("s3:has space"), /whitespace/);
});

it("validates backup and restore paths", () => {
	assert.deepEqual(validateBackupPaths(["/home/user/docs", "/home/user/docs", "/etc"]), ["/home/user/docs", "/etc"]);
	assert.throws(() => validateBackupPaths([]), /at least one/);
	assert.throws(() => validateAbsolutePath("relative"), /absolute/);
	assert.throws(() => validateAbsolutePath("/"), /root/);
	assert.throws(() => validateAbsolutePath("-rf"), /dash/);
});

it("builds retention flags only for non-zero counts", () => {
	assert.deepEqual(retentionArgs({ keepLast: 7, keepDaily: 0, keepWeekly: 4, keepMonthly: 0 }), [
		"--keep-last",
		"7",
		"--keep-weekly",
		"4",
	]);
});

it("validates snapshot IDs and refuses latest", () => {
	assert.equal(validateSnapshotId("ABCDEF12"), "abcdef12");
	assert.throws(() => validateSnapshotId("latest"), /hex/);
	assert.throws(() => validateSnapshotId("abc; rm -rf /"), /hex/);
});

it("allowlists credential env keys and redacts secret values", () => {
	const credential = validateCredential({
		password: "correct horse",
		env: { AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "shhh-secret" },
	});
	assert.equal(credential.env.AWS_ACCESS_KEY_ID, "AKIAEXAMPLE");
	assert.throws(() => validateCredential({ password: "x", env: { LD_PRELOAD: "/tmp/evil.so" } }), /not allowed/);
	assert.throws(() => validateCredential({ password: "" }), /empty/);
	assert.equal(redactSecrets("leaked shhh-secret here", ["shhh-secret"]), "leaked [redacted] here");
	assert.deepEqual(parseCredentialEnv("AWS_ACCESS_KEY_ID=AKIA\n\nB2_ACCOUNT_ID=abc=def"), {
		AWS_ACCESS_KEY_ID: "AKIA",
		B2_ACCOUNT_ID: "abc=def",
	});
	assert.throws(() => parseCredentialEnv("no-equals"), /KEY=value/);
});
