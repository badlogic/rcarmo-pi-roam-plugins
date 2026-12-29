// Pure scan model for `rcarmo.daisy`: ignore matching, root validation, `du`/`df`
// output parsing, and flat-node aggregation. No host imports, so server, pane and
// tests share it.
//
// Provenance: ignore defaults and matching adapted from rcarmo/daisy (MIT,
// © Rui Carmo) at 011ae038cccc00defc0875079e435082452267f1 (`src/utils.ts`
// `DEFAULT_IGNORE`/`shouldIgnore`, `docs/IGNORE.md`), plus `.svn`.

export const DEFAULT_IGNORES: readonly string[] = [
	"node_modules",
	".git",
	".svn",
	".DS_Store",
	"*.swp",
	"*.swo",
	".Trash",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"coverage",
	"dist",
	".next",
	".turbo",
];

export const DEFAULT_DEPTH = 6;
export const MAX_DEPTH = 12;
export const MAX_NODES = 20_000;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SCAN_TIMEOUT_MS = 10 * 60_000;
export const REACH_TIMEOUT_MS = 15_000;

/** Daisy's glob-lite: `*suffix`, `prefix*`, or an exact name. Matches the basename. */
export function shouldIgnore(name: string, patterns: readonly string[]): boolean {
	const base = name.split(/[\\/]/).pop() ?? "";
	for (const pattern of patterns) {
		if (!pattern) continue;
		if (pattern.startsWith("*") && pattern.endsWith("*") && pattern.length > 2) {
			if (base.includes(pattern.slice(1, -1))) return true;
		} else if (pattern.startsWith("*")) {
			if (base.endsWith(pattern.slice(1))) return true;
		} else if (pattern.endsWith("*")) {
			if (base.startsWith(pattern.slice(0, -1))) return true;
		} else if (base === pattern) {
			return true;
		}
	}
	return false;
}

export type RootPlatform = "posix" | "windows";

/**
 * Validates a scan root for the target platform. `~` and `~/…` (or `~\…`) are
 * accepted and expanded by the server against the machine's home; anything else must
 * be absolute. Control characters are refused so a root can never smuggle a second
 * command or line into `du` output parsing.
 */
export function validateRoot(root: string, platform: RootPlatform): string | undefined {
	const trimmed = root.trim();
	if (!trimmed) return "Enter a folder to scan.";
	if (trimmed.length > 1024) return "That path is too long.";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "That path contains control characters.";
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return undefined;
	if (platform === "windows") {
		if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) return undefined;
		return "Enter an absolute Windows path such as C:\\Users, or ~ for home.";
	}
	if (trimmed.startsWith("/")) return undefined;
	return "Enter an absolute path such as /home, or ~ for home.";
}

/** Expands a leading `~` against the machine's home folder. */
export function expandRoot(root: string, home: string, platform: RootPlatform): string {
	const trimmed = root.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		const sep = platform === "windows" ? "\\" : "/";
		const base = home.replace(/[\\/]+$/, "");
		return `${base}${sep}${trimmed.slice(2).replace(/[\\/]/g, sep)}`;
	}
	return trimmed;
}

/** True when `path` is `prefix` itself or below it (either separator spelling). */
export function isUnder(path: string, prefix: string): boolean {
	const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
	const p = norm(path);
	const base = norm(prefix);
	return p === base || p.startsWith(`${base}/`);
}

export type NodeKind = "dir" | "file" | "link" | "other";

/** One flat scan node on the wire. `parent` is an index into the same array, -1 at the root. */
export interface FlatNode {
	readonly path: string;
	readonly name: string;
	readonly parent: number;
	readonly size: number;
	readonly kind: NodeKind;
	readonly depth: number;
	readonly partial: boolean;
}

export interface DuParse {
	readonly nodes: FlatNode[];
	readonly totalBytes: number;
	readonly truncated: boolean;
}

/**
 * Parses `du -k -d <depth> -- <root>` output (`<KiB>\t<path>` per line, deepest
 * first, root last). Paths may contain spaces; a path containing a tab or newline
 * cannot be represented and its line is skipped. Directory sizes are `du`'s own
 * allocated totals; a synthetic "(files)" child carries the remainder a directory
 * holds beyond its listed subdirectories, so the sunburst shares add up.
 */
