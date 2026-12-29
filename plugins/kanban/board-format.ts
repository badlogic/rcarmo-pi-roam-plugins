// Lossless Markdown board codec and immutable board operations for `rcarmo.kanban`.
//
// Format invariants:
// - Preserves leading UTF-8 BOM (`\uFEFF`), uniform CRLF vs LF line endings, trailing newline presence,
//   verbatim preamble before the first `## ` lane (YAML frontmatter, `# Title`, starter `---` rule,
//   intro notes), untouched lane/card/archive raw lines (including `## ARCHIVE` casing and spacing),
//   single-code-point BMP and non-BMP task markers, and trailing `%% kanban:settings ... %%` blocks.
// - Escapes/unescapes leading `#` and `---` on card lines with an exact backslash bijection.
// - Never silently drops or normalises unsupported/malformed content: marks `editable: false` with a
//   diagnostic `unsupportedReason` on mixed LF/CRLF or bare CR line endings, tab-indented card
//   continuations, unclosed frontmatter (even when followed by an Archive `---` separator), stray `---`
//   rules before the first lane, orphan tasks before lanes, unclosed settings blocks, fenced code blocks,
//   subheadings, non-task bullets or unindented prose inside lanes.

export interface KanbanCard {
	readonly id: string;
	readonly title: string;
	readonly checked: boolean;
	readonly checkChar: string;
	/** Verbatim source lines of an untouched parsed card (omitted once card text or check state changes). */
	readonly rawLines?: readonly string[] | undefined;
}

export interface KanbanLane {
	readonly id: string;
	readonly title: string;
	readonly cards: readonly KanbanCard[];
	/** Verbatim source block of an untouched parsed lane (omitted once lane title or cards change). */
	readonly rawBlock?: string | undefined;
}

export interface KanbanBoardDocument {
	readonly hasBom: boolean;
	readonly eol: "\n" | "\r\n";
	readonly hasTrailingNewline: boolean;
	/** Verbatim lines (joined with `\n`) before the first `## ` lane heading, without trailing blank lines. */
	readonly preamble: string;
	/** Whether an explicit blank line separated `preamble` from the first lane (true for non-empty preambles). */
	readonly hasPreambleSeparator: boolean;
	readonly lanes: readonly KanbanLane[];
	readonly hasArchiveSection: boolean;
	readonly archiveHeading: string;
	/** Verbatim `---` + `## Archive...` lines when untouched by archive/restore mutations. */
	readonly rawArchiveSection?: string | undefined;
	readonly archive: readonly KanbanCard[];
	/** Verbatim `%% kanban:settings ... %%` block (lines joined with `\n`), if present. */
	readonly settingsFooter: string;
	readonly editable: boolean;
	readonly unsupportedReason?: string;
}

let fallbackCounter = 0;

export function makeKanbanId(prefix: "lane" | "card"): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return `${prefix}-${crypto.randomUUID()}`;
	}
	fallbackCounter += 1;
	return `${prefix}-${Date.now()}-${fallbackCounter}`;
}

function isSingleCodePoint(value: string): boolean {
	return [...value].length === 1;
}

function trimTrailingBlankLines(lines: readonly string[]): string[] {
	const copy = [...lines];
	while (copy.length > 0 && copy[copy.length - 1]!.trim() === "") {
		copy.pop();
	}
	return copy;
}

/**
 * Exact bijection for card lines starting with `#` or `---` (or backslashes preceding them):
 * - `"#tag"`      -> `"\\#tag"`
 * - `"\\#tag"`    -> `"\\\\#tag"`
 * - `"---"`       -> `"\\---"`
 * - `"normal"`    -> `"normal"`
 */
