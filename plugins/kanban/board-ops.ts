// Pure revision-bound board IDs, structured outline reads, bounded semantic `change` batch execution,
// and truthful before/after AST modification diffing for `rcarmo.kanban`.

import {
	addCard,
	addLane,
	archiveCard,
	canDeleteLane,
	deleteArchivedCard,
	deleteCard,
	deleteLane,
	type KanbanBoardDocument,
	type KanbanCard,
	type KanbanLane,
	moveCard,
	moveLane,
	normalizeCardTitle,
	normalizeLaneTitle,
	parseKanbanMarkdown,
	renameLane,
	restoreArchivedCard,
	serializeKanbanMarkdown,
	setCardChecked,
	updateCardTitle,
} from "./board-format.ts";
import { type CardInlineToken, tokenizeCardInline } from "./board-links.ts";

export const MAX_KANBAN_BATCH_OPS = 64;
export const MAX_CARD_TITLE_CHARS = 16_384;
export const MAX_LANE_TITLE_CHARS = 240;
export const MAX_DIFF_ITEMS = 32;
export const MAX_EXCERPT_CHARS = 240;

/** 32-bit FNV-1a hex digest for compact, deterministic revision-bound IDs. */
export function fnv1aHex(input: string): string {
	let hash = 0x811c_9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x0100_0193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

function revisionPrefix(revision: string): string {
	return revision;
}

export function makeLaneRevisionId(revision: string, laneIndex: number, title: string): string {
	return `lane-${revisionPrefix(revision)}-${laneIndex}-${fnv1aHex(title)}`;
}

export function makeCardRevisionId(
	revision: string,
	laneIndex: number,
	cardIndex: number,
	title: string,
	checkChar: string,
): string {
	return `card-${revisionPrefix(revision)}-${laneIndex}-${cardIndex}-${fnv1aHex(`${checkChar}\0${title}`)}`;
}

export function makeArchiveCardRevisionId(
	revision: string,
	archiveIndex: number,
	title: string,
	checkChar: string,
): string {
	return `arch-${revisionPrefix(revision)}-${archiveIndex}-${fnv1aHex(`${checkChar}\0${title}`)}`;
}

/** Assigns deterministic, revision-bound IDs to every lane, card and archived card in `doc`. */
export function assignRevisionIds(doc: KanbanBoardDocument, revision: string): KanbanBoardDocument {
	return {
		...doc,
		lanes: doc.lanes.map((lane, laneIdx) => ({
			...lane,
			id: makeLaneRevisionId(revision, laneIdx, lane.title),
			cards: lane.cards.map((card, cardIdx) => ({
				...card,
				id: makeCardRevisionId(revision, laneIdx, cardIdx, card.title, card.checkChar),
			})),
		})),
		archive: doc.archive.map((card, archIdx) => ({
			...card,
			id: makeArchiveCardRevisionId(revision, archIdx, card.title, card.checkChar),
		})),
	};
}

export interface BoardLinkRef {
	readonly target: string;
	readonly label: string;
}

function collectTokensLinks(tokens: readonly CardInlineToken[], out: BoardLinkRef[], seen: Set<string>): void {
	for (const tok of tokens) {
		if (tok.kind === "boardLink") {
			const key = `${tok.target}\0${tok.label}`;
			if (!seen.has(key) && out.length < 32) {
				seen.add(key);
				out.push({ target: tok.target, label: tok.label });
			}
		} else if (tok.kind === "strong" || tok.kind === "em" || tok.kind === "del") {
			collectTokensLinks(tok.children, out, seen);
		}
	}
}

export function extractCardBoardLinks(title: string): BoardLinkRef[] {
	const out: BoardLinkRef[] = [];
	const seen = new Set<string>();
	for (const line of title.split("\n")) {
		collectTokensLinks(tokenizeCardInline(line), out, seen);
		if (out.length >= 32) break;
	}
	return out;
}

export interface KanbanOutlineCard {
	readonly id: string;
	readonly index: number;
	readonly title: string;
	readonly checked: boolean;
	readonly checkChar: string;
	readonly links: readonly BoardLinkRef[];
}

export interface KanbanOutlineLane {
	readonly id: string;
	readonly index: number;
	readonly title: string;
	readonly cards: readonly KanbanOutlineCard[];
}

export interface KanbanBoardOutline {
	readonly revision: string;
	readonly editable: boolean;
	readonly unsupportedReason?: string | undefined;
	readonly hasPreamble: boolean;
	readonly hasArchiveSection: boolean;
	readonly hasSettingsFooter: boolean;
	readonly lanes: readonly KanbanOutlineLane[];
	readonly archive: readonly KanbanOutlineCard[];
}

export function readKanbanOutline(doc: KanbanBoardDocument, revision: string): KanbanBoardOutline {
	const assigned = assignRevisionIds(doc, revision);
	return {
		revision,
		editable: assigned.editable,
		...(assigned.unsupportedReason !== undefined ? { unsupportedReason: assigned.unsupportedReason } : {}),
		hasPreamble: assigned.preamble.length > 0,
		hasArchiveSection: assigned.hasArchiveSection || assigned.archive.length > 0,
		hasSettingsFooter: assigned.settingsFooter.length > 0,
		lanes: assigned.lanes.map((lane, laneIdx) => ({
			id: lane.id,
			index: laneIdx,
			title: lane.title,
			cards: lane.cards.map((card, cardIdx) => ({
				id: card.id,
				index: cardIdx,
				title: card.title,
				checked: card.checked,
				checkChar: card.checkChar,
				links: extractCardBoardLinks(card.title),
			})),
		})),
		archive: assigned.archive.map((card, archIdx) => ({
			id: card.id,
			index: archIdx,
			title: card.title,
			checked: card.checked,
			checkChar: card.checkChar,
			links: extractCardBoardLinks(card.title),
		})),
	};
}

// ---------------------------------------------------------------------------
// Semantic selectors & bounded batch `change` execution
// ---------------------------------------------------------------------------

export type LaneSelector = { readonly id: string } | { readonly title: string } | { readonly index: number };

export type ActiveCardSelector =
	| { readonly id: string }
	| { readonly lane: LaneSelector; readonly index: number; readonly expectedTitle?: string | undefined };

export type ArchiveCardSelector =
	| { readonly id: string }
	| { readonly archiveIndex: number; readonly expectedTitle?: string | undefined };

export type KanbanOperation =
	| {
			readonly op: "add_lane";
			readonly title: string;
			readonly atIndex?: number | undefined;
			readonly clientId?: string | undefined;
	  }
	| { readonly op: "rename_lane"; readonly lane: LaneSelector; readonly title: string }
	| { readonly op: "move_lane"; readonly lane: LaneSelector; readonly toIndex: number }
	| { readonly op: "delete_lane"; readonly lane: LaneSelector; readonly allowNonEmpty?: boolean | undefined }
	| {
			readonly op: "add_card";
			readonly lane: LaneSelector;
			readonly title: string;
			readonly atIndex?: number | undefined;
			readonly checked?: boolean | undefined;
			readonly checkChar?: string | undefined;
			readonly clientId?: string | undefined;
	  }
	| { readonly op: "edit_card"; readonly card: ActiveCardSelector; readonly title: string }
	| {
			readonly op: "set_checked";
			readonly card: ActiveCardSelector;
			readonly checked: boolean;
			readonly checkChar?: string | undefined;
	  }
	| {
			readonly op: "move_card";
			readonly card: ActiveCardSelector;
			readonly toLane: LaneSelector;
			readonly toIndex?: number | undefined;
	  }
	| { readonly op: "archive_card"; readonly card: ActiveCardSelector }
	| {
			readonly op: "restore_card";
			readonly card: ArchiveCardSelector;
			readonly toLane?: LaneSelector | undefined;
			readonly atIndex?: number | undefined;
	  }
	| { readonly op: "delete_card"; readonly card: ActiveCardSelector }
	| { readonly op: "delete_archived_card"; readonly card: ArchiveCardSelector };

export interface SemanticBoardAnchor {
	readonly kind: "lane" | "card" | "archive";
	readonly targetId?: string | undefined;
	readonly laneIndex?: number | undefined;
	readonly laneTitle?: string | undefined;
	readonly cardIndex?: number | undefined;
	readonly rx: number;
	readonly ry: number;
}

function verifyIdMatchesRevision(id: string, revPrefix: string, label: string): void {
	if (/^new:[A-Za-z0-9_-]{1,64}$/.test(id)) return;
	const m = /^(?:lane|card|arch)-([0-9a-f]{64})-/.exec(id);
	if (!m) {
		throw new Error(`Invalid ${label} id "${id}". Read the board first and pass an id from that revision.`);
	}
	if (m[1] !== revPrefix) {
		throw new Error(
			`Stale ${label} id "${id}" belongs to revision ${m[1]}, not expected revision ${revPrefix}. Read the board again.`,
		);
	}
}

function validateClientId(
	clientId: string | undefined,
	seenClientIds: Set<string>,
	opLabel: string,
): string | undefined {
	if (clientId === undefined) return undefined;
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
		throw new Error(`${opLabel}: clientId must match ^[A-Za-z0-9_-]{1,64}$.`);
	}
	const fullId = `new:${clientId}`;
	if (seenClientIds.has(fullId)) {
		throw new Error(`${opLabel}: duplicate clientId "${clientId}" in batch.`);
	}
	seenClientIds.add(fullId);
	return fullId;
}

