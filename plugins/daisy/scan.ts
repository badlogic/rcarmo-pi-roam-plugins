// Scan engine for `rcarmo.daisy`. Runs on the server facet against a reached
// machine host: POSIX machines are measured with `du` (allocated disk usage),
// Windows machines and exec failures fall back to a bounded filesystem walk
// (apparent sizes). Every command is an argv array — user data is never
// interpolated into a shell string — and output, depth, nodes and time are capped.
//
// Provenance: traversal and ignore ideas adapted from rcarmo/daisy (MIT,
// © Rui Carmo) at 011ae038cccc00defc0875079e435082452267f1 (`src/scanner.ts`).

import type { Context } from "@earendil-works/pi-roam/v1";
import {
	type Capacity,
	capFlatNodes,
	DEFAULT_IGNORES,
	type FlatNode,
	isUnder,
	MAX_NODES,
	MAX_OUTPUT_BYTES,
	type NodeKind,
	parseDfOutput,
	parseDuOutput,
	SCAN_TIMEOUT_MS,
	shouldIgnore,
	withRemainders,
} from "./model.ts";

/** The slice of a machine host the engine needs (structurally `MachineHost`). */
export interface ScanHost {
	readonly env: ScanEnv;
	readonly home: string;
	readonly hidden: readonly string[];
	readonly platform: "posix" | "windows";
}

export interface ScanFileInfo {
	readonly name: string;
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	readonly mtimeMs: number;
}

export type ScanResultOrError<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export interface ScanEnv {
	exec(
		argv: readonly string[],
		options: {
			timeout?: number;
			onOutput?: (text: string, context: Context, info: { stream: "stdout" | "stderr" }) => void;
		},
		context: Context,
	): Promise<ScanResultOrError<{ exitCode: number }>>;
	listDir(path: string, context: Context): Promise<ScanResultOrError<ScanFileInfo[]>>;
	fileInfo(path: string, context: Context): Promise<ScanResultOrError<ScanFileInfo>>;
}

export interface ScanOptions {
	readonly root: string;
	readonly depth: number;
	readonly ignoreDefaults: boolean;
	readonly extraIgnores: readonly string[];
	readonly oneFileSystem: boolean;
	readonly signal: AbortSignal;
	readonly onProgress?: ((phase: string, entries: number) => void) | undefined;
}

export interface ScanOutcome {
	readonly method: "du" | "walk";
	readonly nodes: FlatNode[];
	readonly totalBytes: number;
	readonly capacity?: Capacity | undefined;
	readonly truncated: boolean;
	readonly skipped: number;
	readonly warnings: string[];
}

interface ExecCapture {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly outputTruncated: boolean;
}

/** Runs one argv command, retaining at most `MAX_OUTPUT_BYTES` of combined output. */
async function capture(
	env: ScanEnv,
	argv: readonly string[],
	timeoutMs: number,
	ctx: Context,
	onEntries?: (entries: number) => void,
): Promise<ExecCapture | { errorCode: string; message: string }> {
	let stdout = "";
	let stderr = "";
	let retained = 0;
	let outputTruncated = false;
	let lines = 0;
	const result = await env.exec(
		argv,
		{
			timeout: timeoutMs,
			onOutput: (text, _context, info) => {
				if (info.stream === "stdout" && onEntries) {
					lines += text.split("\n").length - 1;
					onEntries(lines);
				}
				if (retained >= MAX_OUTPUT_BYTES) {
					outputTruncated = true;
					return;
				}
				const room = MAX_OUTPUT_BYTES - retained;
				const kept = text.length > room ? text.slice(0, room) : text;
				if (kept.length < text.length) outputTruncated = true;
				retained += kept.length;
				if (info.stream === "stdout") stdout += kept;
				else stderr += kept;
			},
		},
		ctx,
	);
	if (!result.ok) return { errorCode: result.error.code, message: result.error.message };
	return { exitCode: result.value.exitCode, stdout, stderr, outputTruncated };
}

type DuFlavour = "gnu" | "bsd" | "unknown";

/** Probes the `du` flavour with argv-only commands; never a shell string. */
async function probeDu(env: ScanEnv, ctx: Context): Promise<DuFlavour> {
	const version = await capture(env, ["du", "--version"], 10_000, ctx);
	if (!("errorCode" in version) && /gnu|coreutils/i.test(version.stdout + version.stderr)) {
		return "gnu";
	}
	const uname = await capture(env, ["uname", "-s"], 10_000, ctx);
	if (!("errorCode" in uname) && /darwin|bsd/i.test(uname.stdout)) return "bsd";
	if (!("errorCode" in uname) && /linux/i.test(uname.stdout)) return "gnu";
	return "unknown";
}