export function escapeCardLine(line: string): string {
	return line.replace(/^(\\*)((?:#|---))/, "\\$1$2");
}

export function unescapeCardLine(line: string): string {
	return line.replace(/^\\(\\*)((?:#|---))/, "$1$2");
}

type EolInspection =
	| { readonly ok: true; readonly eol: "\n" | "\r\n"; readonly normalizedLf: string }
	| { readonly ok: false; readonly eol: "\n" | "\r\n"; readonly reason: string };

function inspectLineEndings(withoutBom: string): EolInspection {
	const hasCrlf = withoutBom.includes("\r\n");
	const withoutCrlf = hasCrlf ? withoutBom.replaceAll("\r\n", "") : withoutBom;
	if (withoutCrlf.includes("\r")) {
		return {
			ok: false,
			eol: hasCrlf ? "\r\n" : "\n",
			reason: "Unsupported bare carriage-return (CR) line endings; open source to inspect.",
		};
	}
	if (hasCrlf && withoutCrlf.includes("\n")) {
		return {
			ok: false,
			eol: "\r\n",
			reason:
				"Mixed LF and CRLF line endings cannot be saved without altering untouched lines; open in Files to normalize line endings.",
		};
	}
	return {
		ok: true,
		eol: hasCrlf ? "\r\n" : "\n",
		normalizedLf: hasCrlf ? withoutBom.replaceAll("\r\n", "\n") : withoutBom,
	};
}

function nonEditableDoc(
	hasBom: boolean,
	eol: "\n" | "\r\n",
	hasTrailingNewline: boolean,
	settingsFooter: string,
	unsupportedReason: string,
): KanbanBoardDocument {
	return {
		hasBom,
		eol,
		hasTrailingNewline,
		preamble: "",
		hasPreambleSeparator: false,
		lanes: [],
		hasArchiveSection: false,
		archiveHeading: "Archive",
		archive: [],
		settingsFooter,
		editable: false,
		unsupportedReason,
	};
}

interface ParsedCardSection {
	readonly cards: KanbanCard[];
	readonly error?: string;
}

function parseLaneCardLines(
	lines: readonly string[],
	startLineNumber: number,
	sectionLabel: string,
): ParsedCardSection {
	const cards: KanbanCard[] = [];
	let current: {
		id: string;
		lines: string[];
		rawLines: string[];
		checked: boolean;
		checkChar: string;
	} | null = null;
	let pendingBlankRaw: string[] = [];

	const flushCurrent = () => {
		if (!current) return;
		cards.push({
			id: current.id,
			title: current.lines.join("\n"),
			checked: current.checked,
			checkChar: current.checkChar,
			rawLines: current.rawLines,
		});
		current = null;
		pendingBlankRaw = [];
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const lineNo = startLineNumber + i;

		if (line.trim() === "") {
			if (current) {
				pendingBlankRaw.push(line);
			}
			continue;
		}

		// Task item at column 0: `- [ ] Title`, `- [x] Title`, `- [X] Title`, `- [/] Title`, `- [🟢] Title`, or `- [ ]`
		const taskMatch = /^- \[([^\r\n\]]+)\](?: (.*))?$/.exec(line);
		if (taskMatch && isSingleCodePoint(taskMatch[1]!)) {
			flushCurrent();
			const checkChar = taskMatch[1]!;
			const firstText = unescapeCardLine(taskMatch[2] ?? "");
			current = {
				id: makeKanbanId("card"),
				lines: [firstText],
				rawLines: [line],
				checked: checkChar !== " ",
				checkChar,
			};
			continue;
		}

		// Reject tab-indented continuation lines rather than silently normalising tabs to 2 spaces.
		if (current && line.startsWith("\t")) {
			return {
				cards,
				error: `Line ${lineNo}: unsupported tab-indented card continuation inside ${sectionLabel} (expected 2-space continuation indentation).`,
			};
		}

		// Continuation line indented by at least 2 spaces while inside a card
		if (current && line.startsWith("  ")) {
			for (const blank of pendingBlankRaw) {
				current.lines.push("");
				current.rawLines.push(blank);
			}
			pendingBlankRaw = [];
			current.lines.push(unescapeCardLine(line.slice(2)));
			current.rawLines.push(line);
			continue;
		}

		return {
			cards,
			error: `Line ${lineNo}: unsupported content inside ${sectionLabel} (expected a "- [ ]" task card or 2-space indented card continuation).`,
		};
	}

	flushCurrent();
	return { cards };
}

/**
 * Parse a `.kanban.md` document into lanes, cards, archive and preserved surrounding sections.
 * Never throws on malformed Markdown: returns `editable: false` with `unsupportedReason` so the
 * viewer can still display parsed lanes/source read-only while refusing lossy writes.
 */
export function parseKanbanMarkdown(rawInput: string): KanbanBoardDocument {
	const hasBom = rawInput.startsWith("\uFEFF");
	const withoutBom = hasBom ? rawInput.slice(1) : rawInput;
	const eolCheck = inspectLineEndings(withoutBom);
	if (!eolCheck.ok) {
		return nonEditableDoc(hasBom, eolCheck.eol, true, "", eolCheck.reason);
	}

	const { eol, normalizedLf } = eolCheck;

	if (normalizedLf.length === 0) {
		return {
			hasBom,
			eol,
			hasTrailingNewline: true,
			preamble: "",
			hasPreambleSeparator: false,
			lanes: [],
			hasArchiveSection: false,
			archiveHeading: "Archive",
			archive: [],
			settingsFooter: "",
			editable: true,
		};
	}

	const hasTrailingNewline = normalizedLf.endsWith("\n");
	const rawLines = normalizedLf.split("\n");
	if (hasTrailingNewline) {
		rawLines.pop();
	}

	// 1. Extract optional trailing `%% kanban:settings ... %%` block (column-0 only so card text isn't matched).
	let settingsStart = -1;
	for (let i = 0; i < rawLines.length; i += 1) {
		if (/^%%\s*kanban:settings\b/.test(rawLines[i]!)) {
			settingsStart = i;
			break;
		}
	}

	let settingsFooter = "";
	let contentEnd = rawLines.length;

	if (settingsStart !== -1) {
		let settingsClose = -1;
		if (/%%\s*$/.test(rawLines[settingsStart]!.slice(2).trim())) {
			settingsClose = settingsStart;
		} else {
			for (let i = settingsStart + 1; i < rawLines.length; i += 1) {
				if (/^\s*%%\s*$/.test(rawLines[i]!)) {
					settingsClose = i;
					break;
				}
			}
		}

		if (settingsClose === -1) {
			return nonEditableDoc(
				hasBom,
				eol,
				hasTrailingNewline,
				"",
				`Line ${settingsStart + 1}: unclosed "%% kanban:settings" block.`,
			);
		}

		for (let i = settingsClose + 1; i < rawLines.length; i += 1) {
			if (rawLines[i]!.trim() !== "") {
				return nonEditableDoc(
					hasBom,
					eol,
					hasTrailingNewline,
					"",
					`Line ${i + 1}: unexpected content after "%% kanban:settings" block.`,
				);
			}
		}

		settingsFooter = rawLines.slice(settingsStart, settingsClose + 1).join("\n");
		contentEnd = settingsStart;
	}

	const bodyLines = rawLines.slice(0, contentEnd);

	// 2. Check leading YAML frontmatter vs starter `---` horizontal rule.
	// Never scan past a Markdown heading (`## ...`) or task item (`- [ ] ...`) to consume a later `---` archive separator!
	let scanStart = 0;
	if (bodyLines.length > 0 && bodyLines[0] === "---") {
		let fmClose = -1;
		let sawNonBlankBeforeLane = false;
		for (let i = 1; i < bodyLines.length; i += 1) {
			const line = bodyLines[i]!;
			if (line === "---" || line === "...") {
				if (i > 1 && !sawNonBlankBeforeLane) {
					return nonEditableDoc(
						hasBom,
						eol,
						hasTrailingNewline,
						settingsFooter,
						`Line ${i + 1}: unexpected "---" separator before the first lane heading.`,
					);
				}
				fmClose = i;
				break;
			}
			if (/^#{2,}(?:\s|$)/.test(line) || /^\s*[-*+] \[.\]/.test(line)) {
				if (!sawNonBlankBeforeLane && /^## /.test(line)) {
					// Starter board pattern: `---\n\n## Backlog` (standalone horizontal rule followed by blank lines).
					break;
				}
				return nonEditableDoc(
					hasBom,
					eol,
					hasTrailingNewline,
					settingsFooter,
					"Line 1: unclosed YAML frontmatter block.",
				);
			}
			if (line.trim() !== "") {
				sawNonBlankBeforeLane = true;
			}
		}

		if (fmClose !== -1) {
			scanStart = fmClose + 1;
		} else if (sawNonBlankBeforeLane) {
			return nonEditableDoc(
				hasBom,
				eol,
				hasTrailingNewline,
				settingsFooter,
				"Line 1: unclosed YAML frontmatter block.",
			);
		} else {
			scanStart = 1;
		}
	}

	// 3. Locate the first `## ` lane heading outside fenced code blocks in the preamble.
	let firstLaneIdx = -1;
	let inFence: string | null = null;
	for (let i = scanStart; i < bodyLines.length; i += 1) {
		const line = bodyLines[i]!;
		const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1]!;
			if (!inFence) {
				inFence = marker[0]!.repeat(marker.length);
			} else if (line.startsWith(inFence) && line.slice(inFence.length).trim() === "") {
				inFence = null;
			}
			continue;
		}
		if (inFence) continue;

		if (/^---\s*$/.test(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				hasTrailingNewline,
				settingsFooter,
				`Line ${i + 1}: unexpected "---" separator before the first lane heading.`,
			);
		}

		if (/^##(\s*)$/.test(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				hasTrailingNewline,
				settingsFooter,
				`Line ${i + 1}: lane heading "##" must have a title.`,
			);
		}

		if (/^## \S/.test(line)) {
			firstLaneIdx = i;
			break;
		}

		if (/^\s*[-*+] \[.\]/.test(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				hasTrailingNewline,
				settingsFooter,
				`Line ${i + 1}: task item appears before any "## " lane heading.`,
			);
		}
	}

	if (inFence) {
		return nonEditableDoc(
			hasBom,
			eol,
			hasTrailingNewline,
			settingsFooter,
			"Unclosed fenced code block in board preamble.",
		);
	}

	if (firstLaneIdx === -1) {
		for (let i = scanStart; i < bodyLines.length; i += 1) {
			if (/^#{3,}\s/.test(bodyLines[i]!)) {
				return nonEditableDoc(
					hasBom,
					eol,
					hasTrailingNewline,
					settingsFooter,
					`Line ${i + 1}: expected second-level "## " headings for board lanes.`,
				);
			}
		}

		const rawPreambleLines = trimTrailingBlankLines(bodyLines);
		const preamble = rawPreambleLines.join("\n");
		return {
			hasBom,
			eol,
			hasTrailingNewline,
			preamble,
			hasPreambleSeparator: preamble.length > 0,
			lanes: [],
			hasArchiveSection: false,
			archiveHeading: "Archive",
			archive: [],
			settingsFooter,
			editable: true,
		};
	}

	const preambleSlice = bodyLines.slice(0, firstLaneIdx);
	const trimmedPreamble = trimTrailingBlankLines(preambleSlice);
	const trailingBlankInPreamble = preambleSlice.length - trimmedPreamble.length;
	const preamble = trimmedPreamble.join("\n");
	const hasPreambleSeparator = preamble.length > 0 && trailingBlankInPreamble > 0;

	// 4. Split `firstLaneIdx .. bodyLines.length` at column-0 `---` archive separator (if any).
	let hrIdx = -1;
	for (let i = firstLaneIdx; i < bodyLines.length; i += 1) {
		if (/^---\s*$/.test(bodyLines[i]!)) {
			hrIdx = i;
			break;
		}
	}

	const laneLinesEnd = hrIdx === -1 ? bodyLines.length : hrIdx;

	// 5. Parse active `## ` lanes in `firstLaneIdx .. laneLinesEnd`.
	const lanes: KanbanLane[] = [];
	let unsupportedReason: string | undefined;

	let idx = firstLaneIdx;
	while (idx < laneLinesEnd) {
		const headerLine = bodyLines[idx]!;
		const headerMatch = /^## (\S.*)$/.exec(headerLine);
		if (!headerMatch) {
			unsupportedReason ??= `Line ${idx + 1}: expected a "## " lane heading.`;
			break;
		}
		const laneTitle = headerMatch[1]!.trim();
		let nextLaneIdx = idx + 1;
		while (nextLaneIdx < laneLinesEnd && !/^## (?:\S.*)?$/.test(bodyLines[nextLaneIdx]!)) {
			nextLaneIdx += 1;
		}
		if (nextLaneIdx < laneLinesEnd && /^##\s*$/.test(bodyLines[nextLaneIdx]!)) {
			unsupportedReason ??= `Line ${nextLaneIdx + 1}: lane heading "##" must have a title.`;
		}

		const section = parseLaneCardLines(bodyLines.slice(idx + 1, nextLaneIdx), idx + 2, `lane "${laneTitle}"`);
		if (section.error && !unsupportedReason) {
			unsupportedReason = section.error;
		}
		const rawLaneLines = trimTrailingBlankLines(bodyLines.slice(idx, nextLaneIdx));
		lanes.push({
			id: makeKanbanId("lane"),
			title: laneTitle,
			cards: section.cards,
			rawBlock: rawLaneLines.join("\n"),
		});
		idx = nextLaneIdx;
	}

	// 6. Parse optional `---` -> `## Archive` section.
	let hasArchiveSection = false;
	let archiveHeading = "Archive";
	let rawArchiveSection: string | undefined;
	let archive: KanbanCard[] = [];
	if (hrIdx !== -1 && !unsupportedReason) {
		let cursor = hrIdx + 1;
		while (cursor < bodyLines.length && bodyLines[cursor]!.trim() === "") {
			cursor += 1;
		}
		if (cursor < bodyLines.length) {
			const archiveHeader = /^## (\S.*)$/.exec(bodyLines[cursor]!);
			if (!archiveHeader || archiveHeader[1]!.trim().toLowerCase() !== "archive") {
				unsupportedReason = `Line ${cursor + 1}: expected "## Archive" after "---" separator, found "${bodyLines[cursor]!.slice(0, 48)}".`;
			} else {
				hasArchiveSection = true;
				archiveHeading = archiveHeader[1]!.trim();
				const parsedArchive = parseLaneCardLines(bodyLines.slice(cursor + 1), cursor + 2, 'section "Archive"');
				if (parsedArchive.error) {
					unsupportedReason = parsedArchive.error;
				} else {
					archive = parsedArchive.cards;
					rawArchiveSection = trimTrailingBlankLines(bodyLines.slice(hrIdx)).join("\n");
				}
			}
		} else {
			unsupportedReason = `Line ${hrIdx + 1}: trailing "---" separator without an "## Archive" section.`;
		}
	}

	return {
		hasBom,
		eol,
		hasTrailingNewline,
		preamble,
		hasPreambleSeparator,
		lanes,
		hasArchiveSection,
		archiveHeading,
		...(rawArchiveSection !== undefined ? { rawArchiveSection } : {}),
		archive,
		settingsFooter,
		editable: unsupportedReason === undefined,
		...(unsupportedReason !== undefined ? { unsupportedReason } : {}),
	};
}

function serializeCardLines(card: KanbanCard): readonly string[] {
	if (card.rawLines !== undefined) {
		return card.rawLines;
	}
	const marker = card.checked
		? card.checkChar !== " " && isSingleCodePoint(card.checkChar)
			? card.checkChar
			: "x"
		: " ";
	const rawLines = card.title.split("\n");
	const first = escapeCardLine(rawLines[0] ?? "");
	const out: string[] = [first.length > 0 ? `- [${marker}] ${first}` : `- [${marker}]`];
	for (let i = 1; i < rawLines.length; i += 1) {
		const cont = rawLines[i]!;
		if (cont === "") {
			out.push("");
		} else {
			out.push(`  ${escapeCardLine(cont)}`);
		}
	}
	return out;
}

/**
 * Serialise an editable `KanbanBoardDocument` back to Markdown.
 * Throws if `board.editable` is `false` or if an Archive section has zero active lanes before it.
 */
export function serializeKanbanMarkdown(board: KanbanBoardDocument): string {
	if (!board.editable) {
		throw new Error(board.unsupportedReason ?? "Board contains unsupported Markdown and cannot be saved.");
	}
	const includeArchive = board.hasArchiveSection || board.archive.length > 0;
	if (includeArchive && board.lanes.length === 0) {
		throw new Error("Cannot save a board with an Archive section and no active lanes.");
	}

	const blocks: string[] = [];

	if (board.preamble.length > 0) {
		blocks.push(board.preamble);
	}

	const laneBlocks: string[] = [];
	for (const lane of board.lanes) {
		if (lane.rawBlock !== undefined) {
			laneBlocks.push(lane.rawBlock);
			continue;
		}
		const cleanTitle = lane.title.replace(/[\r\n]+/g, " ").trim();
		if (!cleanTitle) {
			throw new Error("Lane title must not be empty.");
		}
		if (lane.cards.length === 0) {
			laneBlocks.push(`## ${cleanTitle}`);
		} else {
			const cardLines = lane.cards.flatMap((card) => serializeCardLines(card));
			laneBlocks.push(`## ${cleanTitle}\n\n${cardLines.join("\n")}`);
		}
	}

	if (includeArchive) {
		if (board.rawArchiveSection !== undefined) {
			laneBlocks.push(board.rawArchiveSection);
		} else {
			const heading = board.archiveHeading.trim() || "Archive";
			if (board.archive.length === 0) {
				laneBlocks.push(`---\n\n## ${heading}`);
			} else {
				const archiveLines = board.archive.flatMap((card) => serializeCardLines(card));
				laneBlocks.push(`---\n\n## ${heading}\n\n${archiveLines.join("\n")}`);
			}
		}
	}

	let combined = "";
	if (blocks.length > 0 && laneBlocks.length > 0) {
		const sep = board.hasPreambleSeparator ? "\n\n" : "\n";
		combined = `${blocks.join("\n\n")}${sep}${laneBlocks.join("\n\n")}`;
	} else if (blocks.length > 0) {
		combined = blocks.join("\n\n");
	} else if (laneBlocks.length > 0) {
		combined = laneBlocks.join("\n\n");
	}

	if (board.settingsFooter.length > 0) {
		combined = combined.length > 0 ? `${combined}\n\n${board.settingsFooter}` : board.settingsFooter;
	}

	if (combined.length > 0 && board.hasTrailingNewline) {
		combined += "\n";
	}

	const withEol = board.eol === "\r\n" ? combined.replaceAll("\n", "\r\n") : combined;
	return board.hasBom ? `\uFEFF${withEol}` : withEol;
}

// ---------------------------------------------------------------------------
// Pure immutable board editing operations
// ---------------------------------------------------------------------------

export function normalizeLaneTitle(raw: string): string {
	return raw.replace(/[\r\n]+/g, " ").trim();
}

export function normalizeCardTitle(raw: string): string {
	return raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replace(/^\n+/, "").trimEnd();
}

function dirtyLane(lane: KanbanLane, patch: Partial<Pick<KanbanLane, "title" | "cards">>): KanbanLane {
	const { rawBlock: _raw, ...rest } = lane;
	return { ...rest, ...patch };
}

function dirtyCard(card: KanbanCard, patch: Partial<Pick<KanbanCard, "title" | "checked" | "checkChar">>): KanbanCard {
	const { rawLines: _raw, ...rest } = card;
	return { ...rest, ...patch };
}

export function addLane(board: KanbanBoardDocument, rawTitle: string): KanbanBoardDocument {
	const title = normalizeLaneTitle(rawTitle);
	if (!title || !board.editable) return board;
	return {
		...board,
		hasTrailingNewline: true,
		lanes: [...board.lanes, { id: makeKanbanId("lane"), title, cards: [] }],
	};
}

export function renameLane(board: KanbanBoardDocument, laneId: string, rawTitle: string): KanbanBoardDocument {
	const title = normalizeLaneTitle(rawTitle);
	if (!title || !board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId || lane.title === title) return lane;
		changed = true;
		return dirtyLane(lane, { title });
	});
	return changed ? { ...board, lanes } : board;
}