export function parseDuOutput(text: string, root: string, options: { maxNodes?: number } = {}): DuParse {
	const maxNodes = options.maxNodes ?? MAX_NODES;
	const entries: { path: string; bytes: number }[] = [];
	const seen = new Set<string>();
	for (const line of text.split("\n")) {
		const tab = line.indexOf("\t");
		if (tab <= 0) continue;
		const kib = Number(line.slice(0, tab).trim());
		const path = line.slice(tab + 1).replace(/\r$/, "");
		if (!Number.isFinite(kib) || kib < 0 || !path || seen.has(path)) continue;
		seen.add(path);
		entries.push({ path, bytes: kib * 1024 });
	}
	const rootEntry =
		entries.find((entry) => entry.path === root) ??
		entries.reduce<{ path: string; bytes: number } | undefined>(
			(best, entry) => (best === undefined || entry.path.length < best.path.length ? entry : best),
			undefined,
		);
	if (!rootEntry) return { nodes: [], totalBytes: 0, truncated: false };

	const depthOf = (path: string) => {
		const rel = path.slice(rootEntry.path.length).replace(/^\//, "");
		return rel === "" ? 0 : rel.split("/").length;
	};
	const sorted = entries
		.filter((entry) => entry.path === rootEntry.path || entry.path.startsWith(`${rootEntry.path}/`))
		.sort((a, b) => depthOf(a.path) - depthOf(b.path) || b.bytes - a.bytes);
	const truncated = sorted.length > maxNodes;
	const kept = truncated ? sorted.slice(0, maxNodes) : sorted;

	const indexByPath = new Map<string, number>();
	const nodes: FlatNode[] = [];
	for (const entry of kept) {
		const depth = depthOf(entry.path);
		const parentPath = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
		const parent = depth === 0 ? -1 : (indexByPath.get(parentPath) ?? 0);
		indexByPath.set(entry.path, nodes.length);
		nodes.push({
			path: entry.path,
			name: depth === 0 ? entry.path : (entry.path.split("/").pop() ?? entry.path),
			parent,
			size: entry.bytes,
			kind: "dir",
			depth,
			partial: false,
		});
	}
	return { nodes: withRemainders(nodes), totalBytes: rootEntry.bytes, truncated };
}

/**
 * Adds a "(other)" child wherever listed children sum to less than the parent, so
 * partition shares are honest. The remainder is the parent's own files plus anything
 * below the depth or node bound.
 */
export function withRemainders(nodes: readonly FlatNode[]): FlatNode[] {
	const childSum = new Map<number, number>();
	for (const node of nodes) {
		if (node.parent >= 0) childSum.set(node.parent, (childSum.get(node.parent) ?? 0) + node.size);
	}
	const out = [...nodes];
	nodes.forEach((node, index) => {
		const listed = childSum.get(index);
		if (listed === undefined) return;
		const remainder = node.size - listed;
		if (remainder > 0) {
			out.push({
				path: `${node.path}/(other)`,
				name: "(other)",
				parent: index,
				size: remainder,
				kind: "other",
				depth: node.depth + 1,
				partial: false,
			});
		}
	});
	return out;
}

export interface Capacity {
	readonly totalBytes: number;
	readonly freeBytes: number;
	readonly usedBytes: number;
}

/** Parses `df -kP <root>` defensively: last data line, KiB columns. */
export function parseDfOutput(text: string): Capacity | undefined {
	const lines = text.trim().split("\n").filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const fields = lines[i]!.trim().split(/\s+/);
		// Filesystem 1024-blocks Used Available Capacity Mounted-on
		if (fields.length < 6) continue;
		const total = Number(fields[1]);
		const used = Number(fields[2]);
		const free = Number(fields[3]);
		if ([total, used, free].every((n) => Number.isFinite(n) && n >= 0) && total > 0) {
			return { totalBytes: total * 1024, usedBytes: used * 1024, freeBytes: free * 1024 };
		}
	}
	return undefined;
}

/** A tree node rebuilt from flat wire nodes, for the sunburst and lists. */
export interface TreeNode {
	readonly name: string;
	readonly path: string;
	readonly size: number;
	readonly kind: NodeKind;
	readonly depth: number;
	readonly partial: boolean;
	readonly children: TreeNode[];
}

export function flatToTree(nodes: readonly FlatNode[]): TreeNode | undefined {
	if (nodes.length === 0) return undefined;
	const built: TreeNode[] = nodes.map((node) => ({
		name: node.name,
		path: node.path,
		size: node.size,
		kind: node.kind,
		depth: node.depth,
		partial: node.partial,
		children: [],
	}));
	let root: TreeNode | undefined;
	nodes.forEach((node, index) => {
		if (node.parent < 0 || node.parent === index) root = built[index];
		else built[node.parent]?.children.push(built[index]!);
	});
	for (const node of built) node.children.sort((a, b) => b.size - a.size);
	return root ?? built[0];
}

/** Largest entries below the root, for lists and agent summaries. */
export function largestEntries(nodes: readonly FlatNode[], limit = 15): FlatNode[] {
	return nodes
		.filter((node) => node.depth > 0 && node.kind !== "other")
		.sort((a, b) => b.size - a.size)
		.slice(0, limit);
}

/** Human-readable bytes (daisy's `formatBytes`, binary units). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
	const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	const value = bytes / 1024 ** i;
	return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

/** Clamps a requested depth to the supported range. */
export function clampDepth(depth: number | undefined): number {
	if (depth === undefined || !Number.isFinite(depth)) return DEFAULT_DEPTH;
	return Math.min(MAX_DEPTH, Math.max(1, Math.floor(depth)));
}

/**
 * Caps retained nodes at `limit`, keeping the largest. Ancestors survive because a
 * parent is never smaller than its children and ties break towards shallower depth;
 * dropped weight folds into the parent's "(other)" remainder on the next
 * `withRemainders` pass.
 */
export function capFlatNodes(nodes: readonly FlatNode[], limit = MAX_NODES): FlatNode[] {
	if (nodes.length <= limit) return [...nodes];
	const ranked = nodes
		.map((node, index) => ({ node, index }))
		.sort((a, b) => b.node.size - a.node.size || a.node.depth - b.node.depth)
		.slice(0, limit);
	const keep = new Set(ranked.map((entry) => entry.index));
	const remap = new Map<number, number>();
	const out: FlatNode[] = [];
	nodes.forEach((node, index) => {
		if (!keep.has(index)) return;
		remap.set(index, out.length);
		out.push({
			...node,
			parent: node.parent < 0 ? -1 : (remap.get(node.parent) ?? 0),
		});
	});
	return out;
}