function resolveLaneStrict(
	doc: KanbanBoardDocument,
	sel: LaneSelector,
	revPrefix: string,
	lanesOrderMutated: boolean,
	opLabel: string,
): { readonly lane: KanbanLane; readonly laneIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "lane");
		const idx = doc.lanes.findIndex((lane) => lane.id === sel.id);
		if (idx === -1) {
			throw new Error(`${opLabel}: lane id "${sel.id}" was not found.`);
		}
		return { lane: doc.lanes[idx]!, laneIndex: idx };
	}
	if ("index" in sel) {
		if (lanesOrderMutated) {
			throw new Error(
				`${opLabel}: lane positions shifted earlier in this batch; reference lanes by id or title instead of intermediate index ${sel.index}.`,
			);
		}
		if (!Number.isInteger(sel.index) || sel.index < 0 || sel.index >= doc.lanes.length) {
			throw new Error(
				`${opLabel}: lane index ${sel.index} is out of range (0..${Math.max(0, doc.lanes.length - 1)}).`,
			);
		}
		return { lane: doc.lanes[sel.index]!, laneIndex: sel.index };
	}
	const want = sel.title;
	if (!want) {
		throw new Error(`${opLabel}: lane title selector must not be empty.`);
	}
	const matches: number[] = [];
	for (let i = 0; i < doc.lanes.length; i += 1) {
		if (doc.lanes[i]!.title === want) matches.push(i);
	}
	if (matches.length === 0) {
		throw new Error(`${opLabel}: lane "${want}" was not found.`);
	}
	if (matches.length > 1) {
		throw new Error(
			`${opLabel}: lane title "${want}" is ambiguous (${matches.length} lanes match); use lane id or index.`,
		);
	}
	const idx = matches[0]!;
	return { lane: doc.lanes[idx]!, laneIndex: idx };
}

