// Lossless Markdown board codec and immutable board operations for `rcarmo.kanban`.
//
// Format invariants:
// - Preserves leading UTF-8 BOM (`\uFEFF`), CRLF vs LF line endings, trailing newline presence,
//   verbatim preamble before the first `## ` lane (YAML frontmatter, `# Title`, starter `---` rule,
//   intro notes), `## Archive` section after `---`, and trailing `%% kanban:settings ... %%` blocks.
// - Escapes/unescapes leading `#` and `---` on card lines with an exact backslash bijection
//   compatible with Obsidian Kanban and starter `.kanban.md` files.
// - Never silently drops unsupported or malformed content: marks `editable: false` with a line-numbered
//   `unsupportedReason` when unclosed frontmatter, orphan tasks before lanes, unclosed settings blocks,
//   fenced code blocks, subheadings, non-task bullets or unindented prose inside lanes would be lost on save.

export interface KanbanCard {
	readonly id: string;
	readonly title: string;
	readonly checked: boolean;
	readonly checkChar: string;
}

export interface KanbanLane {
	readonly id: string;
	readonly title: string;
	readonly cards: readonly KanbanCard[];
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

function detectEol(raw: string): "\n" | "\r\n" {
	const crlfIdx = raw.indexOf("\r\n");
	if (crlfIdx === -1) return "\n";
	const firstLf = raw.indexOf("\n");
	return firstLf === crlfIdx + 1 ? "\r\n" : "\n";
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
	let current: { id: string; lines: string[]; checked: boolean; checkChar: string } | null = null;
	let pendingBlanks = 0;

	const flushCurrent = () => {
		if (!current) return;
		cards.push({
			id: current.id,
			title: current.lines.join("\n"),
			checked: current.checked,
			checkChar: current.checkChar,
		});
		current = null;
		pendingBlanks = 0;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const lineNo = startLineNumber + i;

		if (line.trim() === "") {
			if (current) {
				pendingBlanks += 1;
			}
			continue;
		}

		// Task item at column 0: `- [ ] Title`, `- [x] Title`, `- [X] Title`, `- [/] Title`, or `- [ ]`
		const taskMatch = /^- \[([^\r\n\]]+)\](?: (.*))?$/.exec(line);
		if (taskMatch && [...taskMatch[1]!].length === 1) {
			flushCurrent();
			const checkChar = taskMatch[1]!;
			const firstText = unescapeCardLine(taskMatch[2] ?? "");
			current = {
				id: makeKanbanId("card"),
				lines: [firstText],
				checked: checkChar !== " ",
				checkChar,
			};
			continue;
		}

		// Continuation line indented by at least 2 spaces or a tab while inside a card
		if (current && (line.startsWith("  ") || line.startsWith("\t"))) {
			while (pendingBlanks > 0) {
				current.lines.push("");
				pendingBlanks -= 1;
			}
			const stripped = line.startsWith("  ") ? line.slice(2) : line.slice(1);
			current.lines.push(unescapeCardLine(stripped));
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
	const eol = detectEol(withoutBom);

	// Reject stray bare `\r` line endings that would silently change on round-trip.
	const normalizedLf = withoutBom.replaceAll("\r\n", "\n");
	if (normalizedLf.includes("\r")) {
		return {
			hasBom,
			eol,
			hasTrailingNewline: true,
			preamble: "",
			hasPreambleSeparator: false,
			lanes: [],
			archive: [],
			settingsFooter: "",
			editable: false,
			unsupportedReason: "Unsupported bare carriage-return (CR) line endings; open source to inspect.",
		};
	}

	if (normalizedLf.length === 0) {
		return {
			hasBom,
			eol,
			hasTrailingNewline: true,
			preamble: "",
			hasPreambleSeparator: false,
			lanes: [],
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
		// Closing `%%` may be on the same line (`%% kanban:settings ... %%`) or a subsequent line.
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
			return {
				hasBom,
				eol,
				hasTrailingNewline,
				preamble: "",
				hasPreambleSeparator: false,
				lanes: [],
				archive: [],
				settingsFooter: "",
				editable: false,
				unsupportedReason: `Line ${settingsStart + 1}: unclosed "%% kanban:settings" block.`,
			};
		}

		for (let i = settingsClose + 1; i < rawLines.length; i += 1) {
			if (rawLines[i]!.trim() !== "") {
				return {
					hasBom,
					eol,
					hasTrailingNewline,
					preamble: "",
					hasPreambleSeparator: false,
					lanes: [],
					archive: [],
					settingsFooter: "",
					editable: false,
					unsupportedReason: `Line ${i + 1}: unexpected content after "%% kanban:settings" block.`,
				};
			}
		}

		settingsFooter = rawLines.slice(settingsStart, settingsClose + 1).join("\n");
		contentEnd = settingsStart;
	}

	const bodyLines = rawLines.slice(0, contentEnd);

	// 2. Check leading YAML frontmatter vs starter `---` horizontal rule.
	let scanStart = 0;
	if (bodyLines.length > 0 && bodyLines[0] === "---") {
		let fmClose = -1;
		let sawNonBlankBeforeLane = false;
		for (let i = 1; i < bodyLines.length; i += 1) {
			const line = bodyLines[i]!;
			if (line === "---" || line === "...") {
				fmClose = i;
				break;
			}
			if (/^## /.test(line) && !sawNonBlankBeforeLane) {
				// Starter board pattern: `---\n\n## Backlog` (a standalone horizontal rule followed by blank lines).
				break;
			}
			if (line.trim() !== "") {
				sawNonBlankBeforeLane = true;
			}
		}

		if (fmClose !== -1) {
			scanStart = fmClose + 1;
		} else if (sawNonBlankBeforeLane) {
			return {
				hasBom,
				eol,
				hasTrailingNewline,
				preamble: "",
				hasPreambleSeparator: false,
				lanes: [],
				archive: [],
				settingsFooter,
				editable: false,
				unsupportedReason: "Line 1: unclosed YAML frontmatter block.",
			};
		} else {
			// Standalone `---` line followed only by blank lines (or first `## ` lane).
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

		if (/^##(\s*)$/.test(line)) {
			return {
				hasBom,
				eol,
				hasTrailingNewline,
				preamble: "",
				hasPreambleSeparator: false,
				lanes: [],
				archive: [],
				settingsFooter,
				editable: false,
				unsupportedReason: `Line ${i + 1}: lane heading "##" must have a title.`,
			};
		}

		if (/^## \S/.test(line)) {
			firstLaneIdx = i;
			break;
		}

		// Orphan task item before any `## ` lane heading would be invisible in the board!
		if (/^\s*[-*+] \[.\]/.test(line)) {
			return {
				hasBom,
				eol,
				hasTrailingNewline,
				preamble: "",
				hasPreambleSeparator: false,
				lanes: [],
				archive: [],
				settingsFooter,
				editable: false,
				unsupportedReason: `Line ${i + 1}: task item appears before any "## " lane heading.`,
			};
		}
	}

	if (inFence) {
		return {
			hasBom,
			eol,
			hasTrailingNewline,
			preamble: "",
			hasPreambleSeparator: false,
			lanes: [],
			archive: [],
			settingsFooter,
			editable: false,
			unsupportedReason: "Unclosed fenced code block in board preamble.",
		};
	}

	// If no `## ` lane exists yet, make sure there are no `###`+ headings masquerading as lanes.
	if (firstLaneIdx === -1) {
		for (let i = scanStart; i < bodyLines.length; i += 1) {
			if (/^#{3,}\s/.test(bodyLines[i]!)) {
				return {
					hasBom,
					eol,
					hasTrailingNewline,
					preamble: "",
					hasPreambleSeparator: false,
					lanes: [],
					archive: [],
					settingsFooter,
					editable: false,
					unsupportedReason: `Line ${i + 1}: expected second-level "## " headings for board lanes.`,
				};
			}
		}

		const rawPreambleLines = [...bodyLines];
		while (rawPreambleLines.length > 0 && rawPreambleLines[rawPreambleLines.length - 1]!.trim() === "") {
			rawPreambleLines.pop();
		}
		const preamble = rawPreambleLines.join("\n");
		return {
			hasBom,
			eol,
			hasTrailingNewline,
			preamble,
			hasPreambleSeparator: preamble.length > 0,
			lanes: [],
			archive: [],
			settingsFooter,
			editable: true,
		};
	}

	const preambleRawSlice = bodyLines.slice(0, firstLaneIdx);
	let trailingBlankInPreamble = 0;
	while (preambleRawSlice.length > 0 && preambleRawSlice[preambleRawSlice.length - 1]!.trim() === "") {
		preambleRawSlice.pop();
		trailingBlankInPreamble += 1;
	}
	const preamble = preambleRawSlice.join("\n");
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
		lanes.push({
			id: makeKanbanId("lane"),
			title: laneTitle,
			cards: section.cards,
		});
		idx = nextLaneIdx;
	}

	// 6. Parse optional `---` -> `## Archive` section.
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
				const parsedArchive = parseLaneCardLines(bodyLines.slice(cursor + 1), cursor + 2, 'section "Archive"');
				if (parsedArchive.error) {
					unsupportedReason = parsedArchive.error;
				} else {
					archive = parsedArchive.cards;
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
		archive,
		settingsFooter,
		editable: unsupportedReason === undefined,
		...(unsupportedReason !== undefined ? { unsupportedReason } : {}),
	};
}

function serializeCardLines(card: KanbanCard): string[] {
	const marker = card.checked ? (card.checkChar !== " " && card.checkChar.length === 1 ? card.checkChar : "x") : " ";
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
 * Throws if `board.editable` is `false` so malformed/unsupported files can never suffer a lossy write.
 */
export function serializeKanbanMarkdown(board: KanbanBoardDocument): string {
	if (!board.editable) {
		throw new Error(board.unsupportedReason ?? "Board contains unsupported Markdown and cannot be saved.");
	}

	const blocks: string[] = [];

	if (board.preamble.length > 0) {
		blocks.push(board.preamble);
	}

	const laneBlocks: string[] = [];
	for (const lane of board.lanes) {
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

	if (board.archive.length > 0) {
		const archiveCards = board.archive.map((card) => ({
			...card,
			checked: true,
			checkChar: card.checkChar !== " " && card.checkChar.length === 1 ? card.checkChar : "x",
		}));
		const archiveLines = archiveCards.flatMap((card) => serializeCardLines(card));
		laneBlocks.push(`---\n\n## Archive\n\n${archiveLines.join("\n")}`);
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
		return { ...lane, title };
	});
	return changed ? { ...board, lanes } : board;
}

export function deleteLane(board: KanbanBoardDocument, laneId: string): KanbanBoardDocument {
	if (!board.editable) return board;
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
		return {
			...lane,
			cards: [...lane.cards, { id: cardId, title, checked: false, checkChar: " " }],
		};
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
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId || card.title === title) return card;
			changed = true;
			return { ...card, title };
		});
		return changed ? { ...lane, cards } : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function toggleCardChecked(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId) return card;
			changed = true;
			const nextChecked = !card.checked;
			return {
				...card,
				checked: nextChecked,
				checkChar: nextChecked ? (card.checkChar !== " " ? card.checkChar : "x") : " ",
			};
		});
		return changed ? { ...lane, cards } : lane;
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
		return { ...lane, cards };
	});
	return changed ? { ...board, lanes } : board;
}