/**
 * Whether `laneId` can be deleted without making an existing `## Archive` section ambiguous on reopen.
 */
export function canDeleteLane(board: KanbanBoardDocument, laneId: string): boolean {
	if (!board.editable) return false;
	if (!board.lanes.some((lane) => lane.id === laneId)) return false;
	if (board.lanes.length <= 1 && (board.hasArchiveSection || board.archive.length > 0)) {
		return false;
	}
	return true;
}

export function deleteLane(board: KanbanBoardDocument, laneId: string): KanbanBoardDocument {
	if (!canDeleteLane(board, laneId)) return board;
	const lanes = board.lanes.filter((lane) => lane.id !== laneId);
	return lanes.length === board.lanes.length ? board : { ...board, lanes };
}

export function moveLane(board: KanbanBoardDocument, laneId: string, toIndex: number): KanbanBoardDocument {
	if (!board.editable) return board;
	const fromIndex = board.lanes.findIndex((lane) => lane.id === laneId);
	if (fromIndex === -1) return board;
	const clamped = Math.max(0, Math.min(toIndex, board.lanes.length - 1));
	if (clamped === fromIndex) return board;
	const next = [...board.lanes];
	const [moved] = next.splice(fromIndex, 1);
	if (!moved) return board;
	next.splice(clamped, 0, moved);
	return { ...board, lanes: next };
}