function resolveActiveCardStrict(
	doc: KanbanBoardDocument,
	sel: ActiveCardSelector,
	revPrefix: string,
	lanesOrderMutated: boolean,
	cardOrderMutatedLanes: ReadonlySet<string>,
	opLabel: string,
): { readonly lane: KanbanLane; readonly laneIndex: number; readonly card: KanbanCard; readonly cardIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "card");
		for (let lIdx = 0; lIdx < doc.lanes.length; lIdx += 1) {
			const lane = doc.lanes[lIdx]!;
			const cIdx = lane.cards.findIndex((c) => c.id === sel.id);
			if (cIdx !== -1) {
				return { lane, laneIndex: lIdx, card: lane.cards[cIdx]!, cardIndex: cIdx };
			}
		}
		throw new Error(`${opLabel}: card id "${sel.id}" was not found in active lanes.`);
	}

	const { lane, laneIndex } = resolveLaneStrict(doc, sel.lane, revPrefix, lanesOrderMutated, opLabel);
	if (cardOrderMutatedLanes.has(lane.id)) {
		throw new Error(
			`${opLabel}: card positions in lane "${lane.title}" shifted earlier in this batch; target cards by id from read.`,
		);
	}
	if (!Number.isInteger(sel.index) || sel.index < 0 || sel.index >= lane.cards.length) {
		throw new Error(
			`${opLabel}: card index ${sel.index} is out of range in lane "${lane.title}" (0..${Math.max(0, lane.cards.length - 1)}).`,
		);
	}
	const card = lane.cards[sel.index]!;
	if (sel.expectedTitle !== undefined) {
		const expectedNorm = normalizeCardTitle(sel.expectedTitle);
		const firstLine = card.title.split("\n")[0] ?? "";
		if (card.title !== expectedNorm && firstLine !== expectedNorm) {
			throw new Error(`${opLabel}: card at index ${sel.index} in lane "${lane.title}" did not match expectedTitle.`);
		}
	}
	return { lane, laneIndex, card, cardIndex: sel.index };
}

function resolveArchiveCardStrict(
	doc: KanbanBoardDocument,
	sel: ArchiveCardSelector,
	revPrefix: string,
	archiveOrderMutated: boolean,
	opLabel: string,
): { readonly card: KanbanCard; readonly archiveIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "archive card");
		const idx = doc.archive.findIndex((c) => c.id === sel.id);
		if (idx === -1) {
			throw new Error(`${opLabel}: archive card id "${sel.id}" was not found.`);
		}
		return { card: doc.archive[idx]!, archiveIndex: idx };
	}
	if (archiveOrderMutated) {
		throw new Error(
			`${opLabel}: archive positions shifted earlier in this batch; target archived cards by id from read.`,
		);
	}
	if (!Number.isInteger(sel.archiveIndex) || sel.archiveIndex < 0 || sel.archiveIndex >= doc.archive.length) {
		throw new Error(
			`${opLabel}: archiveIndex ${sel.archiveIndex} is out of range (0..${Math.max(0, doc.archive.length - 1)}).`,
		);
	}
	const card = doc.archive[sel.archiveIndex]!;
	if (sel.expectedTitle !== undefined) {
		const expectedNorm = normalizeCardTitle(sel.expectedTitle);
		const firstLine = card.title.split("\n")[0] ?? "";
		if (card.title !== expectedNorm && firstLine !== expectedNorm) {
			throw new Error(`${opLabel}: archive card at index ${sel.archiveIndex} did not match expectedTitle.`);
		}
	}
	return { card, archiveIndex: sel.archiveIndex };
}

function assertValidCheckChar(checkChar: string | undefined, opLabel: string): void {
	if (checkChar === undefined) return;
	if ([...checkChar].length !== 1 || checkChar === "]" || /[\s\p{Cc}\p{Cs}]/u.test(checkChar)) {
		throw new Error(`${opLabel}: checkChar must be a single non-whitespace character.`);
	}
}

