// Interactive `.kanban.md` board editor (`~side/rcarmo.kanban.pane`):
// - Freezes `{ workspace, machine, path }` with each opened snapshot and guards saves with SHA-256 revisions
// - Supports pointer drag-and-drop AND keyboard-accessible card reordering / cross-lane movement
// - Preserves selection, open edit drafts and keyboard focus across live light/dark theme switches
// - Keeps original Markdown accessible via `Source` (`<pre data-selectable>`) and `Open in Files` (`FilePane`)

import {
	Button,
	Checkbox,
	Chip,
	EmptyState,
	Field,
	IconButton,
	Input,
	SegmentedControl,
	Stack,
	TextArea,
} from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	lastName,
	type SessionId,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	AddIcon,
	ArchiveIcon,
	CodeIcon,
	ConfirmPopover,
	DescriptionIcon,
	ErrorLine,
	type Held,
	LinkIcon,
	Menu,
	MoreHorizIcon,
	NotAvailable,
	RowNote,
	UnarchiveIcon,
	useHeld,
	useMessages,
	ViewColumn2Icon,
} from "@earendil-works/pi-roam/v1/web";
import { type SessionTabs, useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type PaneId, usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type FormEvent,
	type KeyboardEvent,
	type MutableRefObject,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { type SendTarget, SendToAgent } from "../../shared/send-to-agent/send-to-agent.tsx";
import { WorkspacePathFinder } from "../../shared/workspace-finder/path-typeahead.tsx";
import {
	addCard,
	addLane,
	archiveCard,
	type CardInlineToken,
	deleteCard,
	deleteLane,
	type KanbanBoardDocument,
	type KanbanBoardSnapshot,
	type KanbanCard,
	type KanbanLane,
	KanbanService,
	type KanbanSpot,
	messages,
	moveCard,
	moveLane,
	parseKanbanMarkdown,
	renameLane,
	restoreArchivedCard,
	serializeKanbanMarkdown,
	toggleCardChecked,
	tokenizeCardInline,
	updateCardTitle,
} from "./contract.ts";
import { KanbanPane, kanbanPaneKey, kanbanPaneRoute } from "./contract.web.ts";
import styles from "./kanban.module.css";

const EMPTY_READ = [] as const;
type KanbanClient = Held<typeof KanbanService, typeof EMPTY_READ>["plain"];

type ViewMode = "board" | "source";

interface LoadedBoardState {
	readonly epoch: number;
	readonly workspace: WorkspaceId;
	readonly snapshot: KanbanBoardSnapshot;
	readonly initialBoard: KanbanBoardDocument;
}

interface ConflictState {
	readonly remoteRevision: string;
	readonly remoteMtimeMs: number;
	readonly remoteContent?: string;
}

interface DragCardState {
	readonly cardId: string;
	readonly fromLaneId: string;
	readonly fromIndex: number;
}

function cardSummary(title: string): string {
	const first = (title.split("\n")[0] ?? "").trim();
	if (!first) return "card";
	return first.length > 48 ? `${first.slice(0, 47)}…` : first;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function splitLinesWithOffsets(title: string): Array<{ readonly offset: number; readonly line: string }> {
	const raw = title.split("\n");
	const entries: Array<{ readonly offset: number; readonly line: string }> = [];
	let cursor = 0;
	for (const line of raw) {
		entries.push({ offset: cursor, line });
		cursor += line.length + 1;
	}
	return entries;
}

function renderInlineTokens(
	tokens: readonly CardInlineToken[],
	onBoardLink: (target: string) => void,
	openBoardAria: (label: string) => string,
): ReactNode[] {
	return tokens.map((tok): ReactNode => {
		switch (tok.kind) {
			case "text":
				return tok.text;
			case "code":
				return (
					<code className={styles.inlineCode} key={tok.offset}>
						{tok.text}
					</code>
				);
			case "strong":
				return <strong key={tok.offset}>{renderInlineTokens(tok.children, onBoardLink, openBoardAria)}</strong>;
			case "em":
				return <em key={tok.offset}>{renderInlineTokens(tok.children, onBoardLink, openBoardAria)}</em>;
			case "del":
				return <del key={tok.offset}>{renderInlineTokens(tok.children, onBoardLink, openBoardAria)}</del>;
			case "boardLink":
				return (
					<button
						aria-label={openBoardAria(tok.label)}
						className={styles.boardLink}
						data-kanban-link={tok.target}
						key={tok.offset}
						onClick={(event) => {
							event.stopPropagation();
							onBoardLink(tok.target);
						}}
						type="button"
					>
						<LinkIcon aria-hidden="true" size={13} />
						<span>{tok.label}</span>
					</button>
				);
			case "externalLink":
				return (
					<a
						className={styles.externalLink}
						href={tok.href}
						key={tok.offset}
						rel="noopener noreferrer"
						target="_blank"
					>
						{tok.label}
					</a>
				);
			default:
				return null;
		}
	});
}

function CardTitleContent({
	title,
	checked,
	onBoardLink,
	openBoardAria,
}: {
	readonly title: string;
	readonly checked: boolean;
	readonly onBoardLink: (target: string) => void;
	readonly openBoardAria: (label: string) => string;
}) {
	const entries = useMemo(() => splitLinesWithOffsets(title), [title]);
	return (
		<div className={`${styles.cardBody}${checked ? ` ${styles.cardBodyCompleted}` : ""}`}>
			{entries.map((entry) =>
				entry.line.length === 0 ? (
					<div className={styles.cardBlankLine} key={entry.offset} />
				) : (
					<p className={styles.cardLine} key={entry.offset}>
						{renderInlineTokens(tokenizeCardInline(entry.line, 0, entry.offset), onBoardLink, openBoardAria)}
					</p>
				),
			)}
		</div>
	);
}

type CardMenuAction =
	| { readonly kind: "edit" }
	| { readonly kind: "moveUp" }
	| { readonly kind: "moveDown" }
	| { readonly kind: "moveToLane"; readonly laneId: string }
	| { readonly kind: "archive" }
	| { readonly kind: "delete" };

interface KanbanCardItemProps {
	readonly card: KanbanCard;
	readonly cardIndex: number;
	readonly lane: KanbanLane;
	readonly allLanes: readonly KanbanLane[];
	readonly canEdit: boolean;
	readonly selected: boolean;
	readonly editingDraft: string | undefined;
	readonly onSelect: () => void;
	readonly onStartEdit: () => void;
	readonly onChangeEditDraft: (next: string) => void;
	readonly onApplyEdit: () => void;
	readonly onCancelEdit: () => void;
	readonly onToggleChecked: () => void;
	readonly onMoveCard: (toLaneId: string, toIndex?: number, keepFocus?: boolean, movedCardId?: string) => void;
	readonly onArchiveCard: () => void;
	readonly onDeleteCard: () => void;
	readonly onBoardLink: (target: string) => void;
	readonly dragStateRef: MutableRefObject<DragCardState | null>;
}

function KanbanCardItem({
	card,
	cardIndex,
	lane,
	allLanes,
	canEdit,
	selected,
	editingDraft,
	onSelect,
	onStartEdit,
	onChangeEditDraft,
	onApplyEdit,
	onCancelEdit,
	onToggleChecked,
	onMoveCard,
	onArchiveCard,
	onDeleteCard,
	onBoardLink,
	dragStateRef,
}: KanbanCardItemProps) {
	const { t } = useMessages(messages);
	const isEditing = editingDraft !== undefined;
	const summary = cardSummary(card.title);
	const slotRef = useRef<HTMLDivElement>(null);
	const articleRef = useRef<HTMLElement>(null);
	const gripButtonRef = useRef<HTMLButtonElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const pendingMenuAction = useRef<CardMenuAction | undefined>(undefined);
	const [dragging, setDragging] = useState(false);
	const [dropEdge, setDropEdge] = useState<"before" | "after" | null>(null);

	const dropCallbacksRef = useRef({
		canEdit,
		isEditing,
		cardId: card.id,
		laneId: lane.id,
		cardIndex,
		onMoveCard,
	});
	dropCallbacksRef.current = {
		canEdit,
		isEditing,
		cardId: card.id,
		laneId: lane.id,
		cardIndex,
		onMoveCard,
	};

	useEffect(() => {
		if (isEditing && textareaRef.current) {
			textareaRef.current.focus();
			const end = textareaRef.current.value.length;
			textareaRef.current.setSelectionRange(end, end);
		}
	}, [isEditing]);

	// Attach native HTML5 dragstart/dragend on the draggable article and dragover/drop on the slot.
	useEffect(() => {
		const articleEl = articleRef.current;
		const slotEl = slotRef.current;
		if (!articleEl || !slotEl) return;

		const onDragStart = (event: globalThis.DragEvent) => {
			const curr = dropCallbacksRef.current;
			if (!curr.canEdit || curr.isEditing) {
				event.preventDefault();
				return;
			}
			dragStateRef.current = {
				cardId: curr.cardId,
				fromLaneId: curr.laneId,
				fromIndex: curr.cardIndex,
			};
			if (event.dataTransfer) {
				event.dataTransfer.effectAllowed = "move";
				event.dataTransfer.setData("text/plain", curr.cardId);
			}
			setDragging(true);
		};

		const onDragEnd = () => {
			dragStateRef.current = null;
			setDragging(false);
			setDropEdge(null);
		};

		const onDragOver = (event: globalThis.DragEvent) => {
			const curr = dropCallbacksRef.current;
			const drag = dragStateRef.current;
			if (!curr.canEdit || !drag || curr.isEditing || drag.cardId === curr.cardId) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.dataTransfer) {
				event.dataTransfer.dropEffect = "move";
			}
			const rect = slotEl.getBoundingClientRect();
			setDropEdge(event.clientY >= rect.top + rect.height / 2 ? "after" : "before");
		};

		const onDragLeave = (event: globalThis.DragEvent) => {
			const related = event.relatedTarget as Node | null;
			if (related && slotEl.contains(related)) return;
			setDropEdge(null);
		};

		const onDrop = (event: globalThis.DragEvent) => {
			const curr = dropCallbacksRef.current;
			const drag = dragStateRef.current;
			if (!curr.canEdit || !drag || curr.isEditing) return;
			event.preventDefault();
			event.stopPropagation();
			setDropEdge(null);
			if (drag.cardId === curr.cardId && drag.fromLaneId === curr.laneId) {
				dragStateRef.current = null;
				return;
			}
			const rect = slotEl.getBoundingClientRect();
			const after = event.clientY >= rect.top + rect.height / 2;
			dragStateRef.current = null;

			if (drag.fromLaneId === curr.laneId) {
				const rawSlot = curr.cardIndex + (after ? 1 : 0);
				const adjusted = rawSlot > drag.fromIndex ? rawSlot - 1 : rawSlot;
				curr.onMoveCard(curr.laneId, adjusted, false, drag.cardId);
			} else {
				curr.onMoveCard(curr.laneId, curr.cardIndex + (after ? 1 : 0), false, drag.cardId);
			}
		};

		articleEl.addEventListener("dragstart", onDragStart);
		articleEl.addEventListener("dragend", onDragEnd);
		slotEl.addEventListener("dragover", onDragOver);
		slotEl.addEventListener("dragleave", onDragLeave);
		slotEl.addEventListener("drop", onDrop);
		return () => {
			articleEl.removeEventListener("dragstart", onDragStart);
			articleEl.removeEventListener("dragend", onDragEnd);
			slotEl.removeEventListener("dragover", onDragOver);
			slotEl.removeEventListener("dragleave", onDragLeave);
			slotEl.removeEventListener("drop", onDrop);
		};
	}, [dragStateRef]);

	const laneIdx = allLanes.findIndex((item) => item.id === lane.id);
	const otherLanes = allLanes.filter((item) => item.id !== lane.id);

	const runMenuAction = (action: CardMenuAction) => {
		switch (action.kind) {
			case "edit":
				onStartEdit();
				break;
			case "moveUp":
				onMoveCard(lane.id, cardIndex - 1, true, card.id);
				break;
			case "moveDown":
				onMoveCard(lane.id, cardIndex + 1, true, card.id);
				break;
			case "moveToLane":
				onMoveCard(action.laneId, undefined, true, card.id);
				break;
			case "archive":
				onArchiveCard();
				break;
			case "delete":
				onDeleteCard();
				break;
		}
	};

	const handleGripKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (!canEdit || isEditing) return;

		if (event.altKey && !event.ctrlKey && !event.metaKey) {
			if (event.key === "ArrowUp" && cardIndex > 0) {
				event.preventDefault();
				onMoveCard(lane.id, cardIndex - 1, true, card.id);
				return;
			}
			if (event.key === "ArrowDown" && cardIndex < lane.cards.length - 1) {
				event.preventDefault();
				onMoveCard(lane.id, cardIndex + 1, true, card.id);
				return;
			}
			if (event.key === "ArrowLeft" && laneIdx > 0) {
				event.preventDefault();
				onMoveCard(allLanes[laneIdx - 1]!.id, undefined, true, card.id);
				return;
			}
			if (event.key === "ArrowRight" && laneIdx >= 0 && laneIdx < allLanes.length - 1) {
				event.preventDefault();
				onMoveCard(allLanes[laneIdx + 1]!.id, undefined, true, card.id);
				return;
			}
		}

		if (!event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "e" || event.key === "F2")) {
			event.preventDefault();
			onStartEdit();
		}
	};

	const slotClass =
		dropEdge === "before"
			? `${styles.cardSlot} ${styles.cardSlotDropBefore}`
			: dropEdge === "after"
				? `${styles.cardSlot} ${styles.cardSlotDropAfter}`
				: styles.cardSlot;

	const cardClass = [styles.card, selected ? styles.cardSelected : "", dragging ? styles.cardDragging : ""]
		.filter(Boolean)
		.join(" ");

	return (
		<div className={slotClass} data-kanban-card-slot={card.id} ref={slotRef}>
			<article
				aria-label={summary}
				className={cardClass}
				data-kanban-card-item={card.id}
				data-kanban-checked={card.checked ? "true" : "false"}
				draggable={canEdit && !isEditing}
				onFocusCapture={onSelect}
				ref={articleRef}
			>
				<button
					aria-label={t("selectCardAria", summary)}
					aria-pressed={selected}
					className={`${styles.cardGrip}${canEdit ? "" : ` ${styles.cardGripReadOnly}`}`}
					data-kanban-card={card.id}
					onClick={onSelect}
					onKeyDown={handleGripKeyDown}
					ref={gripButtonRef}
					type="button"
				>
					<svg aria-hidden="true" fill="currentColor" height="12" viewBox="0 0 12 12" width="12">
						<circle cx="4" cy="2.5" r="1" />
						<circle cx="8" cy="2.5" r="1" />
						<circle cx="4" cy="6" r="1" />
						<circle cx="8" cy="6" r="1" />
						<circle cx="4" cy="9.5" r="1" />
						<circle cx="8" cy="9.5" r="1" />
					</svg>
				</button>

				<div className={styles.cardCheckWrap}>
					<Checkbox.Root
						aria-label={t("toggleCardAria", summary, card.checked)}
						checked={card.checked}
						data-kanban-checkbox={card.id}
						disabled={!canEdit}
						onCheckedChange={() => onToggleChecked()}
					>
						<Checkbox.Indicator />
					</Checkbox.Root>
				</div>

				{isEditing ? (
					<form
						className={styles.inlineForm}
						data-kanban-card-edit={card.id}
						onSubmit={(event: FormEvent) => {
							event.preventDefault();
							onApplyEdit();
						}}
					>
						<Field.Root>
							<Field.Label>{t("cardTextLabel")}</Field.Label>
							<TextArea
								data-kanban-card-textarea={card.id}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
										event.preventDefault();
										onApplyEdit();
									} else if (event.key === "Escape") {
										event.preventDefault();
										event.stopPropagation();
										onCancelEdit();
										queueMicrotask(() => gripButtonRef.current?.focus());
									}
								}}
								onValueChange={onChangeEditDraft}
								ref={textareaRef}
								rows={Math.max(2, Math.min(6, editingDraft.split("\n").length))}
								value={editingDraft}
							/>
						</Field.Root>
						<div className={styles.inlineFormActions}>
							<Button density="compact" disabled={!editingDraft.trim()} type="submit">
								{t("saveCardEdit")}
							</Button>
							<Button
								density="compact"
								hierarchy="secondary"
								onClick={() => {
									onCancelEdit();
									queueMicrotask(() => gripButtonRef.current?.focus());
								}}
								type="button"
							>
								{t("cancelEdit")}
							</Button>
						</div>
					</form>
				) : (
					<CardTitleContent
						checked={card.checked}
						onBoardLink={onBoardLink}
						openBoardAria={(label) => t("openBoardLinkAria", label)}
						title={card.title}
					/>
				)}

				{canEdit && !isEditing ? (
					<Menu.Root
						onOpenChangeComplete={(open) => {
							if (open || !pendingMenuAction.current) return;
							const next = pendingMenuAction.current;
							pendingMenuAction.current = undefined;
							runMenuAction(next);
						}}
					>
						<Menu.Trigger
							render={
								<IconButton
									aria-label={t("cardActionsAria", summary)}
									data-kanban-card-menu={card.id}
									density="compact"
								/>
							}
						>
							<MoreHorizIcon />
						</Menu.Trigger>
						<Menu.Portal>
							<Menu.Positioner align="end" sideOffset={4}>
								<Menu.Popup>
									<Menu.Item
										onClick={() => {
											pendingMenuAction.current = { kind: "edit" };
										}}
									>
										{t("editCardMenu")}
									</Menu.Item>
									<Menu.Item
										disabled={cardIndex === 0}
										onClick={() => {
											pendingMenuAction.current = { kind: "moveUp" };
										}}
									>
										{t("moveCardUp")}
									</Menu.Item>
									<Menu.Item
										disabled={cardIndex >= lane.cards.length - 1}
										onClick={() => {
											pendingMenuAction.current = { kind: "moveDown" };
										}}
									>
										{t("moveCardDown")}
									</Menu.Item>
									{otherLanes.map((dest) => (
										<Menu.Item
											key={dest.id}
											onClick={() => {
												pendingMenuAction.current = { kind: "moveToLane", laneId: dest.id };
											}}
										>
											{t("moveToLane", dest.title)}
										</Menu.Item>
									))}
									<Menu.Item
										onClick={() => {
											pendingMenuAction.current = { kind: "archive" };
										}}
									>
										{t("archiveCardMenu")}
									</Menu.Item>
									<Menu.Item
										onClick={() => {
											pendingMenuAction.current = { kind: "delete" };
										}}
									>
										{t("deleteCardMenu")}
									</Menu.Item>
								</Menu.Popup>
							</Menu.Positioner>
						</Menu.Portal>
					</Menu.Root>
				) : null}
			</article>
		</div>
	);
}