function duArgv(flavour: DuFlavour, options: ScanOptions, ignores: readonly string[], withExcludes: boolean): string[] {
	const argv = ["du", "-k", "-d", String(options.depth)];
	if (options.oneFileSystem) argv.push("-x");
	if (withExcludes) {
		for (const pattern of ignores) {
			if (flavour === "gnu") argv.push(`--exclude=${pattern}`);
			else if (flavour === "bsd") argv.push("-I", pattern);
		}
	}
	argv.push("--", options.root);
	return argv;
}

/** Drops ignored subtrees from parsed nodes and renumbers parents. */
export function filterIgnored(nodes: readonly FlatNode[], ignores: readonly string[]): FlatNode[] {
	if (ignores.length === 0) return [...nodes];
	const dropped = new Set<number>();
	nodes.forEach((node, index) => {
		if (node.depth > 0 && (shouldIgnore(node.name, ignores) || dropped.has(node.parent))) {
			dropped.add(index);
		}
	});
	if (dropped.size === 0) return [...nodes];
	const remap = new Map<number, number>();
	const out: FlatNode[] = [];
	nodes.forEach((node, index) => {
		if (dropped.has(index)) return;
		remap.set(index, out.length);
		out.push({ ...node, parent: node.parent < 0 ? -1 : (remap.get(node.parent) ?? 0) });
	});
	return out;
}

async function scanWithDu(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
): Promise<ScanOutcome | undefined> {
	const warnings: string[] = [];
	options.onProgress?.("Probing du", 0);
	const flavour = await probeDu(host.env, ctx);
	options.signal.throwIfAborted();

	let run = await capture(
		host.env,
		duArgv(flavour, options, ignores, flavour !== "unknown"),
		SCAN_TIMEOUT_MS,
		ctx,
		(entries) => options.onProgress?.("Scanning with du", entries),
	);
	if ("errorCode" in run) {
		if (run.errorCode === "aborted" || run.errorCode === "timeout") throw new Error(run.message);
		return undefined; // spawn_error / shell_unavailable: walk instead.
	}
	// Unsupported flags (old du, busybox): retry plain, then post-filter ignores.
	if (run.exitCode !== 0 && run.stdout.trim() === "" && /invalid|unknown|unrecognized|usage/i.test(run.stderr)) {
		warnings.push("This du does not support depth or exclude flags; results were filtered afterwards.");
		run = await capture(host.env, ["du", "-k", options.root], SCAN_TIMEOUT_MS, ctx, (entries) =>
			options.onProgress?.("Scanning with du", entries),
		);
		if ("errorCode" in run) return undefined;
	}
	options.signal.throwIfAborted();

	const parsed = parseDuOutput(run.stdout, options.root);
	if (parsed.nodes.length === 0) return undefined;
	let nodes = filterIgnored(
		parsed.nodes.filter((node) => !host.hidden.some((hidden) => isUnder(node.path, hidden))),
		flavour === "unknown" ? ignores : [],
	);
	// Depth bound for the plain-du fallback path.
	nodes = nodes.filter((node) => node.depth <= options.depth);
	nodes = capFlatNodes(
		withRemainders(
			capFlatNodes(
				nodes.filter((node) => node.kind !== "other"),
				MAX_NODES - 1024,
			),
		),
	);
	const root = nodes.find((node) => node.depth === 0);
	const skipped = run.stderr.split("\n").filter((line) => /permission denied|not permitted/i.test(line)).length;
	if (run.exitCode !== 0) {
		warnings.push("du reported errors; unreadable folders are missing or partial.");
	}
	if (run.outputTruncated || parsed.truncated) {
		warnings.push("The scan hit its entry limit; small folders were folded into (other).");
	}

	options.onProgress?.("Reading capacity", parsed.nodes.length);
	const df = await capture(host.env, ["df", "-kP", "--", options.root], 15_000, ctx).catch(() => undefined);
	const capacity = df && !("errorCode" in df) && df.exitCode === 0 ? parseDfOutput(df.stdout) : undefined;

	return {
		method: "du",
		nodes,
		totalBytes: root?.size ?? parsed.totalBytes,
		...(capacity ? { capacity } : {}),
		truncated: parsed.truncated || run.outputTruncated,
		skipped,
		warnings,
	};
}

interface WalkNode {
	path: string;
	name: string;
	kind: NodeKind;
	depth: number;
	size: number;
	partial: boolean;
	children: WalkNode[];
}