function validateLaneTitleBounds(rawTitle: string, opLabel: string): string {
	if (rawTitle.length > MAX_LANE_TITLE_CHARS) {
		throw new Error(`${opLabel}: lane title exceeds ${MAX_LANE_TITLE_CHARS} characters.`);
	}
	if (rawTitle.includes("\0")) throw new Error(`${opLabel}: invalid lane title.`);
	const clean = normalizeLaneTitle(rawTitle);
	if (!clean) {
		throw new Error(`${opLabel}: lane title must not be empty.`);
	}
	return clean;
}

function validateCardTitleBounds(rawTitle: string, opLabel: string): string {
	if (rawTitle.length > MAX_CARD_TITLE_CHARS) {
		throw new Error(`${opLabel}: card title exceeds ${MAX_CARD_TITLE_CHARS} characters.`);
	}
	if (rawTitle.includes("\0")) {
		throw new Error(`${opLabel}: card title must not contain NUL bytes.`);
	}
	const clean = normalizeCardTitle(rawTitle);
	if (!clean.trim()) {
		throw new Error(`${opLabel}: card title must not be empty.`);
	}
	return clean;
}

export interface AppliedKanbanBatch {
	readonly doc: KanbanBoardDocument;
	readonly markdown: string;
	readonly appliedCount: number;
	readonly touchedAnchors: readonly SemanticBoardAnchor[];
}

/**
 * Applies `1..64` semantic operations atomically to `initialDoc` at `revision`.
 * Fails closed on any invalid selector, ambiguous duplicate lane title, out-of-range index,
 * stale ID prefix, or unsupported/uneditable output.
 */
