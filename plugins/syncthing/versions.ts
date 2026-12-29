// Retained versions live in `.stversions` inside a synced folder. Syncthing archives a
// file when another device replaces or deletes it. This module lists those copies and
// restores one to a new path. It never overwrites a file and never follows a link.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, sep } from "node:path";
import { contains } from "./manager.ts";

export const VERSIONS_DIR = ".stversions";
const MAX_LISTED = 500;
const MAX_VISITED = 5000;
const MAX_DEPTH = 16;
const TAG = /~(\d{8}-\d{6})(?=\.[^./]*$|$)/;

export type RetainedVersion = {
	/** The copy's path relative to `.stversions`, as restore expects it. */
	readonly version: string;
	/** The original file's path relative to the folder. */
	readonly original: string;
	/** When Syncthing archived it, as `YYYY-MM-DDTHH:MM:SS` in the daemon's local time, or empty for an untagged copy. */
	readonly archived: string;
	readonly size: number;
};

function refused(): Error {
	return new Error("Choose a retained version and a destination inside this folder, without links or hidden folders.");
}

function cleanRelative(path: string, allowHidden: boolean): string {
	if (!path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || path.includes("\0"))
		throw refused();
	const parts = path.split("/");
	if (
		parts.some(
			(part) =>
				!part ||
				part === "." ||
				part === ".." ||
				part.trim() !== part ||
				/\p{Cc}/u.test(part) ||
				(!allowHidden && part.startsWith(".")),
		)
	)
		throw refused();
	return parts.join(sep);
}

/** Check every existing component below `base` is a real directory, never a link. */
async function realDirectories(base: string, relativeDir: string): Promise<void> {
	let current = base;
	const top = await lstat(base).catch(() => undefined);
	if (!top?.isDirectory()) throw refused();
	for (const part of relativeDir ? relativeDir.split(sep) : []) {
		current = join(current, part);
		const stat = await lstat(current).catch(() => undefined);
		if (!stat?.isDirectory()) throw refused();
	}
}

function originalOf(version: string): { original: string; archived: string } {
	const name = basename(version);
	const match = TAG.exec(name);
	const original = match ? name.replace(match[0], "") : name;
	const tag = match?.[1];
	const archived = tag
		? `${tag.slice(0, 4)}-${tag.slice(4, 6)}-${tag.slice(6, 8)}T${tag.slice(9, 11)}:${tag.slice(11, 13)}:${tag.slice(13, 15)}`
		: "";
	const dir = dirname(version);
	return { original: dir === "." ? original : posix.join(dir.split(sep).join("/"), original), archived };
}

/** List retained copies under `.stversions`, optionally below one original path. Bounded, no links followed. */
export async function listVersions(
	folder: string,
	under = "",
): Promise<{ versions: RetainedVersion[]; truncated: boolean }> {
	const root = join(folder, VERSIONS_DIR);
	const start = under ? cleanRelative(under, false) : "";
	const stat = await lstat(root).catch(() => undefined);
	if (!stat) return { versions: [], truncated: false };
	if (!stat.isDirectory()) throw refused();
	const versions: RetainedVersion[] = [];
	let visited = 0;
	let truncated = false;
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > MAX_DEPTH || truncated) return;
		const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (++visited > MAX_VISITED || versions.length >= MAX_LISTED) {
				truncated = true;
				return;
			}
			const rel = dir ? join(dir, entry.name) : entry.name;
			if (entry.isDirectory()) await walk(rel, depth + 1);
			else if (entry.isFile()) {
				const { original, archived } = originalOf(rel);
				if (
					start &&
					original !== start.split(sep).join("/") &&
					!original.startsWith(`${start.split(sep).join("/")}/`)
				)
					continue;
				const info = await lstat(join(root, rel)).catch(() => undefined);
				if (!info?.isFile()) continue;
				versions.push({ version: rel.split(sep).join("/"), original, archived, size: info.size });
			}
		}
	};
	await walk("", 0);
	return { versions, truncated };
}

/** The default new path for a restored copy: `name.restored-<tag>.ext` beside the original. */
export function restoredPath(version: string): string {
	const { original, archived } = originalOf(version.split("/").join(sep));
	const ext = extname(original);
	const stem = ext ? original.slice(0, -ext.length) : original;
	const tag = archived ? archived.replaceAll(/[-:]/g, "").replace("T", "-") : "copy";
	return `${stem}.restored-${tag}${ext}`;
}

export type RestorePlan = {
	readonly version: string;
	readonly to: string;
	readonly size: number;
	readonly fingerprint: string;
};

/** Check a restore can run now and fingerprint its source and destination. Writes nothing. */
export async function planRestore(folder: string, version: string, to?: string): Promise<RestorePlan> {
	const source = cleanRelative(version, false);
	const target = cleanRelative(to ?? restoredPath(version), false);
	if (target.split(sep)[0] === VERSIONS_DIR) throw refused();
	await realDirectories(join(folder, VERSIONS_DIR), dirname(source) === "." ? "" : dirname(source));
	await realDirectories(folder, dirname(target) === "." ? "" : dirname(target));
	const from = join(folder, VERSIONS_DIR, source);
	const into = join(folder, target);
	if (!contains(folder, into) || contains(join(folder, VERSIONS_DIR), into)) throw refused();
	const info = await lstat(from).catch(() => undefined);
	if (!info?.isFile()) throw refused();
	if (await lstat(into).catch(() => undefined))
		throw new Error("The destination already exists. Choose a new path for the restored copy.");
	const fingerprint = createHash("sha256")
		.update(JSON.stringify([folder, source, target, info.size, info.mtimeMs, info.ino]))
		.digest("hex");
	return {
		version: source.split(sep).join("/"),
		to: relative(folder, into).split(sep).join("/"),
		size: info.size,
		fingerprint,
	};
}

/** Copy a reviewed retained version to its new path if nothing changed since review. */
export async function restoreVersion(folder: string, plan: RestorePlan): Promise<void> {
	const current = await planRestore(folder, plan.version, plan.to);
	if (current.fingerprint !== plan.fingerprint)
		throw new Error("The retained version or destination changed. Review the restore again.");
	const from = join(folder, VERSIONS_DIR, ...plan.version.split("/"));
	const into = join(folder, ...plan.to.split("/"));
	const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
	let output: Awaited<ReturnType<typeof open>> | undefined;
	try {
		output = await open(
			into,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		for (;;) {
			const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
			if (!bytesRead) break;
			await output.write(buffer, 0, bytesRead);
		}
		await output.sync();
		await output.close();
		output = undefined;
	} catch (error) {
		if (output) {
			await output.close().catch(() => undefined);
			await rm(into, { force: true }).catch(() => undefined);
		}
		throw error;
	} finally {
		await input.close();
	}
}