type LaneMenuAction =
	| { readonly kind: "rename" }
	| { readonly kind: "moveLeft" }
	| { readonly kind: "moveRight" }
	| { readonly kind: "deleteEmpty" };

interface KanbanLaneColumnProps {
	readonly lane: KanbanLane;
	readonly laneIndex: number;
	readonly board: KanbanBoardDocument;
	readonly canEdit: boolean;
	readonly selectedCard: { readonly laneId: string; readonly cardId: string } | null;
	readonly editingCard: { readonly laneId: string; readonly cardId: string; readonly draft: string } | null;
	readonly addingCardDraft: string | undefined;
	readonly renamingDraft: string | undefined;
	readonly confirmDeleteOpen: boolean;
	readonly dragStateRef: MutableRefObject<DragCardState | null>;
	readonly onStartRename: () => void;
	readonly onChangeRename: (next: string) => void;
	readonly onApplyRename: () => void;
	readonly onCancelRename: () => void;
	readonly onMoveLane: (toIndex: number) => void;
	readonly onRequestDeleteLane: (requireConfirm: boolean) => void;
	readonly onConfirmDeleteLane: () => void;
	readonly onStartAddCard: () => void;
	readonly onChangeAddCard: (next: string) => void;
	readonly onConfirmAddCard: () => void;
	readonly onCancelAddCard: () => void;
	readonly onSelectCard: (cardId: string) => void;
	readonly onStartEditCard: (card: KanbanCard) => void;
	readonly onChangeEditCard: (cardId: string, next: string) => void;
	readonly onApplyEditCard: (cardId: string) => void;
	readonly onCancelEditCard: () => void;
	readonly onToggleCard: (cardId: string) => void;
	readonly onMoveCard: (
		fromLaneId: string,
		cardId: string,
		toLaneId: string,
		toIndex?: number,
		keepFocus?: boolean,
	) => void;
	readonly onArchiveCard: (cardId: string, cardIndex: number) => void;
	readonly onDeleteCard: (cardId: string, cardIndex: number) => void;
	readonly onBoardLink: (target: string) => void;
}