export function applyKanbanOperations(
	initialDoc: KanbanBoardDocument,
	revision: string,
	operations: readonly KanbanOperation[],
): AppliedKanbanBatch {
	if (!initialDoc.editable) {
		throw new Error(initialDoc.unsupportedReason ?? "Board contains unsupported Markdown and cannot be edited.");
	}
	if (operations.length === 0 || operations.length > MAX_KANBAN_BATCH_OPS) {
		throw new Error(`Expected between 1 and ${MAX_KANBAN_BATCH_OPS} operations (received ${operations.length}).`);
	}

	const revPrefix = revisionPrefix(revision);
	let doc = assignRevisionIds(initialDoc, revision);
	const touchedAnchors: SemanticBoardAnchor[] = [];
	const seenClientIds = new Set<string>();
	const base = doc;
	function checkTitle(sel: LaneSelector) {
		if (!("title" in sel)) return;
		const title = sel.title;
		const original = base.lanes.filter((l) => l.title === title);
		if (
			original.length &&
			(original.length !== 1 || !doc.lanes.some((l) => l.title === title && l.id === original[0]?.id))
		)
			throw new Error(`Lane title "${title}" is ambiguous or has changed; use an id.`);
	}
	let lanesOrderMutated = false;
	const cardOrderMutatedLanes = new Set<string>();
	let archiveOrderMutated = false;

	for (let stepIdx = 0; stepIdx < operations.length; stepIdx += 1) {
		const op = operations[stepIdx]!;
		const opLabel = `Operation #${stepIdx + 1} (${op.op})`;

		if ("lane" in op) checkTitle(op.lane);
		if ("toLane" in op && op.toLane) checkTitle(op.toLane);
		if ("card" in op && "lane" in op.card) checkTitle(op.card.lane);
		switch (op.op) {
			case "add_lane": {
				const cleanTitle = validateLaneTitleBounds(op.title, opLabel);
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) || op.atIndex < 0 || op.atIndex > doc.lanes.length)
				) {
					throw new Error(`${opLabel}: atIndex ${op.atIndex} is out of range (0..${doc.lanes.length}).`);
				}
				const laneId =
					validateClientId(op.clientId, seenClientIds, opLabel) ??
					`lane-${revPrefix}-new-${stepIdx}-${fnv1aHex(cleanTitle)}`;
				const targetIdx = op.atIndex ?? doc.lanes.length;
				doc = addLane(doc, cleanTitle, { atIndex: targetIdx, id: laneId });
				lanesOrderMutated = true;
				touchedAnchors.push({
					kind: "lane",
					targetId: laneId,
					laneIndex: targetIdx,
					laneTitle: cleanTitle,
					rx: 0.5,
					ry: 0.08,
				});
				break;
			}
			case "rename_lane": {
				const cleanTitle = validateLaneTitleBounds(op.title, opLabel);
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				doc = renameLane(doc, lane.id, cleanTitle);
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex,
					laneTitle: cleanTitle,
					rx: 0.45,
					ry: 0.08,
				});
				break;
			}
			case "move_lane": {
				const { lane } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (!Number.isInteger(op.toIndex) || op.toIndex < 0 || op.toIndex >= doc.lanes.length) {
					throw new Error(
						`${opLabel}: toIndex ${op.toIndex} is out of range (0..${Math.max(0, doc.lanes.length - 1)}).`,
					);
				}
				doc = moveLane(doc, lane.id, op.toIndex);
				lanesOrderMutated = true;
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex: op.toIndex,
					laneTitle: lane.title,
					rx: 0.5,
					ry: 0.08,
				});
				break;
			}
			case "delete_lane": {
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (lane.cards.length > 0 && op.allowNonEmpty !== true) {
					throw new Error(
						`${opLabel}: lane "${lane.title}" still has ${lane.cards.length} card(s); set allowNonEmpty: true to delete it.`,
					);
				}
				if (!canDeleteLane(doc, lane.id)) {
					throw new Error(
						`${opLabel}: cannot delete the last active lane "${lane.title}" while an Archive section exists.`,
					);
				}
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex,
					laneTitle: lane.title,
					rx: 0.5,
					ry: 0.08,
				});
				doc = deleteLane(doc, lane.id);
				lanesOrderMutated = true;
				break;
			}
			case "add_card": {
				const cleanTitle = validateCardTitleBounds(op.title, opLabel);
				assertValidCheckChar(op.checkChar, opLabel);
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) || op.atIndex < 0 || op.atIndex > lane.cards.length)
				) {
					throw new Error(`${opLabel}: atIndex ${op.atIndex} is out of range (0..${lane.cards.length}).`);
				}
				const targetCardIdx = op.atIndex ?? lane.cards.length;
				const cardId =
					validateClientId(op.clientId, seenClientIds, opLabel) ??
					`card-${revPrefix}-new-${stepIdx}-${fnv1aHex(cleanTitle)}`;
				const added = addCard(doc, lane.id, cleanTitle, {
					atIndex: targetCardIdx,
					checked: op.checked,
					checkChar: op.checkChar,
					id: cardId,
				});
				doc = added.board;
				cardOrderMutatedLanes.add(lane.id);
				touchedAnchors.push({
					kind: "card",
					targetId: cardId,
					laneIndex,
					laneTitle: lane.title,
					cardIndex: targetCardIdx,
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "edit_card": {
				const cleanTitle = validateCardTitleBounds(op.title, opLabel);
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				doc = updateCardTitle(doc, lane.id, card.id, cleanTitle);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.55,
					ry: 0.5,
				});
				break;
			}
			case "set_checked": {
				assertValidCheckChar(op.checkChar, opLabel);
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				doc = setCardChecked(doc, lane.id, card.id, op.checked, op.checkChar);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.14,
					ry: 0.4,
				});
				break;
			}
			case "move_card": {
				const { lane: fromLane, card } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				const { lane: toLane, laneIndex: toLaneIdx } = resolveLaneStrict(
					doc,
					op.toLane,
					revPrefix,
					lanesOrderMutated,
					opLabel,
				);
				const maxIndex = fromLane.id === toLane.id ? Math.max(0, toLane.cards.length - 1) : toLane.cards.length;
				if (
					op.toIndex !== undefined &&
					(!Number.isInteger(op.toIndex) || op.toIndex < 0 || op.toIndex > maxIndex)
				) {
					throw new Error(`${opLabel}: toIndex ${op.toIndex} is out of range (0..${maxIndex}).`);
				}
				doc = moveCard(doc, {
					cardId: card.id,
					fromLaneId: fromLane.id,
					toLaneId: toLane.id,
					...(op.toIndex !== undefined ? { toIndex: op.toIndex } : {}),
				});
				cardOrderMutatedLanes.add(fromLane.id);
				cardOrderMutatedLanes.add(toLane.id);
				const updatedDest = doc.lanes[toLaneIdx];
				const landedIdx = updatedDest?.cards.findIndex((c) => c.id === card.id) ?? 0;
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex: toLaneIdx,
					laneTitle: toLane.title,
					cardIndex: Math.max(0, landedIdx),
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "archive_card": {
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.85,
					ry: 0.4,
				});
				doc = archiveCard(doc, lane.id, card.id);
				cardOrderMutatedLanes.add(lane.id);
				archiveOrderMutated = true;
				break;
			}
			case "restore_card": {
				const { card } = resolveArchiveCardStrict(doc, op.card, revPrefix, archiveOrderMutated, opLabel);
				if (!op.toLane && lanesOrderMutated) throw new Error(`${opLabel}: lane positions shifted; specify toLane.`);
				const dest = op.toLane
					? resolveLaneStrict(doc, op.toLane, revPrefix, lanesOrderMutated, opLabel)
					: undefined;
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) ||
						op.atIndex < 0 ||
						op.atIndex > ((dest?.lane ?? doc.lanes[0])?.cards.length ?? 0))
				) {
					throw new Error(
						`${opLabel}: atIndex ${op.atIndex} is out of range (0..${(dest?.lane ?? doc.lanes[0])?.cards.length ?? 0}).`,
					);
				}
				doc = restoreArchivedCard(doc, card.id, dest?.lane.id, op.atIndex);
				const landedLaneIdx = dest ? dest.laneIndex : 0;
				const landedLane = doc.lanes[landedLaneIdx];
				if (landedLane) cardOrderMutatedLanes.add(landedLane.id);
				else lanesOrderMutated = true;
				archiveOrderMutated = true;
				const landedCardIdx = landedLane
					? Math.max(
							0,
							landedLane.cards.findIndex((c) => c.id === card.id),
						)
					: 0;
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex: landedLaneIdx,
					laneTitle: landedLane?.title ?? "Backlog",
					cardIndex: landedCardIdx,
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "delete_card": {
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.85,
					ry: 0.4,
				});
				doc = deleteCard(doc, lane.id, card.id);
				cardOrderMutatedLanes.add(lane.id);
				break;
			}
			case "delete_archived_card": {
				const { card } = resolveArchiveCardStrict(doc, op.card, revPrefix, archiveOrderMutated, opLabel);
				touchedAnchors.push({ kind: "archive", targetId: card.id, rx: 0.5, ry: 0.5 });
				doc = deleteArchivedCard(doc, card.id);
				archiveOrderMutated = true;
				break;
			}
			default:
				throw new Error(`${opLabel}: unknown operation.`);
		}
	}

	const markdown = serializeKanbanMarkdown(doc);
	const verified = parseKanbanMarkdown(markdown);
	if (!verified.editable) {
		throw new Error(verified.unsupportedReason ?? "Resulting board Markdown is not lossless-editable.");
	}

	return {
		doc,
		markdown,
		appliedCount: operations.length,
		touchedAnchors: touchedAnchors.slice(0, 12),
	};
}

