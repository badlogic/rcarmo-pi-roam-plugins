// Pure board path & link helpers for `rcarmo.kanban`:
// - `.kanban.md` suffix check (pre- and post-canonicalisation)
// - `[[board]]`, `[[../shared/backlog]]`, `[[board|Label]]` and relative `[Label](./board.kanban.md)` parsing
// - Safe inline card text tokeniser (code spans, wiki links, Markdown links, bold, italic, strikethrough)

export const KANBAN_SUFFIX = ".kanban.md";

const KANBAN_SUFFIX_RE = /\.kanban\.md$/i;
const KANBAN_SHORT_SUFFIX_RE = /\.kanban$/i;
const EXTERNAL_URL_RE = /^(?:https?:|mailto:)/i;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function isKanbanBoardPath(path: string): boolean {
	return KANBAN_SUFFIX_RE.test(path.trim());
}

export interface ParsedWikiLink {
	readonly raw: string;
	readonly target: string;
	readonly label: string | null;
	readonly displayLabel: string;
}

export function defaultBoardLinkLabel(rawTarget: string): string {
	const withoutHash = (rawTarget.split("#")[0] ?? "").split("?")[0]?.trim() ?? "";
	const normalized = withoutHash.replaceAll("\\", "/").replace(/\/+$/, "");
	const base = normalized.split("/").pop() || normalized;
	const stripped = base.replace(KANBAN_SUFFIX_RE, "").replace(KANBAN_SHORT_SUFFIX_RE, "");
	return stripped || base || "board";
}

export function parseWikiLinkInner(rawInner: string): ParsedWikiLink | null {
	if (!rawInner || rawInner.includes("\0") || rawInner.includes("\n") || rawInner.includes("\r")) {
		return null;
	}
	const trimmed = rawInner.trim();
	if (!trimmed) return null;

	const pipeIdx = trimmed.indexOf("|");
	const target = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
	const customLabel = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : "";
	if (!target) return null;

	const cleanTarget = (target.split("#")[0] ?? "").trim();
	if (!cleanTarget) return null;

	return {
		raw: trimmed,
		target,
		label: customLabel || null,
		displayLabel: customLabel || defaultBoardLinkLabel(cleanTarget),
	};
}

export type BoardLinkResolution =
	| {
			readonly ok: true;
			readonly path: string;
	  }
	| {
			readonly ok: false;
			readonly error: string;
	  };

function normalizeBoardTargetExtension(rawPathPart: string): BoardLinkResolution {
	const normalized = rawPathPart.replaceAll("\\", "/").trim();
	if (!normalized || normalized.endsWith("/")) {
		return { ok: false, error: "Board link must name a .kanban.md file." };
	}
	const lastSeg = normalized.split("/").pop() ?? "";
	if (!lastSeg || lastSeg === "." || lastSeg === "..") {
		return { ok: false, error: "Board link must name a .kanban.md file." };
	}
	if (KANBAN_SUFFIX_RE.test(lastSeg)) {
		return { ok: true, path: normalized };
	}
	if (KANBAN_SHORT_SUFFIX_RE.test(lastSeg)) {
		return { ok: true, path: `${normalized}.md` };
	}
	// Hidden file without extension (e.g. `.board`) vs explicit non-kanban extension (`notes.md`, `spec.txt`)
	const dotIdx = lastSeg.lastIndexOf(".");
	if (dotIdx > 0) {
		return {
			ok: false,
			error: `Board link "${rawPathPart}" must reference a .kanban.md board.`,
		};
	}
	return { ok: true, path: `${normalized}${KANBAN_SUFFIX}` };
}

/**
 * Resolve a wiki-link target or relative board path against `currentBoardPath`
 * (either an absolute machine path like `/work/boards/team/sprint.kanban.md` or a
 * workspace-relative path like `boards/team/sprint.kanban.md`).
 */