export function addCard(
	board: KanbanBoardDocument,
	laneId: string,
	rawTitle: string,
): { readonly board: KanbanBoardDocument; readonly cardId?: string } {
	const title = normalizeCardTitle(rawTitle);
	if (!title.trim() || !board.editable) return { board };
	const cardId = makeKanbanId("card");
	let added = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		added = true;
		return dirtyLane(lane, {
			cards: [...lane.cards, { id: cardId, title, checked: false, checkChar: " " }],
		});
	});
	return added ? { board: { ...board, hasTrailingNewline: true, lanes }, cardId } : { board };
}

export function updateCardTitle(
	board: KanbanBoardDocument,
	laneId: string,
	cardId: string,
	rawTitle: string,
): KanbanBoardDocument {
	const title = normalizeCardTitle(rawTitle);
	if (!title.trim() || !board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		let laneChanged = false;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId || card.title === title) return card;
			changed = true;
			laneChanged = true;
			return dirtyCard(card, { title });
		});
		return laneChanged ? dirtyLane(lane, { cards }) : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function toggleCardChecked(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		let laneChanged = false;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId) return card;
			changed = true;
			laneChanged = true;
			const nextChecked = !card.checked;
			return dirtyCard(card, {
				checked: nextChecked,
				checkChar: nextChecked
					? card.checkChar !== " " && isSingleCodePoint(card.checkChar)
						? card.checkChar
						: "x"
					: " ",
			});
		});
		return laneChanged ? dirtyLane(lane, { cards }) : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function deleteCard(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		const cards = lane.cards.filter((card) => card.id !== cardId);
		if (cards.length === lane.cards.length) return lane;
		changed = true;
		return dirtyLane(lane, { cards });
	});
	return changed ? { ...board, lanes } : board;
}