// ---------------------------------------------------------------------------
// Truthful structural AST diffing (`diffKanbanBoards`)
// ---------------------------------------------------------------------------

export type BoardChangeKind =
	| "lane_added"
	| "lane_renamed"
	| "lane_reordered"
	| "lane_deleted"
	| "card_added"
	| "card_edited"
	| "card_completed"
	| "card_reopened"
	| "card_moved"
	| "card_archived"
	| "card_restored"
	| "card_deleted";

export interface BoardChangeItem {
	readonly kind: BoardChangeKind;
	readonly laneTitle?: string | undefined;
	readonly fromLaneTitle?: string | undefined;
	readonly cardIndex?: number | undefined;
	readonly titleExcerpt?: string | undefined;
	readonly beforeExcerpt?: string | undefined;
	readonly afterExcerpt?: string | undefined;
}

export interface BoardDiffSummary {
	readonly totalChanges: number;
	readonly summary: string;
	readonly items: readonly BoardChangeItem[];
}

function truncateExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS): string {
	const clean = text.trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, maxChars - 1)}…`;
}

export function cardFirstLineExcerpt(title: string, maxChars = 80): string {
	const first = (title.split("\n")[0] ?? "").trim();
	return truncateExcerpt(first || title, maxChars);
}

interface IndexedCardEntry {
	readonly section: "lane" | "archive";
	readonly laneTitle: string;
	readonly laneIndex: number;
	readonly cardIndex: number;
	readonly title: string;
	readonly checked: boolean;
}

function collectIndexedCards(doc: KanbanBoardDocument): IndexedCardEntry[] {
	const out: IndexedCardEntry[] = [];
	for (let l = 0; l < doc.lanes.length; l += 1) {
		const lane = doc.lanes[l]!;
		for (let c = 0; c < lane.cards.length; c += 1) {
			const card = lane.cards[c]!;
			out.push({
				section: "lane",
				laneTitle: lane.title,
				laneIndex: l,
				cardIndex: c,
				title: card.title,
				checked: card.checked,
			});
		}
	}
	for (let a = 0; a < doc.archive.length; a += 1) {
		const card = doc.archive[a]!;
		out.push({
			section: "archive",
			laneTitle: "Archive",
			laneIndex: -1,
			cardIndex: a,
			title: card.title,
			checked: card.checked,
		});
	}
	return out;
}

/**
 * Computes a truthful, bounded structural diff between `before` and `after` parsed boards.
 * Works identically for human saves, agent `change` batches, and anonymous external disk edits.
 */
export function diffKanbanBoards(before: KanbanBoardDocument, after: KanbanBoardDocument): BoardDiffSummary {
	const items: BoardChangeItem[] = [];
	// Without persistent IDs, duplicate lane names and very large diffs are ambiguous or expensive.
	// Never fabricate card moves or spend quadratic work on these; keep the revision event.
	for (const doc of [before, after]) {
		if (
			!doc.editable ||
			doc.lanes.length > 500 ||
			doc.lanes.reduce((sum, l) => sum + l.cards.length, doc.archive.length) > 2000 ||
			new Set(doc.lanes.map((l) => l.title)).size !== doc.lanes.length ||
			doc.lanes.some((l) => l.title.length > MAX_LANE_TITLE_CHARS)
		)
			return { summary: "Board changed; review source", items: [], totalChanges: 0 };
	}

	// 1. Lane-level diff
	const beforeTitles = before.lanes.map((l) => l.title);
	const afterTitles = after.lanes.map((l) => l.title);
	const renamedOldToNew = new Map<string, string>();

	if (
		beforeTitles.length === afterTitles.length &&
		beforeTitles.length > 0 &&
		beforeTitles.some((t, idx) => t !== afterTitles[idx])
	) {
		const sortedBefore = [...beforeTitles].sort();
		const sortedAfter = [...afterTitles].sort();
		const sameMultiset = sortedBefore.every((t, idx) => t === sortedAfter[idx]);
		if (sameMultiset) {
			items.push({ kind: "lane_reordered", laneTitle: afterTitles[0] });
		} else {
			for (let i = 0; i < beforeTitles.length; i += 1) {
				if (
					beforeTitles[i] !== afterTitles[i] &&
					!afterTitles.includes(beforeTitles[i]!) &&
					!beforeTitles.includes(afterTitles[i]!)
				) {
					renamedOldToNew.set(beforeTitles[i]!, afterTitles[i]!);
					items.push({
						kind: "lane_renamed",
						fromLaneTitle: beforeTitles[i],
						laneTitle: afterTitles[i],
						beforeExcerpt: truncateExcerpt(beforeTitles[i]!, 120),
						afterExcerpt: truncateExcerpt(afterTitles[i]!, 120),
					});
				}
			}
		}
	}

	const mappedBeforeSet = new Set(beforeTitles.map((t) => renamedOldToNew.get(t) ?? t));
	const afterTitleSet = new Set(afterTitles);
	for (const title of afterTitles) {
		if (!mappedBeforeSet.has(title)) {
			items.push({ kind: "lane_added", laneTitle: title, titleExcerpt: truncateExcerpt(title, 120) });
		}
	}
	for (const title of beforeTitles) {
		const mapped = renamedOldToNew.get(title) ?? title;
		if (!afterTitleSet.has(mapped)) {
			items.push({ kind: "lane_deleted", laneTitle: title, titleExcerpt: truncateExcerpt(title, 120) });
		}
	}

	// 2. Card-level diff
	const beforeCards = collectIndexedCards(before).map((entry) => ({
		...entry,
		effectiveLane: entry.section === "lane" ? (renamedOldToNew.get(entry.laneTitle) ?? entry.laneTitle) : "Archive",
	}));
	const afterCards = collectIndexedCards(after);

	const usedBefore = new Uint8Array(beforeCards.length);
	const usedAfter = new Uint8Array(afterCards.length);

	// Pass A: exact unchanged cards in the same effective lane & checked state
	const beforeExactBuckets = new Map<string, number[]>();
	for (let i = 0; i < beforeCards.length; i += 1) {
		const b = beforeCards[i]!;
		const key = `${b.section}\0${b.effectiveLane}\0${b.checked ? 1 : 0}\0${b.title}`;
		const list = beforeExactBuckets.get(key);
		if (list) list.push(i);
		else beforeExactBuckets.set(key, [i]);
	}
	for (let j = 0; j < afterCards.length; j += 1) {
		const a = afterCards[j]!;
		const key = `${a.section}\0${a.laneTitle}\0${a.checked ? 1 : 0}\0${a.title}`;
		const list = beforeExactBuckets.get(key);
		if (list && list.length > 0) {
			const bIdx = list.shift()!;
			usedBefore[bIdx] = 1;
			usedAfter[j] = 1;
		}
	}

	// Pass B: same lane + same title with checkbox toggled (`card_completed` / `card_reopened`)
	for (let j = 0; j < afterCards.length; j += 1) {
		if (usedAfter[j]) continue;
		const a = afterCards[j]!;
		if (a.section !== "lane") continue;
		for (let i = 0; i < beforeCards.length; i += 1) {
			if (usedBefore[i]) continue;
			const b = beforeCards[i]!;
			if (
				b.section === "lane" &&
				b.effectiveLane === a.laneTitle &&
				b.title === a.title &&
				b.checked !== a.checked
			) {
				usedBefore[i] = 1;
				usedAfter[j] = 1;
				items.push({
					kind: a.checked ? "card_completed" : "card_reopened",
					laneTitle: a.laneTitle,
					cardIndex: a.cardIndex,
					titleExcerpt: cardFirstLineExcerpt(a.title),
				});
				break;
			}
		}
	}

	// Pass C: exact title moved across lanes, archived, or restored
	const beforeTitleBuckets = new Map<string, number[]>();
	for (let i = 0; i < beforeCards.length; i += 1) {
		if (usedBefore[i]) continue;
		const title = beforeCards[i]!.title;
		const list = beforeTitleBuckets.get(title);
		if (list) list.push(i);
		else beforeTitleBuckets.set(title, [i]);
	}
	for (let j = 0; j < afterCards.length; j += 1) {
		if (usedAfter[j]) continue;
		const a = afterCards[j]!;
		const list = beforeTitleBuckets.get(a.title);
		if (!list || list.length === 0) continue;
		const bIdx = list.shift()!;
		const b = beforeCards[bIdx]!;
		usedBefore[bIdx] = 1;
		usedAfter[j] = 1;
		if (b.section === "lane" && a.section === "archive") {
			items.push({
				kind: "card_archived",
				fromLaneTitle: b.laneTitle,
				laneTitle: "Archive",
				cardIndex: a.cardIndex,
				titleExcerpt: cardFirstLineExcerpt(a.title),
			});
		} else if (b.section === "archive" && a.section === "lane") {
			items.push({
				kind: "card_restored",
				fromLaneTitle: "Archive",
				laneTitle: a.laneTitle,
				cardIndex: a.cardIndex,
				titleExcerpt: cardFirstLineExcerpt(a.title),
			});
		} else if (b.effectiveLane !== a.laneTitle) {
			items.push({
				kind: "card_moved",
				fromLaneTitle: b.laneTitle,
				laneTitle: a.laneTitle,
				cardIndex: a.cardIndex,
				titleExcerpt: cardFirstLineExcerpt(a.title),
			});
		}
	}

	// Pass D: same-lane positional card text edits (when card at same lane/index changed text)
	for (let j = 0; j < afterCards.length; j += 1) {
		if (usedAfter[j]) continue;
		const a = afterCards[j]!;
		if (a.section !== "lane") continue;
		for (let i = 0; i < beforeCards.length; i += 1) {
			if (usedBefore[i]) continue;
			const b = beforeCards[i]!;
			if (b.section === "lane" && b.effectiveLane === a.laneTitle && b.cardIndex === a.cardIndex) {
				usedBefore[i] = 1;
				usedAfter[j] = 1;
				items.push({
					kind: "card_edited",
					laneTitle: a.laneTitle,
					cardIndex: a.cardIndex,
					titleExcerpt: cardFirstLineExcerpt(a.title),
					beforeExcerpt: truncateExcerpt(b.title),
					afterExcerpt: truncateExcerpt(a.title),
				});
				break;
			}
		}
	}

	// Pass E: remaining added / deleted cards, plus same-lane reorder check
	for (let j = 0; j < afterCards.length; j += 1) {
		if (usedAfter[j]) continue;
		const a = afterCards[j]!;
		items.push({
			kind: "card_added",
			laneTitle: a.laneTitle,
			cardIndex: a.cardIndex,
			titleExcerpt: cardFirstLineExcerpt(a.title),
		});
	}
	for (let i = 0; i < beforeCards.length; i += 1) {
		if (usedBefore[i]) continue;
		const b = beforeCards[i]!;
		items.push({
			kind: "card_deleted",
			laneTitle: b.laneTitle,
			cardIndex: b.cardIndex,
			titleExcerpt: cardFirstLineExcerpt(b.title),
			beforeExcerpt: truncateExcerpt(b.title),
		});
	}

	// Detect same-lane card reorder when no structural card/lane items fired
	if (items.length === 0) {
		for (let l = 0; l < Math.min(before.lanes.length, after.lanes.length); l += 1) {
			const bLane = before.lanes[l]!;
			const aLane = after.lanes[l]!;
			if (bLane.title === aLane.title && bLane.cards.length === aLane.cards.length) {
				const movedIdx = aLane.cards.findIndex((c, idx) => c.title !== bLane.cards[idx]?.title);
				if (movedIdx !== -1) {
					items.push({
						kind: "card_moved",
						fromLaneTitle: aLane.title,
						laneTitle: aLane.title,
						cardIndex: movedIdx,
						titleExcerpt: cardFirstLineExcerpt(aLane.cards[movedIdx]!.title),
					});
					break;
				}
			}
		}
	}

	const totalChanges = items.length;
	const boundedItems = items.slice(0, MAX_DIFF_ITEMS);
	const summary = truncateExcerpt(summarizeDiffItems(items), 300);

	return {
		totalChanges,
		summary,
		items: boundedItems,
	};
}

function summarizeDiffItems(items: readonly BoardChangeItem[]): string {
	if (items.length === 0) {
		return "Board file updated";
	}
	if (items.length === 1) {
		const one = items[0]!;
		switch (one.kind) {
			case "lane_added":
				return `Added lane "${one.laneTitle}"`;
			case "lane_renamed":
				return `Renamed lane "${one.fromLaneTitle}" to "${one.laneTitle}"`;
			case "lane_reordered":
				return "Reordered lanes";
			case "lane_deleted":
				return `Deleted lane "${one.laneTitle}"`;
			case "card_added":
				return `Added "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_edited":
				return `Edited "${one.titleExcerpt}" in ${one.laneTitle}`;
			case "card_completed":
				return `Completed "${one.titleExcerpt}"`;
			case "card_reopened":
				return `Reopened "${one.titleExcerpt}"`;
			case "card_moved":
				return one.fromLaneTitle === one.laneTitle
					? `Reordered "${one.titleExcerpt}" in ${one.laneTitle}`
					: `Moved "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_archived":
				return `Archived "${one.titleExcerpt}"`;
			case "card_restored":
				return `Restored "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_deleted":
				return `Deleted "${one.titleExcerpt}" from ${one.laneTitle}`;
		}
	}
	return `Applied ${items.length} board changes`;
}