/** Bounded apparent-size walk: no symlink following, hidden paths excluded. */
export async function scanWithWalk(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
): Promise<ScanOutcome> {
	const warnings: string[] = [];
	let skipped = 0;
	let seen = 0;
	let truncated = false;
	const sep = host.platform === "windows" ? "\\" : "/";
	const join = (dir: string, name: string) => (dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`);
	const hidden = (path: string) => host.hidden.some((prefix) => isUnder(path, prefix));

	const rootInfo = await host.env.fileInfo(options.root, ctx);
	if (!rootInfo.ok) throw new Error(rootInfo.error.message);

	const walk = async (path: string, name: string, depth: number): Promise<WalkNode> => {
		options.signal.throwIfAborted();
		seen += 1;
		if (seen % 250 === 0) options.onProgress?.("Walking folders", seen);
		const node: WalkNode = { path, name, kind: "dir", depth, size: 0, partial: false, children: [] };
		if (depth >= options.depth || seen > MAX_NODES * 4) {
			if (seen > MAX_NODES * 4) truncated = true;
			// Still account the subtree below the reporting depth, bounded.
			node.size = await subtreeSize(path, depth);
			return node;
		}
		const listing = await host.env.listDir(path, ctx);
		if (!listing.ok) {
			skipped += 1;
			node.partial = true;
			return node;
		}
		// Bounded concurrency over entries.
		const entries = listing.value;
		const queue = [...entries];
		const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
			for (;;) {
				const entry = queue.shift();
				if (!entry) return;
				options.signal.throwIfAborted();
				const childPath = entry.path || join(path, entry.name);
				if (hidden(childPath) || shouldIgnore(entry.name, ignores)) {
					skipped += 1;
					continue;
				}
				if (entry.kind === "directory") {
					node.children.push(await walk(childPath, entry.name, depth + 1));
				} else {
					seen += 1;
					node.children.push({
						path: childPath,
						name: entry.name,
						kind: entry.kind === "symlink" ? "link" : "file",
						depth: depth + 1,
						size: Math.max(0, entry.size),
						partial: false,
						children: [],
					});
				}
			}
		});
		await Promise.all(workers);
		node.children.sort((a, b) => b.size - a.size);
		node.size = node.children.reduce((sum, child) => sum + child.size, 0);
		node.partial = node.children.some((child) => child.partial);
		return node;
	};

	/** Apparent size below the reporting depth, without retaining nodes. */
	const subtreeSize = async (path: string, depth: number): Promise<number> => {
		if (depth > options.depth + 24 || seen > MAX_NODES * 8) {
			truncated = true;
			return 0;
		}
		options.signal.throwIfAborted();
		const listing = await host.env.listDir(path, ctx);
		if (!listing.ok) {
			skipped += 1;
			return 0;
		}
		let total = 0;
		for (const entry of listing.value) {
			const childPath = entry.path || join(path, entry.name);
			if (hidden(childPath) || shouldIgnore(entry.name, ignores)) {
				skipped += 1;
				continue;
			}
			seen += 1;
			total += entry.kind === "directory" ? await subtreeSize(childPath, depth + 1) : Math.max(0, entry.size);
		}
		return total;
	};

	options.onProgress?.("Walking folders", 0);
	const rootName =
		options.root
			.replace(/[\\/]+$/, "")
			.split(/[\\/]/)
			.pop() || options.root;
	const tree =
		rootInfo.value.kind === "directory"
			? await walk(options.root, rootName, 0)
			: {
					path: options.root,
					name: rootName,
					kind: (rootInfo.value.kind === "symlink" ? "link" : "file") as NodeKind,
					depth: 0,
					size: Math.max(0, rootInfo.value.size),
					partial: false,
					children: [],
				};

	// Flatten breadth-first, retaining at most MAX_NODES; the rest folds into (other).
	const nodes: FlatNode[] = [];
	const queue: { node: WalkNode; parent: number }[] = [{ node: tree, parent: -1 }];
	while (queue.length > 0) {
		const { node, parent } = queue.shift()!;
		if (nodes.length >= MAX_NODES) {
			truncated = true;
			break;
		}
		const index = nodes.length;
		nodes.push({
			path: node.path,
			name: node.depth === 0 ? node.path : node.name,
			parent,
			size: node.size,
			kind: node.kind,
			depth: node.depth,
			partial: node.partial,
		});
		for (const child of node.children) queue.push({ node: child, parent: index });
	}
	if (options.oneFileSystem) {
		warnings.push("Staying on one filesystem only applies to du scans; this walk may cross mounts.");
	}
	if (skipped > 0) warnings.push("Some entries were skipped (ignored, hidden or unreadable).");
	if (truncated) warnings.push("The walk hit its entry limit; totals may be partial.");
	return {
		method: "walk",
		nodes: capFlatNodes(withRemainders(capFlatNodes(nodes, MAX_NODES - 1024))),
		totalBytes: tree.size,
		truncated,
		skipped,
		warnings,
	};
}

/** Scans one reached host: `du` on POSIX where possible, the walk otherwise. */
export async function scanHost(host: ScanHost, options: ScanOptions, ctx: Context): Promise<ScanOutcome> {
	const ignores = [...(options.ignoreDefaults ? DEFAULT_IGNORES : []), ...options.extraIgnores];
	if (host.platform === "posix") {
		const outcome = await scanWithDu(host, options, ignores, ctx);
		if (outcome) return outcome;
		const walked = await scanWithWalk(host, options, ignores, ctx);
		return {
			...walked,
			warnings: ["du was unavailable on this machine; sizes are apparent file sizes.", ...walked.warnings],
		};
	}
	return scanWithWalk(host, options, ignores, ctx);
}
