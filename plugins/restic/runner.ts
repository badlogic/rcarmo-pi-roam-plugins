// Running restic on a target machine for `rcarmo.restic`.
//
// Every command is an argv array (no shell). The repository password reaches restic only through
// `RESTIC_PASSWORD_FILE`: a temp file on the target machine, chmod 0600 before the password is
// written, removed in `finally`. Cloud credentials travel in the exec environment the server
// controls. Neither ever appears in argv, in returned output (redacted), or in logs.

import type { Context } from "@earendil-works/pi-roam/v1";
import {
	type Credential,
	type Retention,
	redactSecrets,
	retentionArgs,
	retentionKeepsSomething,
	validateAbsolutePath,
	validateBackupPaths,
	validateRepositoryUri,
	validateSnapshotId,
} from "./validate.ts";

export type RunKind = "init" | "snapshots" | "backup" | "check" | "forget" | "restore";

export interface SnapshotRow {
	readonly id: string;
	readonly shortId: string;
	readonly time: string;
	readonly hostname: string;
	readonly paths: readonly string[];
	readonly tags: readonly string[];
}

export interface RunOutcome {
	readonly kind: RunKind;
	readonly ok: boolean;
	readonly exitCode: number;
	/** One-line structured summary (snapshot ID, counts), already redacted. */
	readonly summary: string;
	/** Redacted tail of combined output, capped. */
	readonly outputTail: string;
	readonly snapshots?: readonly SnapshotRow[];
	readonly snapshotId?: string;
}

/** The slice of a machine's `ExecutionEnv` a run needs; structural so tests can stand it in. */
export interface ResticEnv {
	exec(
		command: readonly string[],
		options: {
			readonly env?: Record<string, string>;
			readonly timeout?: number;
			readonly onOutput?: (text: string, context: Context, info: { readonly stream: string }) => void;
		},
		context: Context,
	): Promise<
		| { readonly ok: true; readonly value: { readonly exitCode: number } }
		| { readonly ok: false; readonly error: { readonly message: string } }
	>;
	createTempFile(
		options: { readonly prefix?: string } | undefined,
		context: Context,
	): Promise<
		| { readonly ok: true; readonly value: string }
		| { readonly ok: false; readonly error: { readonly message: string } }
	>;
	writeFile(
		path: string,
		content: string | Uint8Array,
		context: Context,
	): Promise<
		| { readonly ok: true; readonly value: unknown }
		| { readonly ok: false; readonly error: { readonly message: string } }
	>;
	remove(path: string, options: { readonly force?: boolean } | undefined, context: Context): Promise<unknown>;
	fileInfo(
		path: string,
		context: Context,
	): Promise<
		| { readonly ok: true; readonly value: unknown }
		| { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }
	>;
	listDir(
		path: string,
		context: Context,
	): Promise<
		| { readonly ok: true; readonly value: readonly unknown[] }
		| { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }
	>;
}

const OUTPUT_CAP = 256 * 1024;
const TAIL_CAP = 4000;
const RUN_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** The restic argv for one operation. Pure, so tests pin exactly what would run. */
export function resticArgs(
	kind: RunKind,
	input: {
		readonly repository: string;
		readonly paths?: readonly string[];
		readonly retention?: Retention;
		readonly snapshotId?: string;
		readonly target?: string;
	},
): string[] {
	const repository = validateRepositoryUri(input.repository);
	const base = ["restic", "--repo", repository, "--no-cache"];
	switch (kind) {
		case "init":
			return [...base, "init", "--json"];
		case "snapshots":
			return [...base, "snapshots", "--json"];
		case "backup":
			return [...base, "backup", "--json", "--", ...validateBackupPaths(input.paths ?? [])];
		case "check":
			return [...base, "check"];
		case "forget": {
			if (!input.retention || !retentionKeepsSomething(input.retention)) {
				throw new Error("restic: set a retention policy before forgetting snapshots");
			}
			return [...base, "forget", "--prune", "--json", ...retentionArgs(input.retention)];
		}
		case "restore": {
			const snapshotId = validateSnapshotId(input.snapshotId ?? "");
			const target = validateAbsolutePath(input.target ?? "", "restore target");
			return [...base, "restore", "--json", "--target", target, snapshotId];
		}
	}
}

/** Parses `restic snapshots --json` output into rows; unknown fields are dropped. */
export function parseSnapshots(stdout: string): SnapshotRow[] {
	const parsed: unknown = JSON.parse(stdout);
	if (!Array.isArray(parsed)) throw new Error("restic: snapshots output was not a list");
	return parsed.map((row) => {
		const record = row as Record<string, unknown>;
		const id = typeof record.id === "string" ? record.id : "";
		return {
			id,
			shortId: typeof record.short_id === "string" ? record.short_id : id.slice(0, 8),
			time: typeof record.time === "string" ? record.time : "",
			hostname: typeof record.hostname === "string" ? record.hostname : "",
			paths: Array.isArray(record.paths) ? record.paths.filter((p): p is string => typeof p === "string") : [],
			tags: Array.isArray(record.tags) ? record.tags.filter((t): t is string => typeof t === "string") : [],
		};
	});
}

