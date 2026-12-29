// Pure vault-wide link rewriting for rename/move (#351). Given the vault's
// Markdown files and a path mapping, compute the new content of every file
// whose wikilinks, embeds or Markdown links point at a moved file — and of
// the moved file itself, whose relative links must be recomputed from its
// new folder. Nothing is written here; the server previews this plan, checks
// hashes, and only then applies it. Fenced code and inline code spans are
// never rewritten.

import { folderOf, relativePathFrom } from "./note-model.ts";

export interface LinkRewriteFile {
	readonly path: string;
	readonly content: string;
}

export interface LinkRewriteChange {
	readonly path: string;
	readonly content: string;
	readonly replacements: number;
	/** Human-readable `line N: old → new` samples for the confirmation preview. */
	readonly samples: readonly string[];
}

export interface LinkRewritePlan {
	readonly changes: readonly LinkRewriteChange[];
	readonly totalReplacements: number;
}

const MD_EXT = /\.(?:md|markdown|mdx|mdown|mkd)$/i;

function stripExt(path: string): string {
	return path.replace(MD_EXT, "");
}

function vaultRelative(path: string, vaultRoot: string): string {
	const root = vaultRoot.replace(/\/+$/, "");
	return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** Resolve a Markdown link target against the linking file's folder. */
export function resolveMarkdownTarget(fromPath: string, rawTarget: string, vaultRoot: string): string | null {
	let target = rawTarget.trim();
	if (!target || target.startsWith("#")) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null; // scheme: https:, mailto:, data:
	try {
		target = decodeURIComponent(target);
	} catch {
		// Keep raw.
	}
	const hash = target.indexOf("#");
	if (hash >= 0) target = target.slice(0, hash);
	if (!target) return null;
	if (target.startsWith("/")) return `${vaultRoot.replace(/\/+$/, "")}${target}`;
	const folder = folderOf(fromPath);
	const parts = (folder ? folder.split("/") : []).filter(Boolean);
	for (const segment of target.split("/")) {
		if (segment === "." || segment === "") continue;
		if (segment === "..") parts.pop();
		else parts.push(segment);
	}
	return `/${parts.join("/")}`;
}

export interface RenameLinkOptions {
	readonly vaultRoot: string;
	/** Map an absolute vault path to its new location, or null if unmoved. */
	readonly mapPath: (path: string) => string | null;
	/**
	 * Resolve a wikilink note part (`Note`, `Folder/Note`, an alias) written in
	 * `fromPath` to an absolute vault path, or null when unresolved/ambiguous.
	 * Ambiguous bare titles must return null: Flint never guesses which note
	 * a link meant before rewriting it.
	 */
	readonly resolveNote: (note: string, fromPath: string) => string | null;
	/** True when the note part is an alias of the resolved path (aliases survive renames). */
	readonly isAlias?: (note: string, resolvedPath: string) => boolean;
}

function rewriteLine(
	line: string,
	fromPath: string,
	effectiveFromPath: string,
	options: RenameLinkOptions,
): { text: string; replacements: number; samples: string[] } {
	let replacements = 0;
	const samples: string[] = [];
	// Protect inline code spans with placeholders of equal length.
	const codeSpans: string[] = [];
	const scrubbed = line.replace(/`[^`\n]*`|%%[^%\n]*(?:%[^%\n]*)*%%/g, (m) => {
		codeSpans.push(m);
		return `\u0000${codeSpans.length - 1}\u0000`.padEnd(m.length, " ");
	});

	let text = scrubbed.replace(
		/(!)?\[\[([^\][\n|]+)(?:\|([^\][\n]*))?\]\]/g,
		(whole, bang: string | undefined, rawTarget: string, alias: string | undefined) => {
			const target = rawTarget.trim();
			const hash = target.indexOf("#");
			const note = hash >= 0 ? target.slice(0, hash) : target;
			const fragment = hash >= 0 ? target.slice(hash) : "";
			if (!note) return whole;
			const resolved = options.resolveNote(note, fromPath);
			if (!resolved) return whole;
			if (options.isAlias?.(note, resolved)) return whole;
			const mapped = options.mapPath(resolved);
			if (!mapped) return whole;
			const hadExt = MD_EXT.test(note);
			const pathQualified = note.includes("/");
			const newRel = vaultRelative(mapped, options.vaultRoot);
			let newNote = pathQualified ? newRel : (newRel.split("/").at(-1) ?? newRel);
			if (!hadExt) newNote = stripExt(newNote);
			const next = `${bang ?? ""}[[${newNote}${fragment}${alias !== undefined ? `|${alias}` : ""}]]`;
			if (next !== whole) {
				replacements++;
				if (samples.length < 3) samples.push(`${whole} → ${next}`);
			}
			return next;
		},
	);

	text = text.replace(
		/(!)?\[([^\]\n]*)\]\((<[^>\n]+>|[^\s)]+)(\s+"[^"]*")?\)/g,
		(whole, bang: string | undefined, label: string, rawDest: string, title: string | undefined) => {
			const angled = rawDest.startsWith("<");
			const dest = angled ? rawDest.slice(1, -1) : rawDest;
			const resolved = resolveMarkdownTarget(fromPath, dest, options.vaultRoot);
			if (!resolved) return whole;
			const mapped = options.mapPath(resolved);
			const sourceMoved = effectiveFromPath !== fromPath;
			if (!mapped && !sourceMoved) return whole;
			const targetPath = mapped ?? resolved;
			const hashAt = dest.indexOf("#");
			const fragment = hashAt >= 0 ? dest.slice(hashAt) : "";
			let rel = relativePathFrom(folderOf(effectiveFromPath), targetPath);
			if (!rel.startsWith(".")) rel = `./${rel}`;
			// Preserve the original encoding style: percent-encode when the
			// original was encoded, angle-bracket when it was bracketed.
			const encoded = /%[0-9A-Fa-f]{2}/.test(dest) && !angled ? encodeURI(rel) : rel;
			const nextDest = angled ? `<${encoded}${fragment}>` : `${encoded}${fragment}`;
			const next = `${bang ?? ""}[${label}](${nextDest}${title ?? ""})`;
			if (next !== whole) {
				replacements++;
				if (samples.length < 3) samples.push(`${whole} → ${next}`);
			}
			return next;
		},
	);

	// biome-ignore lint/suspicious/noControlCharactersInRegex: placeholder sentinel, never in real notes
	text = text.replace(/\u0000(\d+)\u0000 */g, (_m, index: string) => codeSpans[Number(index)] ?? _m);
	return { text, replacements, samples };
}

/**
 * Compute the link-rewrite plan for a rename/move. `files` should be every
 * Markdown file in the vault (the server bounds and reports truncation);
 * only files that actually change are returned.
 */
export function planLinkRewrite(files: readonly LinkRewriteFile[], options: RenameLinkOptions): LinkRewritePlan {
	const changes: LinkRewriteChange[] = [];
	let totalReplacements = 0;
	for (const file of files) {
		const effectiveFromPath = options.mapPath(file.path) ?? file.path;
		const eol = file.content.includes("\r\n") ? "\r\n" : "\n";
		const lines = file.content.split(/\r\n|\r|\n/);
		let fence: string | null = null;
		let replacements = 0;
		const samples: string[] = [];
		const out = lines.map((line, index) => {
			const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
			if (fenceMatch) {
				const marker = fenceMatch[1]![0]!;
				fence = fence === null ? marker : fence === marker ? null : fence;
				return line;
			}
			if (fence) return line;
			const result = rewriteLine(line, file.path, effectiveFromPath, options);
			replacements += result.replacements;
			for (const sample of result.samples) {
				if (samples.length < 3) samples.push(`line ${index + 1}: ${sample}`);
			}
			return result.text;
		});
		if (replacements > 0) {
			changes.push({ path: file.path, content: out.join(eol), replacements, samples });
			totalReplacements += replacements;
		}
	}
	return { changes, totalReplacements };
}