export function resolveBoardLinkTargetPath(currentBoardPath: string, rawTarget: string): BoardLinkResolution {
	const trimmed = rawTarget.trim();
	if (!trimmed || trimmed.includes("\0")) {
		return { ok: false, error: "Board link target is empty." };
	}
	if (trimmed.startsWith("//") || SCHEME_PREFIX_RE.test(trimmed)) {
		return { ok: false, error: `Unsupported board link target "${trimmed}".` };
	}

	const withoutHash = (trimmed.split("#")[0] ?? "").trim();
	const withoutQuery = (withoutHash.split("?")[0] ?? "").trim();
	if (!withoutQuery) {
		return { ok: false, error: "Board link must name a .kanban.md file." };
	}

	let decoded = withoutQuery;
	try {
		decoded = decodeURIComponent(withoutQuery);
	} catch {
		decoded = withoutQuery;
	}
	if (decoded.includes("\0")) {
		return { ok: false, error: "Board link target is invalid." };
	}

	const withExt = normalizeBoardTargetExtension(decoded);
	if (!withExt.ok) return withExt;

	const cleanCurrent = currentBoardPath.trim().replaceAll("\\", "/");
	// Windows drive-letter root (`C:/...`) or POSIX absolute root (`/...`)
	const driveMatch = /^([a-zA-Z]:)\/(.*)$/.exec(cleanCurrent);
	const isPosixAbs = cleanCurrent.startsWith("/");

	if (withExt.path.startsWith("/")) {
		const parts: string[] = [];
		for (const seg of withExt.path.split("/")) {
			if (!seg || seg === ".") continue;
			if (seg === "..") {
				if (parts.length === 0) {
					return { ok: false, error: `Board link "${rawTarget}" escapes the root folder.` };
				}
				parts.pop();
			} else {
				parts.push(seg);
			}
		}
		if (parts.length === 0) {
			return { ok: false, error: "Board link must name a .kanban.md file." };
		}
		const joined = driveMatch ? `${driveMatch[1]}/${parts.join("/")}` : `/${parts.join("/")}`;
		return { ok: true, path: joined };
	}

	const rawBase = driveMatch ? driveMatch[2]! : cleanCurrent;
	const baseParts = rawBase.split("/").filter(Boolean);
	if (baseParts.length > 0) {
		baseParts.pop();
	}

	for (const seg of withExt.path.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			if (baseParts.length === 0) {
				return { ok: false, error: `Board link "${rawTarget}" escapes the board root folder.` };
			}
			baseParts.pop();
		} else {
			baseParts.push(seg);
		}
	}

	if (baseParts.length === 0) {
		return { ok: false, error: "Board link must name a .kanban.md file." };
	}

	const joined = driveMatch
		? `${driveMatch[1]}/${baseParts.join("/")}`
		: isPosixAbs
			? `/${baseParts.join("/")}`
			: baseParts.join("/");
	return { ok: true, path: joined };
}

export type CardInlineToken =
	| { readonly offset: number; readonly kind: "text"; readonly text: string }
	| { readonly offset: number; readonly kind: "code"; readonly text: string }
	| { readonly offset: number; readonly kind: "strong"; readonly children: readonly CardInlineToken[] }
	| { readonly offset: number; readonly kind: "em"; readonly children: readonly CardInlineToken[] }
	| { readonly offset: number; readonly kind: "del"; readonly children: readonly CardInlineToken[] }
	| { readonly offset: number; readonly kind: "boardLink"; readonly target: string; readonly label: string }
	| { readonly offset: number; readonly kind: "externalLink"; readonly href: string; readonly label: string };

const INLINE_TOKEN_RE = /`([^`]+)`|\[\[([^\]]+)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*]+)\*/g;

/**
 * Tokenise a single line of card text into safe inline AST nodes without raw HTML parsing.
 * Code spans suppress nested wiki/Markdown parsing so literal `` `[[board]]` `` renders as code.
 */
export function tokenizeCardInline(text: string, depth = 0, baseOffset = 0): CardInlineToken[] {
	if (!text) return [];
	if (depth > 2) return [{ offset: baseOffset, kind: "text", text }];

	const tokens: CardInlineToken[] = [];
	let lastIndex = 0;
	const re = new RegExp(INLINE_TOKEN_RE.source, "g");

	for (let match = re.exec(text); match !== null; match = re.exec(text)) {
		if (match.index > lastIndex) {
			tokens.push({
				offset: baseOffset + lastIndex,
				kind: "text",
				text: text.slice(lastIndex, match.index),
			});
		}
		const tokOffset = baseOffset + match.index;
		const [full, codeText, wikiInner, mdLabel, mdHref, strongInner, delInner, emInner] = match;
		if (codeText !== undefined) {
			tokens.push({ offset: tokOffset, kind: "code", text: codeText });
		} else if (wikiInner !== undefined) {
			const parsed = parseWikiLinkInner(wikiInner);
			if (parsed) {
				tokens.push({
					offset: tokOffset,
					kind: "boardLink",
					target: parsed.target,
					label: parsed.displayLabel,
				});
			} else {
				tokens.push({ offset: tokOffset, kind: "text", text: full });
			}
		} else if (mdLabel !== undefined && mdHref !== undefined) {
			const cleanHref = mdHref.trim();
			if (EXTERNAL_URL_RE.test(cleanHref)) {
				tokens.push({ offset: tokOffset, kind: "externalLink", href: cleanHref, label: mdLabel });
			} else if (!SCHEME_PREFIX_RE.test(cleanHref) && !cleanHref.startsWith("//") && !cleanHref.startsWith("#")) {
				tokens.push({ offset: tokOffset, kind: "boardLink", target: cleanHref, label: mdLabel });
			} else {
				tokens.push({ offset: tokOffset, kind: "text", text: full });
			}
		} else if (strongInner !== undefined) {
			tokens.push({
				offset: tokOffset,
				kind: "strong",
				children: tokenizeCardInline(strongInner, depth + 1, tokOffset + 2),
			});
		} else if (delInner !== undefined) {
			tokens.push({
				offset: tokOffset,
				kind: "del",
				children: tokenizeCardInline(delInner, depth + 1, tokOffset + 2),
			});
		} else if (emInner !== undefined) {
			tokens.push({
				offset: tokOffset,
				kind: "em",
				children: tokenizeCardInline(emInner, depth + 1, tokOffset + 1),
			});
		} else {
			tokens.push({ offset: tokOffset, kind: "text", text: full });
		}
		lastIndex = match.index + full.length;
	}

	if (lastIndex < text.length) {
		tokens.push({ offset: baseOffset + lastIndex, kind: "text", text: text.slice(lastIndex) });
	}
	return tokens;
}