/** The last JSON object line of a `--json` run (restic's summary message), if it parses. */
export function lastJsonLine(stdout: string): Record<string, unknown> | undefined {
	const lines = stdout.trim().split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line?.startsWith("{")) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
		} catch {
			// Not a JSON line; keep looking.
		}
	}
	return undefined;
}

function summarise(kind: RunKind, ok: boolean, stdout: string, snapshots?: readonly SnapshotRow[]): string {
	if (kind === "snapshots") return `${snapshots?.length ?? 0} snapshot(s)`;
	const summary = lastJsonLine(stdout);
	if (kind === "backup" && summary) {
		const id = typeof summary.snapshot_id === "string" ? summary.snapshot_id.slice(0, 8) : undefined;
		const files = typeof summary.total_files_processed === "number" ? summary.total_files_processed : undefined;
		return (
			[id ? `snapshot ${id}` : undefined, files !== undefined ? `${files} file(s)` : undefined]
				.filter(Boolean)
				.join(", ") || (ok ? "backup complete" : "backup failed")
		);
	}
	if (kind === "restore" && summary) {
		const files = typeof summary.total_files === "number" ? summary.total_files : undefined;
		return files !== undefined ? `restored ${files} file(s)` : ok ? "restore complete" : "restore failed";
	}
	return ok ? `${kind} complete` : `${kind} failed`;
}

/**
 * Runs one restic operation on `env`. Restore refuses a non-empty target unless `overwrite` is set,
 * so it never silently overwrites. Output is capped and redacted before it leaves this module.
 */
export async function runRestic(
	env: ResticEnv,
	kind: RunKind,
	input: {
		readonly repository: string;
		readonly credential: Credential;
		readonly paths?: readonly string[];
		readonly retention?: Retention;
		readonly snapshotId?: string;
		readonly target?: string;
		readonly overwrite?: boolean;
		readonly platform?: "posix" | "windows";
	},
	context: Context,
): Promise<RunOutcome> {
	const args = resticArgs(kind, input);
	if (kind === "restore" && !input.overwrite) {
		const target = validateAbsolutePath(input.target ?? "", "restore target");
		const info = await env.fileInfo(target, context);
		if (info.ok) {
			const listing = await env.listDir(target, context);
			if (listing.ok && listing.value.length > 0) {
				throw new Error(
					"restic: restore target is not empty; choose an empty folder or confirm overwrite explicitly",
				);
			}
			if (!listing.ok) throw new Error("restic: restore target exists and is not a folder");
		}
	}

	const secrets = [input.credential.password, ...Object.values(input.credential.env)];
	const temp = await env.createTempFile({ prefix: "rcarmo-restic-" }, context);
	if (!temp.ok) throw new Error(`restic: could not create a password file on the machine: ${temp.error.message}`);
	const passwordFile = temp.value;
	try {
		if (input.platform !== "windows") {
			const chmod = await env.exec(["chmod", "600", passwordFile], {}, context);
			if (!chmod.ok || chmod.value.exitCode !== 0) {
				throw new Error("restic: could not restrict the password file on the machine");
			}
		}
		const written = await env.writeFile(passwordFile, input.credential.password, context);
		if (!written.ok) throw new Error(`restic: could not write the password file: ${written.error.message}`);

		let stdout = "";
		let combined = "";
		const result = await env.exec(
			args,
			{
				env: {
					...input.credential.env,
					RESTIC_PASSWORD_FILE: passwordFile,
					RESTIC_PROGRESS_FPS: "0",
				},
				timeout: RUN_TIMEOUT_MS,
				onOutput: (text, _ctx, info) => {
					if (combined.length < OUTPUT_CAP) combined += text;
					if (info.stream === "stdout" && stdout.length < OUTPUT_CAP) stdout += text;
				},
			},
			context,
		);
		if (!result.ok)
			throw new Error(`restic: could not run on the machine: ${redactSecrets(result.error.message, secrets)}`);
		const exitCode = result.value.exitCode;
		const ok = exitCode === 0;
		let snapshots: SnapshotRow[] | undefined;
		if (kind === "snapshots" && ok) snapshots = parseSnapshots(stdout);
		const summaryLine = lastJsonLine(stdout);
		const snapshotId =
			kind === "backup" && typeof summaryLine?.snapshot_id === "string" ? summaryLine.snapshot_id : undefined;
		return {
			kind,
			ok,
			exitCode,
			summary: redactSecrets(summarise(kind, ok, stdout, snapshots), secrets),
			outputTail: redactSecrets(combined.slice(-TAIL_CAP), secrets),
			...(snapshots ? { snapshots } : {}),
			...(snapshotId ? { snapshotId } : {}),
		};
	} finally {
		await env.remove(passwordFile, { force: true }, context).catch(() => undefined);
	}
}