function KanbanLaneColumn({
	lane,
	laneIndex,
	board,
	canEdit,
	selectedCard,
	editingCard,
	addingCardDraft,
	renamingDraft,
	confirmDeleteOpen,
	dragStateRef,
	onStartRename,
	onChangeRename,
	onApplyRename,
	onCancelRename,
	onMoveLane,
	onRequestDeleteLane,
	onConfirmDeleteLane,
	onStartAddCard,
	onChangeAddCard,
	onConfirmAddCard,
	onCancelAddCard,
	onSelectCard,
	onStartEditCard,
	onChangeEditCard,
	onApplyEditCard,
	onCancelEditCard,
	onToggleCard,
	onMoveCard,
	onArchiveCard,
	onDeleteCard,
	onBoardLink,
}: KanbanLaneColumnProps) {
	const { t } = useMessages(messages);
	const laneRef = useRef<HTMLElement>(null);
	const renameInputRef = useRef<HTMLInputElement>(null);
	const addCardInputRef = useRef<HTMLTextAreaElement>(null);
	const pendingLaneMenu = useRef<LaneMenuAction | undefined>(undefined);
	const [dropActive, setDropActive] = useState(false);

	const isRenaming = renamingDraft !== undefined;
	const isAddingCard = addingCardDraft !== undefined;

	useEffect(() => {
		if (isRenaming && renameInputRef.current) {
			renameInputRef.current.focus();
			renameInputRef.current.select();
		}
	}, [isRenaming]);

	useEffect(() => {
		if (isAddingCard && addCardInputRef.current) {
			addCardInputRef.current.focus();
		}
	}, [isAddingCard]);

	const dropRef = useRef({ canEdit, laneId: lane.id, onMoveCard });
	dropRef.current = { canEdit, laneId: lane.id, onMoveCard };

	useEffect(() => {
		const el = laneRef.current;
		if (!el) return;

		const onDragOver = (event: globalThis.DragEvent) => {
			if (!dropRef.current.canEdit || !dragStateRef.current) return;
			event.preventDefault();
			if (event.dataTransfer) {
				event.dataTransfer.dropEffect = "move";
			}
			setDropActive(true);
		};

		const onDragLeave = (event: globalThis.DragEvent) => {
			const related = event.relatedTarget as Node | null;
			if (related && el.contains(related)) return;
			setDropActive(false);
		};

		const onDrop = (event: globalThis.DragEvent) => {
			const drag = dragStateRef.current;
			setDropActive(false);
			if (!dropRef.current.canEdit || !drag) return;
			event.preventDefault();
			dragStateRef.current = null;
			dropRef.current.onMoveCard(drag.fromLaneId, drag.cardId, dropRef.current.laneId, undefined, false);
		};

		el.addEventListener("dragover", onDragOver);
		el.addEventListener("dragleave", onDragLeave);
		el.addEventListener("drop", onDrop);
		return () => {
			el.removeEventListener("dragover", onDragOver);
			el.removeEventListener("dragleave", onDragLeave);
			el.removeEventListener("drop", onDrop);
		};
	}, [dragStateRef]);

	const runLaneMenu = (act: LaneMenuAction) => {
		switch (act.kind) {
			case "rename":
				onStartRename();
				break;
			case "moveLeft":
				onMoveLane(laneIndex - 1);
				break;
			case "moveRight":
				onMoveLane(laneIndex + 1);
				break;
			case "deleteEmpty":
				onRequestDeleteLane(false);
				break;
		}
	};

	return (
		<section
			aria-label={lane.title}
			className={`${styles.lane}${dropActive ? ` ${styles.laneDropActive}` : ""}`}
			data-kanban-lane={lane.id}
			data-kanban-lane-title={lane.title}
			ref={laneRef}
		>
			<header className={styles.laneHeader}>
				{isRenaming ? (
					<form
						className={styles.inlineForm}
						data-kanban-lane-rename={lane.id}
						onSubmit={(event) => {
							event.preventDefault();
							onApplyRename();
						}}
					>
						<Field.Root>
							<Field.Label>{t("laneTitleLabel")}</Field.Label>
							<Input
								aria-label={t("renameLaneAria", lane.title)}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										event.preventDefault();
										event.stopPropagation();
										onCancelRename();
									}
								}}
								onValueChange={onChangeRename}
								ref={renameInputRef}
								value={renamingDraft}
							/>
						</Field.Root>
						<div className={styles.inlineFormActions}>
							<Button density="compact" disabled={!renamingDraft.trim()} type="submit">
								{t("saveCardEdit")}
							</Button>
							<Button density="compact" hierarchy="secondary" onClick={onCancelRename} type="button">
								{t("cancelEdit")}
							</Button>
						</div>
					</form>
				) : (
					<>
						<div className={styles.laneTitleGroup}>
							<h3 className={styles.laneTitle}>{lane.title}</h3>
							<span className={styles.laneCount}>{lane.cards.length}</span>
						</div>

						{canEdit ? (
							<Stack align="center" direction="row" gap="xxSmall">
								{confirmDeleteOpen ? (
									<ConfirmPopover
										act={t("deleteLaneConfirmAct")}
										onConfirm={async () => onConfirmDeleteLane()}
										text={t("deleteLaneConfirmText", lane.title, lane.cards.length)}
										title={t("deleteLaneConfirmTitle")}
										trigger={
											<Button
												data-kanban-confirm-delete-lane={lane.id}
												density="compact"
												hierarchy="secondary"
											>
												{t("deleteLaneConfirmAct")}
											</Button>
										}
									/>
								) : null}
								<Menu.Root
									onOpenChangeComplete={(open) => {
										if (open || !pendingLaneMenu.current) return;
										const act = pendingLaneMenu.current;
										pendingLaneMenu.current = undefined;
										runLaneMenu(act);
									}}
								>
									<Menu.Trigger
										render={
											<IconButton
												aria-label={t("laneActionsAria", lane.title)}
												data-kanban-lane-menu={lane.id}
												density="compact"
											/>
										}
									>
										<MoreHorizIcon />
									</Menu.Trigger>
									<Menu.Portal>
										<Menu.Positioner align="end" sideOffset={4}>
											<Menu.Popup>
												<Menu.Item
													onClick={() => {
														pendingLaneMenu.current = { kind: "rename" };
													}}
												>
													{t("renameLaneMenu")}
												</Menu.Item>
												<Menu.Item
													disabled={laneIndex === 0}
													onClick={() => {
														pendingLaneMenu.current = { kind: "moveLeft" };
													}}
												>
													{t("moveLaneLeft")}
												</Menu.Item>
												<Menu.Item
													disabled={laneIndex >= board.lanes.length - 1}
													onClick={() => {
														pendingLaneMenu.current = { kind: "moveRight" };
													}}
												>
													{t("moveLaneRight")}
												</Menu.Item>
												<Menu.Item
													onClick={() => {
														if (lane.cards.length === 0) {
															pendingLaneMenu.current = { kind: "deleteEmpty" };
														} else {
															onRequestDeleteLane(true);
														}
													}}
												>
													{t("deleteLaneMenu")}
												</Menu.Item>
											</Menu.Popup>
										</Menu.Positioner>
									</Menu.Portal>
								</Menu.Root>
							</Stack>
						) : null}
					</>
				)}
			</header>

			<div className={styles.laneCards}>
				{lane.cards.length === 0 && !isAddingCard ? <p className={styles.laneEmpty}>{t("emptyLane")}</p> : null}
				{lane.cards.map((card, cardIndex) => (
					<KanbanCardItem
						allLanes={board.lanes}
						canEdit={canEdit}
						card={card}
						cardIndex={cardIndex}
						dragStateRef={dragStateRef}
						editingDraft={
							editingCard?.laneId === lane.id && editingCard.cardId === card.id ? editingCard.draft : undefined
						}
						key={card.id}
						lane={lane}
						onApplyEdit={() => onApplyEditCard(card.id)}
						onArchiveCard={() => onArchiveCard(card.id, cardIndex)}
						onBoardLink={onBoardLink}
						onCancelEdit={onCancelEditCard}
						onChangeEditDraft={(next) => onChangeEditCard(card.id, next)}
						onDeleteCard={() => onDeleteCard(card.id, cardIndex)}
						onMoveCard={(toLaneId, toIndex, keepFocus, movedCardId) =>
							onMoveCard(
								movedCardId && movedCardId !== card.id
									? (dragStateRef.current?.fromLaneId ??
											board.lanes.find((l) => l.cards.some((c) => c.id === movedCardId))?.id ??
											lane.id)
									: lane.id,
								movedCardId ?? card.id,
								toLaneId,
								toIndex,
								keepFocus,
							)
						}
						onSelect={() => onSelectCard(card.id)}
						onStartEdit={() => onStartEditCard(card)}
						onToggleChecked={() => onToggleCard(card.id)}
						selected={selectedCard?.laneId === lane.id && selectedCard.cardId === card.id}
					/>
				))}

				{isAddingCard ? (
					<form
						className={styles.inlineForm}
						data-kanban-add-card-form={lane.id}
						onSubmit={(event) => {
							event.preventDefault();
							onConfirmAddCard();
						}}
					>
						<Field.Root>
							<Field.Label>{t("cardTextLabel")}</Field.Label>
							<TextArea
								data-kanban-new-card-input={lane.id}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
										event.preventDefault();
										onConfirmAddCard();
									} else if (event.key === "Escape") {
										event.preventDefault();
										event.stopPropagation();
										onCancelAddCard();
									}
								}}
								onValueChange={onChangeAddCard}
								placeholder={t("cardTextPlaceholder")}
								ref={addCardInputRef}
								rows={2}
								value={addingCardDraft}
							/>
						</Field.Root>
						<div className={styles.inlineFormActions}>
							<Button density="compact" disabled={!addingCardDraft.trim()} type="submit">
								{t("confirmAddCard")}
							</Button>
							<Button density="compact" hierarchy="secondary" onClick={onCancelAddCard} type="button">
								{t("cancelEdit")}
							</Button>
						</div>
					</form>
				) : null}
			</div>

			{canEdit && !isAddingCard ? (
				<footer className={styles.laneFooter}>
					<Button
						aria-label={t("addCardAria", lane.title)}
						data-kanban-add-card={lane.id}
						density="compact"
						hierarchy="tertiary"
						iconStart={<AddIcon />}
						onClick={onStartAddCard}
					>
						{t("addCardButton")}
					</Button>
				</footer>
			) : null}
		</section>
	);
}