export function archiveCard(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	const lane = board.lanes.find((item) => item.id === laneId);
	const target = lane?.cards.find((card) => card.id === cardId);
	if (!lane || !target) return board;
	return {
		...board,
		lanes: board.lanes.map((item) =>
			item.id === laneId ? { ...item, cards: item.cards.filter((card) => card.id !== cardId) } : item,
		),
		archive: [
			...board.archive,
			{
				...target,
				checked: true,
				checkChar: target.checkChar !== " " ? target.checkChar : "x",
			},
		],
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
	const restoredCard: KanbanCard = { ...archived, checked: false, checkChar: " " };

	if (board.lanes.length === 0) {
		return {
			...board,
			lanes: [{ id: makeKanbanId("lane"), title: "Backlog", cards: [restoredCard] }],
			archive: nextArchive,
		};
	}

	const destLane =
		(targetLaneId ? board.lanes.find((lane) => lane.id === targetLaneId) : undefined) ?? board.lanes[0]!;
	return {
		...board,
		lanes: board.lanes.map((lane) =>
			lane.id === destLane.id ? { ...lane, cards: [...lane.cards, restoredCard] } : lane,
		),
		archive: nextArchive,
	};
}

/**
 * Move or reorder a card within a lane or across lanes.
 * Note on `toIndex`:
 * - Cross-lane move: insertion index into `toLane.cards` (`0 .. toLane.cards.length`).
 * - Same-lane move: target index in the final `cards` array (`0 .. fromLane.cards.length - 1`).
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
			lanes: board.lanes.map((lane) => (lane.id === fromLane.id ? { ...lane, cards: reordered } : lane)),
		};
	}

	const destCards = toLane.cards.filter((item) => item.id !== card.id);
	const insertAt = Math.max(0, Math.min(move.toIndex ?? destCards.length, destCards.length));
	destCards.splice(insertAt, 0, card);

	return {
		...board,
		lanes: board.lanes.map((lane) => {
			if (lane.id === fromLane.id) {
				return { ...lane, cards: lane.cards.filter((item) => item.id !== card.id) };
			}
			if (lane.id === toLane.id) {
				return { ...lane, cards: destCards };
			}
			return lane;
		}),
	};
}
