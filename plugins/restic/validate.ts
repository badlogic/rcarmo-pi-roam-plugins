// Pure validation for `rcarmo.restic`: repository URIs, paths, retention, and credential env keys.
// Nothing here touches the network, a machine, or a secret value beyond checking its shape.

/** Backends restic accepts as a repository prefix, plus a local absolute path. */
export const REPOSITORY_SCHEMES = ["s3:", "b2:", "azure:", "gs:", "sftp:", "rest:", "rclone:"] as const;

/** Cloud credential environment keys a staged credential may carry. Anything else is refused. */
export const CREDENTIAL_ENV_KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_DEFAULT_REGION",
	"B2_ACCOUNT_ID",
	"B2_ACCOUNT_KEY",
	"AZURE_ACCOUNT_NAME",
	"AZURE_ACCOUNT_KEY",
	"AZURE_ACCOUNT_SAS",
	"GOOGLE_PROJECT_ID",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"OS_AUTH_URL",
	"OS_USERNAME",
	"OS_PASSWORD",
	"OS_TENANT_NAME",
	"OS_REGION_NAME",
] as const;

export type CredentialEnvKey = (typeof CREDENTIAL_ENV_KEYS)[number];

export interface Retention {
	readonly keepLast: number;
	readonly keepDaily: number;
	readonly keepWeekly: number;
	readonly keepMonthly: number;
}

export const EMPTY_RETENTION: Retention = { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 };

function hasControl(value: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
	return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * A repository URI restic can open, with no embedded password: a known backend prefix
 * (`s3:bucket/path`, `sftp:user@host:/path`, `rest:https://host/path`, …) or a local absolute path.
 * Embedded `user:password@` credentials are refused so a secret never lands in Thing state.
 */
export function validateRepositoryUri(raw: string): string {
	const uri = raw.trim();
	if (!uri) throw new Error("restic: repository URI is empty");
	if (uri.length > 2048) throw new Error("restic: repository URI is too long");
	if (hasControl(uri) || /\s/.test(uri)) throw new Error("restic: repository URI must not contain whitespace");
	if (uri.startsWith("-")) throw new Error("restic: repository URI must not start with a dash");
	if (/:\/\/[^/@:]+:[^/@]+@/.test(uri)) {
		throw new Error("restic: repository URI must not embed a password; stage credentials instead");
	}
	if (uri.startsWith("/")) return uri;
	const scheme = REPOSITORY_SCHEMES.find((prefix) => uri.toLowerCase().startsWith(prefix));
	if (!scheme) {
		throw new Error(`restic: repository must be an absolute path or start with ${REPOSITORY_SCHEMES.join(", ")}`);
	}
	if (uri.length <= scheme.length) throw new Error("restic: repository URI names no repository");
	return uri;
}

/** An absolute POSIX or Windows path to back up or restore into; the filesystem root is refused. */
export function validateAbsolutePath(raw: string, what = "path"): string {
	const path = raw.trim();
	if (!path) throw new Error(`restic: ${what} is empty`);
	if (path.length > 4096) throw new Error(`restic: ${what} is too long`);
	if (hasControl(path)) throw new Error(`restic: ${what} must not contain control characters`);
	if (path.startsWith("-")) throw new Error(`restic: ${what} must not start with a dash`);
	const posix = path.startsWith("/");
	const windows = /^[a-zA-Z]:[\\/]/.test(path);
	if (!posix && !windows) throw new Error(`restic: ${what} must be an absolute path`);
	if (path === "/" || /^[a-zA-Z]:[\\/]?$/.test(path)) {
		throw new Error(`restic: ${what} must not be the filesystem root`);
	}
	return path;
}

export function validateBackupPaths(raw: readonly string[]): string[] {
	if (raw.length === 0) throw new Error("restic: at least one backup path is required");
	if (raw.length > 64) throw new Error("restic: at most 64 backup paths");
	const paths = raw.map((path) => validateAbsolutePath(path, "backup path"));
	return [...new Set(paths)];
}

export function validateRetention(retention: Retention): Retention {
	for (const [key, value] of Object.entries(retention)) {
		if (!Number.isInteger(value) || value < 0 || value > 10_000) {
			throw new Error(`restic: retention ${key} must be an integer between 0 and 10000`);
		}
	}
	return retention;
}

/** Whether a retention policy keeps anything; `forget` with an empty policy is refused. */
export function retentionKeepsSomething(retention: Retention): boolean {
	return retention.keepLast + retention.keepDaily + retention.keepWeekly + retention.keepMonthly > 0;
}

/** `forget` policy flags for the non-zero retention counts, in a stable order. */
export function retentionArgs(retention: Retention): string[] {
	const args: string[] = [];
	if (retention.keepLast > 0) args.push("--keep-last", String(retention.keepLast));
	if (retention.keepDaily > 0) args.push("--keep-daily", String(retention.keepDaily));
	if (retention.keepWeekly > 0) args.push("--keep-weekly", String(retention.keepWeekly));
	if (retention.keepMonthly > 0) args.push("--keep-monthly", String(retention.keepMonthly));
	return args;
}

const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/i;

/** A restic snapshot ID (short or full hex); `latest` is refused so a restore names one snapshot. */
export function validateSnapshotId(raw: string): string {
	const id = raw.trim();
	if (!SNAPSHOT_ID.test(id)) throw new Error("restic: snapshot ID must be 8–64 hex characters");
	return id.toLowerCase();
}

/** The staged credential payload: the repository password plus allowlisted cloud env entries. */
export interface Credential {
	readonly password: string;
	readonly env: Readonly<Partial<Record<CredentialEnvKey, string>>>;
}

export function validateCredential(input: {
	readonly password: string;
	readonly env?: Readonly<Record<string, string>>;
}): Credential {
	if (!input.password) throw new Error("restic: repository password is empty");
	if (input.password.length > 4096) throw new Error("restic: repository password is too long");
	if (hasControl(input.password)) throw new Error("restic: repository password must not contain control characters");
	const env: Partial<Record<CredentialEnvKey, string>> = {};
	for (const [key, value] of Object.entries(input.env ?? {})) {
		if (!(CREDENTIAL_ENV_KEYS as readonly string[]).includes(key)) {
			throw new Error(`restic: credential env key ${key} is not allowed`);
		}
		if (!value || value.length > 8192 || hasControl(value)) {
			throw new Error(`restic: credential env value for ${key} is invalid`);
		}
		env[key as CredentialEnvKey] = value;
	}
	return { password: input.password, env };
}

/** Parses `KEY=value` lines from the make/settings form into a credential env record. */
export function parseCredentialEnv(text: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) throw new Error("restic: credential env lines must be KEY=value");
		env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
	}
	return env;
}

/** Replaces every secret value in `text` with a marker, for output that may be shown or stored. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) {
		if (secret.length >= 4) out = out.split(secret).join("[redacted]");
	}
	return out;
}