export function archiveCard(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	const lane = board.lanes.find((item) => item.id === laneId);
	const target = lane?.cards.find((card) => card.id === cardId);
	if (!lane || !target) return board;
	const { rawArchiveSection: _raw, ...rest } = board;
	const archivedCard = dirtyCard(target, {
		checked: true,
		checkChar: target.checkChar !== " " && isSingleCodePoint(target.checkChar) ? target.checkChar : "x",
	});
	return {
		...rest,
		hasArchiveSection: true,
		lanes: board.lanes.map((item) =>
			item.id === laneId ? dirtyLane(item, { cards: item.cards.filter((card) => card.id !== cardId) }) : item,
		),
		archive: [...board.archive, archivedCard],
	};
}

export function restoreArchivedCard(
	board: KanbanBoardDocument,
	cardId: string,
	targetLaneId?: string,
): KanbanBoardDocument {
	if (!board.editable) return board;
	const archived = board.archive.find((card) => card.id === cardId);
	if (!archived) return board;
	const nextArchive = board.archive.filter((card) => card.id !== cardId);
	const restoredCard = dirtyCard(archived, { checked: false, checkChar: " " });
	const { rawArchiveSection: _raw, ...rest } = board;

	if (board.lanes.length === 0) {
		return {
			...rest,
			lanes: [{ id: makeKanbanId("lane"), title: "Backlog", cards: [restoredCard] }],
			archive: nextArchive,
		};
	}

	const destLane =
		(targetLaneId ? board.lanes.find((lane) => lane.id === targetLaneId) : undefined) ?? board.lanes[0]!;
	return {
		...rest,
		lanes: board.lanes.map((lane) =>
			lane.id === destLane.id ? dirtyLane(lane, { cards: [...lane.cards, restoredCard] }) : lane,
		),
		archive: nextArchive,
	};
}