export interface KanbanBoardEditorProps {
	readonly workspace: WorkspaceId;
	readonly target: KanbanSpot;
	readonly folder?: string | undefined;
	readonly client: KanbanClient;
	readonly sendTarget?: SendTarget | undefined;
	readonly closeKey?: string | undefined;
	readonly onGuardChange?: ((guard: (() => boolean) | undefined) => void) | undefined;
	readonly onOpenBoard: (spot: KanbanSpot) => void;
}

export function KanbanBoardEditor({
	workspace,
	target,
	folder,
	client,
	sendTarget,
	closeKey,
	onGuardChange,
	onOpenBoard,
}: KanbanBoardEditorProps) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const shown = usePaneShown();
	const rootRef = useRef<HTMLDivElement>(null);

	const [reloadSeq, setReloadSeq] = useState(0);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | undefined>(undefined);
	const [loaded, setLoaded] = useState<LoadedBoardState | null>(null);
	const [board, setBoard] = useState<KanbanBoardDocument | null>(null);

	const [viewMode, setViewMode] = useState<ViewMode>("board");
	const [saving, setSaving] = useState(false);
	const [justSaved, setJustSaved] = useState(false);
	const [actionError, setActionError] = useState<string | undefined>(undefined);
	const [conflict, setConflict] = useState<ConflictState | null>(null);

	const [selectedCard, setSelectedCard] = useState<{ laneId: string; cardId: string } | null>(null);
	const [editingCard, setEditingCard] = useState<{ laneId: string; cardId: string; draft: string } | null>(null);
	const [addingCard, setAddingCard] = useState<{ laneId: string; draft: string } | null>(null);
	const [addingLane, setAddingLane] = useState<{ draft: string } | null>(null);
	const [renamingLane, setRenamingLane] = useState<{ laneId: string; draft: string } | null>(null);
	const [confirmDeleteLaneId, setConfirmDeleteLaneId] = useState<string | null>(null);
	const [showArchive, setShowArchive] = useState(false);

	const dragStateRef = useRef<DragCardState | null>(null);
	const pendingFocusCardRef = useRef<string | null>(null);
	const addLaneInputRef = useRef<HTMLInputElement>(null);

	const isAddingLaneOpen = addingLane !== null;

	// Load snapshot for frozen `(workspace, target.machine, target.path)`.
	useEffect(() => {
		const epoch = reloadSeq;
		const controller = new AbortController();
		setLoading(true);
		setLoadError(undefined);
		setActionError(undefined);
		setConflict(null);

		void client
			.openBoard(
				{
					workspace,
					machine: target.machine,
					...(folder !== undefined ? { folder } : {}),
					path: target.path,
				},
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			)
			.then(
				(snap) => {
					if (controller.signal.aborted) return;
					const initialBoard = parseKanbanMarkdown(snap.content);
					setLoaded({ epoch, workspace, snapshot: snap, initialBoard });
					setBoard(initialBoard);
					setEditingCard(null);
					setAddingCard(null);
					setAddingLane(null);
					setRenamingLane(null);
					setSelectedCard(null);
					setJustSaved(false);
					setLoading(false);
				},
				(err) => {
					if (controller.signal.aborted) return;
					setLoadError(errorMessage(err));
					setLoading(false);
				},
			);

		return () => controller.abort();
	}, [client, workspace, target.machine, target.path, folder, reloadSeq]);

	useLayoutEffect(() => {
		const cardId = pendingFocusCardRef.current;
		if (!cardId) return;
		pendingFocusCardRef.current = null;
		const el = rootRef.current?.querySelector<HTMLElement>(`[data-kanban-card="${CSS.escape(cardId)}"]`);
		el?.focus();
	});

	useEffect(() => {
		if (isAddingLaneOpen && addLaneInputRef.current) {
			addLaneInputRef.current.focus();
		}
	}, [isAddingLaneOpen]);

	const serializedDraft = useMemo(() => {
		if (!loaded || !board) return "";
		if (!board.editable) return loaded.snapshot.content;
		if (board === loaded.initialBoard) return loaded.snapshot.content;
		try {
			return serializeKanbanMarkdown(board);
		} catch {
			return loaded.snapshot.content;
		}
	}, [board, loaded]);

	const dirty = Boolean(loaded && board && board.editable && serializedDraft !== loaded.snapshot.content);
	const hasOpenForm = Boolean(editingCard || addingCard || addingLane || renamingLane);
	const canEdit = Boolean(loaded?.snapshot.writable && board?.editable && !saving);

	// Protect dirty drafts, open forms, conflicts and active saves against agent close requests and picker navigation.
	const protectedFromClose = dirty || hasOpenForm || saving || conflict !== null;
	usePaneCloseProtection(KanbanPane.part, closeKey, protectedFromClose);

	useEffect(() => {
		if (!onGuardChange) return;
		if (!protectedFromClose) {
			onGuardChange(undefined);
			return;
		}
		onGuardChange(() => {
			if (saving) {
				setActionError(t("finishSaveBeforeOpen"));
				return true;
			}
			if (hasOpenForm) {
				setActionError(t("finishEditBeforeOpen"));
				return true;
			}
			setActionError(t("discardBeforeOpen"));
			return true;
		});
		return () => onGuardChange(undefined);
	}, [hasOpenForm, onGuardChange, protectedFromClose, saving, t]);

	const applyBoardMutation = useCallback((next: KanbanBoardDocument) => {
		setBoard(next);
		setJustSaved(false);
		setActionError(undefined);
	}, []);

	const saveBoardNow = useCallback(
		async (overrideExpectedRevision?: string) => {
			if (!loaded || !board || !loaded.snapshot.writable || !board.editable || saving) return;
			if (
				loaded.workspace !== workspace ||
				loaded.snapshot.machine !== target.machine ||
				loaded.snapshot.path !== target.path
			) {
				setActionError("Board target changed; reload before saving.");
				return;
			}

			let nextMarkdown: string;
			try {
				nextMarkdown = serializeKanbanMarkdown(board);
			} catch (err) {
				setActionError(errorMessage(err));
				return;
			}

			setSaving(true);
			setActionError(undefined);
			try {
				const res = await client.saveBoard(
					{
						workspace: loaded.workspace,
						machine: loaded.snapshot.machine,
						path: loaded.snapshot.path,
						content: nextMarkdown,
						expectedRevision: overrideExpectedRevision ?? loaded.snapshot.revision,
					},
					BACKGROUND_CONTEXT,
				);
				if (res.ok) {
					const nextSnapshot: KanbanBoardSnapshot = {
						...loaded.snapshot,
						content: nextMarkdown,
						size: res.size,
						mtimeMs: res.mtimeMs,
						revision: res.revision,
					};
					setLoaded({
						epoch: loaded.epoch,
						workspace: loaded.workspace,
						snapshot: nextSnapshot,
						initialBoard: board,
					});
					setConflict(null);
					setJustSaved(true);
					return;
				}
				if (res.reason === "conflict") {
					setConflict({
						remoteRevision: res.remoteRevision,
						remoteMtimeMs: res.remoteMtimeMs,
						...(res.remoteContent !== undefined ? { remoteContent: res.remoteContent } : {}),
					});
					return;
				}
				setActionError(res.error);
			} catch (err) {
				setActionError(errorMessage(err));
			} finally {
				setSaving(false);
			}
		},
		[board, client, loaded, saving, target.machine, target.path, workspace],
	);

	const handleRevert = useCallback(() => {
		if (!loaded) return;
		setBoard(loaded.initialBoard);
		setEditingCard(null);
		setAddingCard(null);
		setAddingLane(null);
		setRenamingLane(null);
		setActionError(undefined);
		setJustSaved(false);
	}, [loaded]);

	const handleReloadDisk = useCallback(() => {
		setConflict(null);
		setEditingCard(null);
		setAddingCard(null);
		setAddingLane(null);
		setRenamingLane(null);
		setActionError(undefined);
		setReloadSeq((n) => n + 1);
	}, []);

	const handleFollowBoardLink = useCallback(
		async (rawLinkTarget: string) => {
			if (!loaded) return;
			setActionError(undefined);
			try {
				const res = await client.resolveTarget(
					{
						workspace: loaded.workspace,
						machine: loaded.snapshot.machine,
						baseBoardPath: loaded.snapshot.path,
						target: rawLinkTarget,
					},
					BACKGROUND_CONTEXT,
				);
				if (res.kind === "board") {
					onOpenBoard({ machine: res.machine, path: res.resolvedPath });
					return;
				}
				if (res.kind === "missing") {
					setActionError(t("missingLinkedBoard", res.resolvedPath));
					return;
				}
				if (res.kind === "invalid") {
					setActionError(t("unavailableLinkedBoard", rawLinkTarget, res.error));
					return;
				}
			} catch (err) {
				setActionError(t("unavailableLinkedBoard", rawLinkTarget, errorMessage(err)));
			}
		},
		[client, loaded, onOpenBoard, t],
	);

	const focusAdjacentAfterCardRemoval = useCallback((lane: KanbanLane, removedIndex: number) => {
		const remaining = lane.cards.filter((_, idx) => idx !== removedIndex);
		const neighbor = remaining[Math.min(removedIndex, remaining.length - 1)];
		if (neighbor) {
			pendingFocusCardRef.current = neighbor.id;
			return;
		}
		queueMicrotask(() => {
			rootRef.current?.querySelector<HTMLElement>(`[data-kanban-add-card="${CSS.escape(lane.id)}"]`)?.focus();
		});
	}, []);

	if (loading && !loaded) {
		return <LoadingStatus label={t("loading")} />;
	}
	if (loadError && !loaded) {
		return <ErrorLine text={loadError} />;
	}
	if (!loaded || !board) {
		return null;
	}

	const fileName = lastName(loaded.snapshot.path) || loaded.snapshot.path;
	const totalCards = board.lanes.reduce((sum, lane) => sum + lane.cards.length, 0);
	const completedCards = board.lanes.reduce((sum, lane) => sum + lane.cards.filter((card) => card.checked).length, 0);

	return (
		<div
			className={styles.editorRoot}
			data-kanban-board={loaded.snapshot.path}
			data-kanban-editable={canEdit ? "true" : "false"}
			onKeyDownCapture={(event) => {
				if (
					(event.ctrlKey || event.metaKey) &&
					!event.altKey &&
					event.key.toLowerCase() === "s" &&
					loaded.snapshot.writable &&
					board.editable
				) {
					event.preventDefault();
					event.stopPropagation();
					if (dirty && !hasOpenForm && !conflict) {
						void saveBoardNow();
					}
				}
			}}
			ref={rootRef}
		>
			<header className={styles.toolbar} data-kanban-toolbar="">
				<SegmentedControl.Root<ViewMode>
					aria-label={t("viewModeLabel")}
					data-kanban-modes=""
					density="compact"
					onValueChange={([next]) => {
						if (next) setViewMode(next);
					}}
					value={[viewMode]}
				>
					<SegmentedControl.Item data-kanban-mode="board" value="board">
						<ViewColumn2Icon size={14} /> {t("modeBoard")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-kanban-mode="source" value="source">
						<CodeIcon size={14} /> {t("modeSource")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>

				{!loaded.snapshot.writable ? (
					<Chip.Root data-kanban-readonly="">
						<Chip.Label>{t("readOnlyBadge")}</Chip.Label>
					</Chip.Root>
				) : !board.editable ? (
					<Chip.Root data-kanban-unsupported="">
						<Chip.Label>{t("unsupportedBadge")}</Chip.Label>
					</Chip.Root>
				) : null}

				{dirty ? (
					<output className={`${styles.statusText} ${styles.statusDirty}`} data-kanban-status="dirty">
						{t("statusModified")}
					</output>
				) : saving ? (
					<output className={styles.statusText} data-kanban-status="saving">
						{t("statusSaving")}
					</output>
				) : justSaved ? (
					<output className={`${styles.statusText} ${styles.statusSaved}`} data-kanban-status="saved">
						{t("statusSaved")}
					</output>
				) : null}

				<div className={styles.toolbarEnd}>
					{viewMode === "board" && canEdit ? (
						<Button
							data-kanban-add-lane=""
							density="compact"
							disabled={Boolean(addingLane)}
							hierarchy="secondary"
							iconStart={<AddIcon />}
							onClick={() => {
								setActionError(undefined);
								setAddingLane({ draft: "" });
							}}
						>
							{t("addLaneButton")}
						</Button>
					) : null}

					{side ? (
						<Button
							aria-label={t("openInFilesAria", fileName)}
							data-kanban-open-files=""
							density="compact"
							hierarchy="secondary"
							iconStart={<DescriptionIcon />}
							onClick={() => {
								side.open(FilePane, {
									machine: loaded.snapshot.machine,
									path: loaded.snapshot.path,
								});
							}}
						>
							{t("openInFiles")}
						</Button>
					) : null}

					{sendTarget ? (
						<SendToAgent
							compact
							context={() => {
								const lines: string[] = [
									t("shareFile", loaded.snapshot.path),
									t("shareSummary", board.lanes.length, totalCards, completedCards),
								];
								if (selectedCard) {
									const selLane = board.lanes.find((l) => l.id === selectedCard.laneId);
									const selCard = selLane?.cards.find((c) => c.id === selectedCard.cardId);
									if (selLane && selCard) {
										lines.push(t("shareSelectedCard", selLane.title, cardSummary(selCard.title)));
									}
								}
								if (dirty) lines.push(t("shareDraft"));
								return lines.join("\n");
							}}
							disabled={!shown}
							source={t("paneTitle")}
							t={t}
							target={sendTarget}
						/>
					) : null}

					{loaded.snapshot.writable && board.editable && (dirty || hasOpenForm) ? (
						<Button
							data-kanban-revert=""
							density="compact"
							disabled={saving}
							hierarchy="tertiary"
							onClick={handleRevert}
						>
							{t("revertButton")}
						</Button>
					) : null}

					{loaded.snapshot.writable && board.editable ? (
						<Button
							data-kanban-save=""
							density="compact"
							disabled={!dirty || hasOpenForm || conflict !== null}
							hierarchy={dirty ? "primary" : "secondary"}
							onClick={() => void saveBoardNow()}
							pending={saving}
						>
							{t("saveButton")}
						</Button>
					) : null}
				</div>
			</header>

			<LoadingStatus label={loading ? t("loading") : undefined} />
			<ErrorLine text={actionError} />

			{!board.editable && board.unsupportedReason ? (
				<div className={styles.noticeBanner} data-kanban-unsupported-banner="" role="alert">
					<span>{board.unsupportedReason}</span>
				</div>
			) : null}

			{conflict ? (
				<div className={styles.noticeBanner} data-kanban-conflict="" role="alert">
					<span>{t("statusConflict")}</span>
					<div className={styles.noticeActions}>
						<ConfirmPopover
							act={t("reloadConfirmAct")}
							onConfirm={async () => handleReloadDisk()}
							text={t("reloadConfirmText")}
							title={t("reloadConfirmTitle")}
							trigger={
								<Button data-kanban-reload-disk="" density="compact" hierarchy="secondary">
									{t("reloadDiskButton")}
								</Button>
							}
						/>
					</div>
				</div>
			) : null}

			{viewMode === "source" ? (
				<div className={styles.sourceContainer} data-kanban-source-view="">
					<RowNote>{t("sourceReadOnlyNote")}</RowNote>
					<pre className={styles.sourcePre} data-kanban-source="" data-selectable="">
						{serializedDraft}
					</pre>
				</div>
			) : (
				<div className={styles.boardViewport} data-kanban-viewport="">
					{board.lanes.length === 0 && !addingLane ? (
						<EmptyState.Root data-kanban-empty-board="">
							<EmptyState.Body>
								<EmptyState.Copy>
									<EmptyState.Description>{t("emptyBoard")}</EmptyState.Description>
								</EmptyState.Copy>
							</EmptyState.Body>
						</EmptyState.Root>
					) : (
						<div className={styles.lanesScroller} data-kanban-lanes="">
							{board.lanes.map((lane, laneIndex) => (
								<KanbanLaneColumn
									addingCardDraft={addingCard?.laneId === lane.id ? addingCard.draft : undefined}
									board={board}
									canEdit={canEdit}
									confirmDeleteOpen={confirmDeleteLaneId === lane.id}
									dragStateRef={dragStateRef}
									editingCard={editingCard}
									key={lane.id}
									lane={lane}
									laneIndex={laneIndex}
									onApplyEditCard={(cardId) => {
										if (editingCard?.draft.trim()) {
											applyBoardMutation(updateCardTitle(board, lane.id, cardId, editingCard.draft));
										}
										setEditingCard(null);
										pendingFocusCardRef.current = cardId;
									}}
									onApplyRename={() => {
										if (renamingLane?.draft.trim()) {
											applyBoardMutation(renameLane(board, lane.id, renamingLane.draft));
										}
										setRenamingLane(null);
									}}
									onArchiveCard={(cardId, cardIndex) => {
										focusAdjacentAfterCardRemoval(lane, cardIndex);
										setShowArchive(true);
										applyBoardMutation(archiveCard(board, lane.id, cardId));
									}}
									onBoardLink={(linkTarget) => void handleFollowBoardLink(linkTarget)}
									onCancelAddCard={() => setAddingCard(null)}
									onCancelEditCard={() => setEditingCard(null)}
									onCancelRename={() => setRenamingLane(null)}
									onChangeAddCard={(next) => setAddingCard({ laneId: lane.id, draft: next })}
									onChangeEditCard={(cardId, next) => setEditingCard({ laneId: lane.id, cardId, draft: next })}
									onChangeRename={(next) => setRenamingLane({ laneId: lane.id, draft: next })}
									onConfirmAddCard={() => {
										if (!addingCard?.draft.trim()) return;
										const res = addCard(board, lane.id, addingCard.draft);
										applyBoardMutation(res.board);
										setAddingCard(null);
										if (res.cardId) {
											setSelectedCard({ laneId: lane.id, cardId: res.cardId });
											pendingFocusCardRef.current = res.cardId;
										}
									}}
									onConfirmDeleteLane={() => {
										setConfirmDeleteLaneId(null);
										applyBoardMutation(deleteLane(board, lane.id));
									}}
									onDeleteCard={(cardId, cardIndex) => {
										focusAdjacentAfterCardRemoval(lane, cardIndex);
										if (selectedCard?.cardId === cardId) setSelectedCard(null);
										applyBoardMutation(deleteCard(board, lane.id, cardId));
									}}
									onMoveCard={(fromLaneId, cardId, toLaneId, toIndex, keepFocus) => {
										if (keepFocus) {
											pendingFocusCardRef.current = cardId;
										}
										setSelectedCard({ laneId: toLaneId, cardId });
										applyBoardMutation(
											moveCard(board, {
												cardId,
												fromLaneId,
												toLaneId,
												...(toIndex !== undefined ? { toIndex } : {}),
											}),
										);
									}}
									onMoveLane={(toIndex) => applyBoardMutation(moveLane(board, lane.id, toIndex))}
									onRequestDeleteLane={(requireConfirm) => {
										if (requireConfirm) {
											setConfirmDeleteLaneId(lane.id);
										} else {
											applyBoardMutation(deleteLane(board, lane.id));
										}
									}}
									onSelectCard={(cardId) => setSelectedCard({ laneId: lane.id, cardId })}
									onStartAddCard={() => {
										setActionError(undefined);
										setAddingCard({ laneId: lane.id, draft: "" });
									}}
									onStartEditCard={(card) => {
										setSelectedCard({ laneId: lane.id, cardId: card.id });
										setEditingCard({ laneId: lane.id, cardId: card.id, draft: card.title });
									}}
									onStartRename={() => setRenamingLane({ laneId: lane.id, draft: lane.title })}
									onToggleCard={(cardId) => applyBoardMutation(toggleCardChecked(board, lane.id, cardId))}
									renamingDraft={renamingLane?.laneId === lane.id ? renamingLane.draft : undefined}
									selectedCard={selectedCard}
								/>
							))}

							{addingLane && canEdit ? (
								<form
									className={`${styles.addLaneCard} ${styles.inlineForm}`}
									data-kanban-add-lane-form=""
									onSubmit={(event) => {
										event.preventDefault();
										if (!addingLane.draft.trim()) return;
										applyBoardMutation(addLane(board, addingLane.draft));
										setAddingLane(null);
									}}
								>
									<Field.Root>
										<Field.Label>{t("laneTitleLabel")}</Field.Label>
										<Input
											data-kanban-new-lane-input=""
											onKeyDown={(event) => {
												if (event.key === "Escape") {
													event.preventDefault();
													event.stopPropagation();
													setAddingLane(null);
												}
											}}
											onValueChange={(next) => setAddingLane({ draft: next })}
											placeholder={t("laneTitlePlaceholder")}
											ref={addLaneInputRef}
											value={addingLane.draft}
										/>
									</Field.Root>
									<div className={styles.inlineFormActions}>
										<Button density="compact" disabled={!addingLane.draft.trim()} type="submit">
											{t("confirmAddLane")}
										</Button>
										<Button
											density="compact"
											hierarchy="secondary"
											onClick={() => setAddingLane(null)}
											type="button"
										>
											{t("cancelEdit")}
										</Button>
									</div>
								</form>
							) : null}
						</div>
					)}

					{board.archive.length > 0 ? (
						<section className={styles.archiveSection} data-kanban-archive="">
							<div className={styles.archiveHeader}>
								<h4 className={styles.archiveTitle}>
									<ArchiveIcon aria-hidden="true" size={14} />
									<span>{t("archiveHeading", board.archive.length)}</span>
								</h4>
								<Button
									data-kanban-archive-toggle=""
									density="compact"
									hierarchy="tertiary"
									onClick={() => setShowArchive((prev) => !prev)}
								>
									{showArchive ? t("hideArchive") : t("showArchive")}
								</Button>
							</div>
							{showArchive ? (
								<div className={styles.archiveList}>
									{board.archive.map((item) => {
										const summary = cardSummary(item.title);
										return (
											<div className={styles.archiveRow} data-kanban-archived-card={item.id} key={item.id}>
												<span className={styles.archiveCardLabel}>{summary}</span>
												{canEdit ? (
													<Button
														aria-label={t("restoreCardAria", summary)}
														density="compact"
														hierarchy="secondary"
														iconStart={<UnarchiveIcon />}
														onClick={() => applyBoardMutation(restoreArchivedCard(board, item.id))}
													>
														{t("restoreCardButton")}
													</Button>
												) : null}
											</div>
										);
									})}
								</div>
							) : null}
						</section>
					) : null}
				</div>
			)}
		</div>
	);
}

// Match existing open Kanban tabs by decoded `{ machine, path }`, never by tab title.
function kanbanTabs(tabs: SessionTabs, spot: KanbanSpot | undefined) {
	if (!spot) {
		return tabs.views
			.filter((view) => view.closable && view.pane === `side:${KanbanPane.part}`)
			.map((view) => view.pane);
	}
	const key = kanbanPaneKey(spot);
	return closableSidePaneIds(tabs.views, KanbanPane.part, (piece) => {
		const parsed = kanbanPaneRoute.parse(piece);
		return Boolean(parsed && kanbanPaneKey(parsed.value) === key);
	});
}

export function KanbanSidePane({ session, conversation, route }: SidePartProps<KanbanSpot | undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(KanbanService, {}, EMPTY_READ);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const tabs = useSessionTabs();
	const side = useSessionSide();
	const convLoc = useConversationLocation(session, conversation);
	const sessionMachine = convLoc.kind === "ready" ? (convLoc.chosen?.machine ?? undefined) : undefined;
	const sessionFolder = convLoc.kind === "ready" ? (convLoc.chosen?.folder ?? undefined) : undefined;

	const routeSpot = route.value;
	const routePath = routeSpot?.path;
	const routeMachine = routeSpot?.machine;
	const routeKey = kanbanPaneKey(routeSpot);

	const [pathInput, setPathInput] = useState(routePath ?? "");
	const [localSpot, setLocalSpot] = useState<KanbanSpot | undefined>(undefined);
	const [checkedSpot, setCheckedSpot] = useState<KanbanSpot | undefined>(undefined);
	const [loadErr, setLoadErr] = useState<string | undefined>(undefined);
	const [resolving, setResolving] = useState(false);

	const guardRef = useRef<(() => boolean) | undefined>(undefined);
	const replacingRef = useRef<{ from: PaneId; to: KanbanSpot } | null>(null);

	const onGuardChange = useCallback((next: (() => boolean) | undefined) => {
		guardRef.current = next;
	}, []);

	useEffect(() => {
		const move = replacingRef.current;
		if (!tabs || !move || tabs.shown === move.from) return;
		replacingRef.current = null;
		if (!guardRef.current && kanbanTabs(tabs, move.to).includes(tabs.shown)) {
			tabs.close([move.from]);
		}
	}, [tabs]);

	const activeSpot = localSpot ?? routeSpot;
	const effectiveMachine = activeSpot?.machine ?? sessionMachine;
	// Never pass a session folder that belongs to a different machine!
	const effectiveFolder =
		effectiveMachine !== undefined && effectiveMachine === sessionMachine ? sessionFolder : undefined;

	useEffect(() => {
		if (!routeKey) {
			setPathInput("");
		} else if (routePath) {
			setPathInput(routePath);
		}
		setLocalSpot(undefined);
		setLoadErr(undefined);
	}, [routeKey, routePath]);

	const resolvePath = useCallback(
		async (path: string, context: Context) => {
			if (!client) return undefined;
			if (!effectiveMachine) {
				setLoadErr(t("selectMachineFirst"));
				return undefined;
			}
			setLoadErr(undefined);
			try {
				const target = await client.resolveTarget(
					{
						workspace: session,
						machine: effectiveMachine,
						...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
						target: path,
					},
					context,
				);
				if (context.abortSignal?.aborted) return undefined;
				if (target.kind === "missing") {
					setLoadErr(t("missingBoard"));
					return undefined;
				}
				if (target.kind === "invalid") {
					setLoadErr(target.error);
					return undefined;
				}
				return {
					kind: target.kind === "directory" ? ("directory" as const) : ("file" as const),
					machine: target.machine,
					path: target.resolvedPath,
				};
			} catch (err) {
				if (!context.abortSignal?.aborted) {
					setLoadErr(errorMessage(err));
				}
				return undefined;
			}
		},
		[client, effectiveFolder, effectiveMachine, session, t],
	);

	// Verify restored and agent-opened route targets via the service to canonicalize before mounting.
	useEffect(() => {
		if (!client || !routePath || !routeMachine || localSpot) return;
		const controller = new AbortController();
		setResolving(true);
		setLoadErr(undefined);
		void client
			.resolveTarget(
				{
					workspace: session,
					machine: routeMachine,
					target: routePath,
				},
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			)
			.then(
				(res) => {
					if (controller.signal.aborted) return;
					setResolving(false);
					if (res.kind === "board") {
						setCheckedSpot({ machine: res.machine, path: res.resolvedPath });
					} else if (res.kind === "directory") {
						const dir = res.resolvedPath.endsWith("/") ? res.resolvedPath : `${res.resolvedPath}/`;
						setPathInput((curr) => (curr === routePath ? dir : curr));
					} else if (res.kind === "missing") {
						setLoadErr(t("missingBoard"));
					} else if (res.kind === "invalid") {
						setLoadErr(res.error);
					}
				},
				(err) => {
					if (controller.signal.aborted) return;
					setResolving(false);
					setLoadErr(errorMessage(err));
				},
			);
		return () => controller.abort();
	}, [client, localSpot, routeMachine, routePath, session, t]);

	const verifiedSpot =
		localSpot ??
		(checkedSpot && routeMachine && routePath && checkedSpot.machine === routeMachine ? checkedSpot : undefined);

	const replaceBoardInPane = useCallback(
		(path: string, machine = effectiveMachine) => {
			if (!machine) {
				setLoadErr(t("selectMachineFirst"));
				return;
			}
			if (guardRef.current?.()) return;
			const nextSpot: KanbanSpot = { machine, path };
			setLoadErr(undefined);
			setPathInput(path);

			if (!side || !tabs) {
				setLocalSpot(nextSpot);
				return;
			}
			const sources = kanbanTabs(tabs, routeSpot);
			const from = sources.length === 1 ? sources[0] : undefined;
			if (!from) return;
			if (kanbanPaneKey(routeSpot) === kanbanPaneKey(nextSpot)) {
				setCheckedSpot(nextSpot);
				return;
			}
			replacingRef.current = { from, to: nextSpot };
			const existing = kanbanTabs(tabs, nextSpot)[0];
			if (existing) tabs.show(existing);
			else route.replace(nextSpot);
		},
		[effectiveMachine, route, routeSpot, side, t, tabs],
	);

	// Following a board link opens (or focuses) a kept tab for the target board without replacing a dirty current board.
	const openLinkedBoard = useCallback(
		(spot: KanbanSpot) => {
			if (tabs) {
				const existing = kanbanTabs(tabs, spot)[0];
				if (existing) {
					tabs.show(existing);
					return;
				}
			}
			if (side) {
				side.open(KanbanPane, spot);
				return;
			}
			if (guardRef.current?.()) return;
			setPathInput(spot.path);
			setLocalSpot(spot);
		},
		[side, tabs],
	);

	if (hold.kind === "loading") {
		return (
			<div className={styles.pane} data-kanban-pane="loading">
				<LoadingStatus label={t("loading")} />
			</div>
		);
	}
	if (hold.kind === "unavailable") {
		return (
			<div className={styles.pane} data-kanban-pane="unavailable">
				<NotAvailable />
				<RowNote>{hold.why ?? t("unavailable")}</RowNote>
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane} data-kanban-pane="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	return (
		<section
			aria-label={t("paneTitle")}
			className={styles.pane}
			data-coding-session={session as SessionId}
			data-kanban-pane="ready"
		>
			<div className={styles.finderWrap}>
				<WorkspacePathFinder
					findFiles={effectiveMachine ? hold.held.plain.findFiles : undefined}
					folder={effectiveFolder}
					folderLabel={t("typeaheadFolder")}
					machine={effectiveMachine}
					noMatchesLabel={t("typeaheadNoMatches")}
					onChange={setPathInput}
					onOpenFile={replaceBoardInPane}
					openLabel={t("openFileButton")}
					placeholder={t("pathPlaceholder")}
					resolvePath={resolvePath}
					value={pathInput}
					workspace={session}
				/>
			</div>

			<ErrorLine text={loadErr} />
			<LoadingStatus label={resolving ? t("loading") : undefined} />

			{verifiedSpot ? (
				<KanbanBoardEditor
					client={hold.held.plain}
					closeKey={kanbanPaneKey(routeSpot ?? verifiedSpot)}
					folder={effectiveFolder}
					key={`${session}:${verifiedSpot.machine}:${verifiedSpot.path}`}
					onGuardChange={onGuardChange}
					onOpenBoard={openLinkedBoard}
					sendTarget={{ session, conversation }}
					target={verifiedSpot}
					workspace={session}
				/>
			) : (
				<EmptyState.Root data-kanban-empty-pane="">
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Description>
								{effectiveMachine ? t("emptyPane") : t("selectMachineFirst")}
							</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			)}
		</section>
	);
}
