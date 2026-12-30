// Pure vault-wide link rewriting for rename/move (#351). Given the vault's
// Markdown files and a path mapping, compute the new content of every file
// whose wikilinks, embeds or Markdown links point at a moved file — and of
// the moved file itself, whose relative links must be recomputed from its
// new folder. Nothing is written here; the server previews this plan, checks
// hashes, and only then applies it. Code blocks and inline code spans are
// never rewritten.

import { parser } from "@lezer/markdown";
import { parseMarkdownLinkTarget } from "./markdown-links.ts";
import { folderOf, relativePathFrom } from "./note-model.ts";

export interface LinkRewriteFile {
	readonly path: string;
	readonly content: string;
}

export interface LinkRewriteChange {
	readonly original: string;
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

/** Use the same path rules as the viewer, including machine-absolute paths. */
export function resolveMarkdownTarget(fromPath: string, rawTarget: string): string | null {
	const target = parseMarkdownLinkTarget(fromPath, rawTarget);
	return target?.kind === "workspace" ? target.path : null;
}

export interface RenameLinkOptions {
	readonly vaultRoot: string;
	/** Bare and vault-relative attachment names; null means ambiguous. */
	readonly attachments?: ReadonlyMap<string, string | null>;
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
	duplicateTitles: ReadonlySet<string>,
): { text: string; replacements: number; samples: string[] } {
	let replacements = 0;
	const samples: string[] = [];
	// Protect inline code spans without consuming any following spaces.
	const codeSpans: string[] = [];
	const scrubbed = line.replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)|%%.*?%%/g, (m) => {
		codeSpans.push(m);
		return `\u0000${codeSpans.length - 1}\u0000`;
	});

	let text = scrubbed.replace(
		/(!)?\[\[([^\][\n|]+)(?:\|([^\][\n]*))?\]\]/g,
		(whole, bang: string | undefined, rawTarget: string, alias: string | undefined) => {
			const target = rawTarget.trim();
			const hash = target.indexOf("#");
			const note = hash >= 0 ? target.slice(0, hash) : target;
			const fragment = hash >= 0 ? target.slice(hash) : "";
			if (!note) return whole;
			const key = note.trim().replace(/^\//, "").toLowerCase();
			const resolved = options.attachments?.has(key)
				? options.attachments.get(key)
				: options.resolveNote(note, fromPath);
			if (!resolved) return whole;
			if (options.isAlias?.(note, resolved)) return whole;
			const mapped = options.mapPath(resolved);
			if (!mapped) return whole;
			const hadExt = MD_EXT.test(note);
			const pathQualified = note.includes("/");
			const newRel = vaultRelative(mapped, options.vaultRoot);
			const basename = newRel.split("/").at(-1) ?? newRel;
			const attachment = options.attachments?.get(basename.toLowerCase());
			const ambiguous =
				duplicateTitles.has(stripExt(basename).toLowerCase()) ||
				(attachment !== undefined && attachment !== resolved);
			let newNote = pathQualified || ambiguous ? newRel : basename;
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
			const resolved = resolveMarkdownTarget(fromPath, dest);
			if (!resolved) return whole;
			const targetPath = options.mapPath(resolved) ?? resolved;
			if (resolveMarkdownTarget(effectiveFromPath, dest) === targetPath) return whole;
			const suffixAt = dest.search(/[?#]/);
			const suffix = suffixAt >= 0 ? dest.slice(suffixAt) : "";
			let rel = dest.startsWith("/") ? targetPath : relativePathFrom(folderOf(effectiveFromPath), targetPath);
			if (!rel.startsWith(".") && !rel.startsWith("/")) rel = `./${rel}`;
			// A rename can introduce spaces, parentheses or URL delimiters even
			// when the original path was unencoded.
			const encoded = rel.replace(angled ? /[<>%?#]/g : /[\s()<>%?#]/g, (char) =>
				char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char),
			);
			const nextDest = angled ? `<${encoded}${suffix}>` : `${encoded}${suffix}`;
			const next = `${bang ?? ""}[${label}](${nextDest}${title ?? ""})`;
			if (next !== whole) {
				replacements++;
				if (samples.length < 3) samples.push(`${whole} → ${next}`);
			}
			return next;
		},
	);

	// biome-ignore lint/suspicious/noControlCharactersInRegex: placeholder sentinel, never in real notes
	text = text.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => codeSpans[Number(index)] ?? _m);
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
	const titles = new Set<string>();
	const duplicates = new Set<string>();
	for (const { path } of files) {
		const key = stripExt((options.mapPath(path) ?? path).split("/").at(-1)!).toLowerCase();
		if (titles.has(key)) duplicates.add(key);
		titles.add(key);
	}
	for (const file of files) {
		if (!file.content.includes("[[") && !file.content.includes("](")) continue;
		const effectiveFromPath = options.mapPath(file.path) ?? file.path;
		const lines = file.content.split(/(\r\n|\r|\n)/);
		// Let the Markdown parser identify code even in nested quotes and lists.
		// Replace lone CRs only: offsets must still address the original text.
		const blocks: { from: number; to: number }[] = [];
		parser.parse(file.content.replace(/\r(?!\n)/g, "\n")).iterate({
			enter({ name, from, to }) {
				if (name === "FencedCode" || name === "CodeBlock") {
					blocks.push({ from, to });
					return false;
				}
			},
		});
		let block = 0;
		let offset = 0;
		let replacements = 0;
		const samples: string[] = [];
		const out = lines.map((line, index) => {
			const from = offset;
			offset += line.length;
			if (index % 2 === 1) return line;
			while (block < blocks.length && blocks[block]!.to <= from) block++;
			if (block < blocks.length && blocks[block]!.from < offset) return line;
			const result = rewriteLine(line, file.path, effectiveFromPath, options, duplicates);
			replacements += result.replacements;
			for (const sample of result.samples) {
				if (samples.length < 3) samples.push(`line ${index / 2 + 1}: ${sample}`);
			}
			return result.text;
		});
		if (replacements > 0) {
			changes.push({ path: file.path, original: file.content, content: out.join(""), replacements, samples });
			totalReplacements += replacements;
		}
	}
	return { changes, totalReplacements };
}