/**
 * Move or reorder a card within a lane or across lanes.
 */
export function moveCard(
	board: KanbanBoardDocument,
	move: {
		readonly cardId: string;
		readonly fromLaneId: string;
		readonly toLaneId: string;
		readonly toIndex?: number;
	},
): KanbanBoardDocument {
	if (!board.editable) return board;
	const fromLane = board.lanes.find((lane) => lane.id === move.fromLaneId);
	const toLane = board.lanes.find((lane) => lane.id === move.toLaneId);
	if (!fromLane || !toLane) return board;

	const fromIndex = fromLane.cards.findIndex((card) => card.id === move.cardId);
	if (fromIndex === -1) return board;
	const card = fromLane.cards[fromIndex]!;

	if (move.fromLaneId === move.toLaneId) {
		const rawTarget = move.toIndex ?? fromLane.cards.length - 1;
		const targetIndex = Math.max(0, Math.min(rawTarget, fromLane.cards.length - 1));
		if (targetIndex === fromIndex) return board;
		const reordered = [...fromLane.cards];
		reordered.splice(fromIndex, 1);
		reordered.splice(targetIndex, 0, card);
		return {
			...board,
			lanes: board.lanes.map((lane) => (lane.id === fromLane.id ? dirtyLane(lane, { cards: reordered }) : lane)),
		};
	}

	const destCards = toLane.cards.filter((item) => item.id !== card.id);
	const insertAt = Math.max(0, Math.min(move.toIndex ?? destCards.length, destCards.length));
	destCards.splice(insertAt, 0, card);

	return {
		...board,
		lanes: board.lanes.map((lane) => {
			if (lane.id === move.fromLaneId) {
				return dirtyLane(lane, { cards: lane.cards.filter((item) => item.id !== card.id) });
			}
			if (lane.id === move.toLaneId) {
				return dirtyLane(lane, { cards: destCards });
			}
			return lane;
		}),
	};
}
