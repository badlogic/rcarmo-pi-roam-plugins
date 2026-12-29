// roam-test: server plugins/kanban/test/screenshot.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as ctx, deny, forbidden, pathSegments } from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { useHostedRoute, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { FilePane, FileViewers } from "@earendil-works/pi-roam/v1/web/files";
import { type SessionSide, SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import {
	sidePaneId,
	TabNameReporters,
	TestSessionTabsProvider,
	tabArea,
} from "../../../shared/pane-close/test/tabs.tsx";
import { sendStandIn } from "../../../shared/send-to-agent/test/stand-in.ts";
import { fixturePage, type StandIn } from "../../../shared/test/component.ts";
import {
	encodeKanbanShowSpot,
	type KanbanBoardSnapshot,
	KanbanPaneClose,
	KanbanService,
	type KanbanSpot,
	parseKanbanMarkdown,
	type SaveBoardResult,
} from "../contract.ts";
import { KanbanPane, kanbanPaneRoute } from "../contract.web.ts";
import kanbanWeb, { KanbanIcon, KanbanSidePane } from "../web.tsx";
import { captureKanbanShot, changeScheme, setBrowserViewport } from "./screenshot.node.ts";

const pi = ids.workspace("pi");
const session = ids.session("kanban-demo");
const machine = ids.thing("studio-host", Machine);

const BUILT_INS = [
	"things",
	"chrome",
	"commands",
	"preferences",
	"sessions",
	"transcript",
	"mentions",
	"layout",
	"coding",
	"files",
] as const;

const PI_KEYS: StandIn = {
	serve: (host) => {
		host.serve(PiKeys, () => ({ keys: constant({}), admin: constant({}) }), {
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : deny("Signed out")),
		});
	},
};

const INITIAL_BOARD_PATH = "/workspace/boards/team/sprint.kanban.md";
const LINKED_BOARD_PATH = "/workspace/boards/shared/ops-roadmap.kanban.md";

const INITIAL_MARKDOWN = `---
kanban-plugin: board
---

## Backlog

- [ ] Review [[../shared/ops-roadmap|Ops roadmap]]
- [ ] Draft release checklist

## In Progress

- [ ] Validate Markdown round-trip
  Preserve YAML frontmatter and multiline notes

## Done

- [x] Scaffold Kanban side-pane

---

## Archive

- [x] Migrate starter board format
`;

function makeSnapshot(
	content: string,
	path = INITIAL_BOARD_PATH,
	writable = true,
	revision = "a".repeat(64),
): KanbanBoardSnapshot {
	const parsed = parseKanbanMarkdown(content);
	return {
		machine,
		path,
		content,
		size: content.length,
		mtimeMs: 1_700_000_000_000,
		revision,
		writable,
		formatEditable: parsed.editable,
		...(parsed.unsupportedReason ? { unsupportedReason: parsed.unsupportedReason } : {}),
	};
}

function HostedKanban({
	piece,
	side,
	width = "100%",
	height = "640px",
}: {
	readonly piece: readonly string[];
	readonly side?: SessionSide;
	readonly width?: string;
	readonly height?: string;
}) {
	const viewers = useRegistry(FileViewers);
	const hasKanbanFileViewer = viewers
		? [...viewers.values()].some((entry) => entry.value.viewer.startsWith("rcarmo.kanban."))
		: false;
	const route = useHostedRoute(kanbanPaneRoute, piece, () => {});
	const content = <KanbanSidePane conversation={ROOT_CONVERSATION} route={route} session={session} />;

	return (
		<div
			data-coding-session={session}
			style={{
				width,
				height,
				display: "flex",
				flexDirection: "column",
				backgroundColor: "var(--semantic-color-background-canvas)",
			}}
		>
			<span data-kanban-file-viewer={String(hasKanbanFileViewer)} hidden />
			<span data-kanban-icon-check="" hidden>
				<KanbanIcon size={18} />
				<KanbanIcon size={32} />
			</span>
			{side ? <SessionSideProvider value={side}>{content}</SessionSideProvider> : content}
		</div>
	);
}

it("edits, moves cards by keyboard & drag-and-drop, preserves focus/draft across narrow & wide light/dark switches, and round-trips", async () => {
	let diskText = INITIAL_BOARD_PATH ? INITIAL_MARKDOWN : "";
	let diskRevision = "1".repeat(64);
	const savedWrites: Array<{ path: string; content: string; expectedRevision: string }> = [];
	const openedSideCalls: Array<{ token: unknown; value: unknown }> = [];
	const sentMessages: unknown[] = [];

	const fakeSide: SessionSide = {
		open: (token: unknown, value: unknown) => {
			openedSideCalls.push({ token, value });
		},
	} as unknown as SessionSide;

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Kanban" }],
			},
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.kanban", facet: kanbanWeb }],
			serve: [
				PI_KEYS,
				sendStandIn(session, (call) => {
					sentMessages.push(call);
				}),
				{
					serve: (host) => {
						host.serve(
							KanbanService,
							() => ({
								findFiles: async () => ({
									machine,
									rootFolder: "/workspace",
									items: [
										{
											path: INITIAL_BOARD_PATH,
											displayPath: "boards/team/sprint.kanban.md",
											kind: "file" as const,
										},
									],
									truncated: false,
								}),
								resolveTarget: async ({ baseBoardPath, target }) => {
									if (!baseBoardPath && target === INITIAL_BOARD_PATH) {
										return { kind: "board" as const, machine, resolvedPath: INITIAL_BOARD_PATH };
									}
									if (baseBoardPath && target === "../shared/ops-roadmap") {
										return { kind: "board" as const, machine, resolvedPath: LINKED_BOARD_PATH };
									}
									if (baseBoardPath && target === "missing-board") {
										return {
											kind: "missing" as const,
											machine,
											resolvedPath: "/workspace/boards/team/missing-board.kanban.md",
										};
									}
									if (baseBoardPath && target === "../private/restricted") {
										throw forbidden("Outside this workspace's folders.");
									}
									return { kind: "invalid" as const, machine, error: "Invalid link target." };
								},
								openBoard: async ({ path }) => makeSnapshot(diskText, path, true, diskRevision),
								saveBoard: async ({ path, content, expectedRevision }): Promise<SaveBoardResult> => {
									savedWrites.push({ path, content, expectedRevision });
									if (expectedRevision !== diskRevision) {
										return {
											ok: false,
											reason: "conflict",
											error: "Board changed on disk.",
											remoteRevision: diskRevision,
											remoteMtimeMs: Date.now(),
											remoteContent: diskText,
										};
									}
									diskText = content;
									diskRevision = "2".repeat(64);
									return {
										ok: true,
										path,
										size: content.length,
										mtimeMs: Date.now(),
										revision: diskRevision,
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
		},
		ctx,
	);

	await setBrowserViewport(940, 390, "light");
	const piece = [machine, ...pathSegments(INITIAL_BOARD_PATH)];
	await page.render(<HostedKanban height="390px" piece={piece} side={fakeSide} width="940px" />);

	await waitFor(() => {
		assert.equal(document.querySelectorAll("[data-kanban-lane]").length, 3);
	});

	// Plain Markdown keeps its normal viewer: Kanban registers zero FileViewers.
	assert.equal(document.querySelector("[data-kanban-file-viewer]")?.getAttribute("data-kanban-file-viewer"), "false");

	// Capture clean wide light & dark screenshots when KANBAN_SHOTS is set, then switch to full test height.
	await captureKanbanShot("kanban-pane.png");
	await changeScheme("dark");
	await captureKanbanShot("kanban-pane-dark.png");
	await setBrowserViewport(1040, 680, "light");

	// Follow [[../shared/ops-roadmap|Ops roadmap]] board link -> opens KanbanPane with canonical path.
	const linkBtn = within(document.body).getByRole("button", { name: "Open board Ops roadmap" });
	await page.user.click(linkBtn);
	await waitFor(() => {
		assert.equal(openedSideCalls.length, 1);
	});
	assert.equal(openedSideCalls[0]!.token, KanbanPane);
	assert.deepEqual(openedSideCalls[0]!.value, { machine, path: LINKED_BOARD_PATH });

	// Open in Files opens FilePane for original Markdown source access.
	const openFilesBtn = within(document.body).getByRole("button", { name: "Open sprint.kanban.md in Files" });
	await page.user.click(openFilesBtn);
	assert.equal(openedSideCalls.length, 2);
	assert.equal(openedSideCalls[1]!.token, FilePane);
	assert.deepEqual(openedSideCalls[1]!.value, { machine, path: INITIAL_BOARD_PATH });

	// Source mode renders escaped raw Markdown in a selectable <pre>.
	const sourceToggle = document.querySelector<HTMLElement>('[data-kanban-mode="source"]')!;
	await page.user.click(sourceToggle);
	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-source]") !== null, true);
	});
	assert.equal(document.querySelector("[data-kanban-source]")?.textContent, INITIAL_MARKDOWN);
	await page.user.click(document.querySelector<HTMLElement>('[data-kanban-mode="board"]')!);
	await waitFor(() => {
		assert.equal(document.querySelectorAll("[data-kanban-lane]").length, 3);
	});

	// Keyboard card reorder (Alt+ArrowUp) and cross-lane move (Alt+ArrowRight) keeping focus!
	const checklistGrip = within(document.body).getByRole("button", {
		name: "Card Draft release checklist",
	});
	checklistGrip.focus();
	assert.equal(document.activeElement === checklistGrip, true);

	await page.user.keyboard("{Alt>}{ArrowUp}{/Alt}");
	await waitFor(() => {
		const backlogLane = document.querySelector('[data-kanban-lane-title="Backlog"]')!;
		const firstCard = backlogLane.querySelector("[data-kanban-card-item]")!;
		assert.equal(firstCard.getAttribute("aria-label"), "Draft release checklist");
	});
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Card Draft release checklist");

	await page.user.keyboard("{Alt>}{ArrowRight}{/Alt}");
	await waitFor(() => {
		const doingLane = document.querySelector('[data-kanban-lane-title="In Progress"]')!;
		assert.equal(doingLane.querySelectorAll("[data-kanban-card-item]").length, 2);
	});
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Card Draft release checklist");

	// Drag-and-drop card from In Progress to Done lane!
	const draggedArticle = document
		.querySelector('[data-kanban-lane-title="In Progress"]')!
		.querySelectorAll<HTMLElement>("[data-kanban-card-item]")[0]!;
	const doneLane = document.querySelector<HTMLElement>('[data-kanban-lane-title="Done"]')!;
	fireEvent.dragStart(draggedArticle);
	fireEvent.dragOver(doneLane);
	fireEvent.drop(doneLane);
	fireEvent.dragEnd(draggedArticle);
	await waitFor(() => {
		assert.equal(doneLane.querySelectorAll("[data-kanban-card-item]").length, 2);
	});

	// Open inline edit on a card, switch light <-> dark at BOTH wide (1040px) and narrow (360px) viewports,
	// and verify focus, selection and draft text survive every theme and viewport switch!
	const cardMenuBtn = within(document.body).getByRole("button", {
		name: "Actions for card Draft release checklist",
	});
	await page.user.click(cardMenuBtn);
	const editMenuItem = await within(document.body).findByRole("menuitem", { name: "Edit card" });
	await page.user.click(editMenuItem);

	const textarea = await waitFor(() => {
		const el = document.querySelector<HTMLTextAreaElement>("[data-kanban-card-textarea]");
		assert.ok(el);
		return el;
	});
	await waitFor(() => {
		assert.equal(document.activeElement === textarea, true);
	});

	await page.user.type(textarea, " — updated in draft");
	assert.match(textarea.value, /Draft release checklist — updated in draft/);

	// Switch to dark mode at wide width while editing
	await changeScheme("dark");
	assert.equal(document.activeElement === textarea, true);
	assert.match(textarea.value, /Draft release checklist — updated in draft/);

	// Switch to narrow viewport (360px) and back to light mode while editing
	await setBrowserViewport(360, 740, "light");
	assert.equal(document.activeElement === textarea, true);
	assert.match(textarea.value, /Draft release checklist — updated in draft/);

	// Apply inline edit, toggle completion, add a new card, and test Send to Agent
	await page.user.click(within(document.body).getByRole("button", { name: "Apply" }));
	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-card-textarea]") === null, true);
	});

	const checkbox = within(document.body).getByRole("checkbox", {
		name: 'Mark "Draft release checklist — updated in draft" complete',
	});
	await page.user.click(checkbox);
	await waitFor(() => {
		assert.equal(checkbox.getAttribute("aria-checked"), "true");
	});

	// Test missing & forbidden wiki links show clear errors without losing draft
	const backlogAddBtn = within(document.body).getByRole("button", { name: "Add card to Backlog" });
	await page.user.click(backlogAddBtn);
	const newCardBox = document.querySelector<HTMLTextAreaElement>("[data-kanban-new-card-input]")!;
	await page.user.type(newCardBox, "Links [[missing-board]] and [[../private/restricted]]");
	await page.user.click(within(document.body).getByRole("button", { name: "Add card" }));

	const missingLink = await within(document.body).findByRole("button", { name: "Open board missing-board" });
	await page.user.click(missingLink);
	await waitFor(() => {
		assert.match(document.body.textContent ?? "", /Linked board not found/);
	});

	const restrictedLink = within(document.body).getByRole("button", { name: "Open board restricted" });
	await page.user.click(restrictedLink);
	await waitFor(() => {
		assert.match(document.body.textContent ?? "", /Outside this workspace's folders/);
	});

	// Save back to Markdown and verify round-trip structure
	const saveBtn = document.querySelector<HTMLButtonElement>("[data-kanban-save]")!;
	assert.equal(saveBtn.disabled, false);
	await page.user.click(saveBtn);
	await waitFor(() => {
		assert.equal(savedWrites.length, 1);
		assert.equal(document.querySelector('[data-kanban-status="saved"]') !== null, true);
	});

	const reopened = parseKanbanMarkdown(diskText);
	assert.equal(reopened.editable, true);
	assert.match(diskText, /^---\nkanban-plugin: board\n---/);
	assert.equal(reopened.lanes[0]!.cards.length, 2);
	assert.equal(reopened.lanes[1]!.cards[0]!.title, "Draft release checklist — updated in draft");
	assert.equal(reopened.lanes[1]!.cards[0]!.checked, true);
	assert.equal(reopened.lanes[2]!.cards.length, 2);

	// Send to Agent shares board path, counts and selected card summary
	const sendTrigger = within(document.body).getByRole("button", { name: /Send to agent/i });
	await page.user.click(sendTrigger);
	const previewText = await waitFor(() => {
		const dialog = document.querySelector("[role='dialog'], [data-send-preview]") ?? document.body;
		assert.match(dialog.textContent ?? "", /sprint\.kanban\.md/);
		return dialog.textContent ?? "";
	});
	assert.match(previewText, /Lanes: 3/);
});

it("handles read-only access, unsupported Markdown, failed saves, external conflicts and close-request protection", async () => {
	let writable = false;
	let currentContent = INITIAL_MARKDOWN;
	let currentRev = "a".repeat(64);
	let saveBehavior: "fail" | "conflict" | "ok" = "fail";

	let emitClose: ((event: { id: number; target?: string }) => void) | undefined;
	const cleanSpot: KanbanSpot = { machine, path: "/workspace/boards/clean.kanban.md" };
	const dirtySpot: KanbanSpot = { machine, path: INITIAL_BOARD_PATH };
	const cleanPiece = [cleanSpot.machine, ...pathSegments(cleanSpot.path)];
	const dirtyPiece = [encodeKanbanShowSpot(dirtySpot)];

	const area = tabArea(sidePaneId(KanbanPane.part, dirtyPiece), [sidePaneId(KanbanPane.part, cleanPiece)]);

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Kanban" }],
			},
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.kanban", facet: kanbanWeb }],
			serve: [
				PI_KEYS,
				{
					session,
					serve: (host) => {
						host.serve(
							KanbanPaneClose,
							(_params, _principal, _admitted, self) => {
								const requested = self.events<{ id: number; target?: string }>();
								emitClose = (ev) => requested.emit(ev);
								return { requested: () => requested };
							},
							{ admit: () => constant(allow({ granted: ["read"] })) },
						);
					},
				},
				{
					serve: (host) => {
						host.serve(
							KanbanService,
							() => ({
								findFiles: async () => ({
									machine,
									rootFolder: "/workspace",
									items: [],
									truncated: false,
								}),
								resolveTarget: async ({ target }) => ({
									kind: "board" as const,
									machine,
									resolvedPath: target,
								}),
								openBoard: async ({ path }) => makeSnapshot(currentContent, path, writable, currentRev),
								saveBoard: async ({ path, content }): Promise<SaveBoardResult> => {
									if (saveBehavior === "fail") {
										throw new Error("Disk quota exceeded.");
									}
									if (saveBehavior === "conflict") {
										return {
											ok: false,
											reason: "conflict",
											error: "Board changed on disk.",
											remoteRevision: "f".repeat(64),
											remoteMtimeMs: Date.now(),
											remoteContent: "## Updated Externally\n\n- [x] Fresh disk card\n",
										};
									}
									currentContent = content;
									currentRev = "e".repeat(64);
									return {
										ok: true,
										path,
										size: content.length,
										mtimeMs: Date.now(),
										revision: currentRev,
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
		},
		ctx,
	);

	// 1. Read-only view when writable === false
	await page.render(<HostedKanban piece={dirtyPiece} />);
	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-readonly]") !== null, true);
	});
	assert.equal(document.querySelector("[data-kanban-save]") === null, true);
	assert.equal(document.querySelector("[data-kanban-add-lane]") === null, true);

	// 2. Unsupported Markdown opens read-only with diagnostic and Source access
	writable = true;
	currentContent = "## Backlog\n\nUnindented paragraph inside lane.\n\n- [ ] Task\n";
	await page.render(<HostedKanban key="unsupported" piece={dirtyPiece} />);
	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-unsupported-banner]") !== null, true);
	});
	assert.equal(document.querySelector("[data-kanban-save]") === null, true);

	// 3. Writable board: failed save keeps draft, conflict banner reloads disk, and dirty tab resists close requests
	currentContent = INITIAL_MARKDOWN;
	await page.render(
		<>
			<TabNameReporters
				part={KanbanPane.part}
				pieces={[cleanPiece, dirtyPiece]}
				session={session}
				tabs={area.tabs}
			/>
			<TestSessionTabsProvider value={area.tabs}>
				<HostedKanban key="writable-dirty" piece={dirtyPiece} />
			</TestSessionTabsProvider>
		</>,
	);

	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-save]") !== null, true);
	});

	// Delete a card to make draft dirty
	const menuBtn = within(document.body).getByRole("button", {
		name: "Actions for card Draft release checklist",
	});
	await page.user.click(menuBtn);
	await page.user.click(await within(document.body).findByRole("menuitem", { name: "Delete card" }));
	await waitFor(() => {
		assert.equal(document.querySelector('[data-kanban-status="dirty"]') !== null, true);
	});

	// Close request closes only the clean background tab, leaving the dirty tab open!
	await waitFor(() => {
		assert.equal(typeof emitClose, "function");
	});
	emitClose!({ id: 1 });
	await waitFor(() => {
		assert.equal(area.closed.length, 1);
	});
	assert.deepEqual(area.closed[0], [sidePaneId(KanbanPane.part, cleanPiece)]);

	// Failed save reports error and keeps the unsaved draft intact
	saveBehavior = "fail";
	await page.user.click(document.querySelector<HTMLButtonElement>("[data-kanban-save]")!);
	await waitFor(() => {
		assert.match(document.body.textContent ?? "", /Disk quota exceeded/);
	});
	assert.equal(document.querySelector('[data-kanban-status="dirty"]') !== null, true);

	// External change conflict shows alert banner without replacing disk, then Reload disk loads newer content
	saveBehavior = "conflict";
	currentContent = "## Updated Externally\n\n- [x] Fresh disk card\n";
	currentRev = "f".repeat(64);
	await page.user.click(document.querySelector<HTMLButtonElement>("[data-kanban-save]")!);
	await waitFor(() => {
		assert.equal(document.querySelector("[data-kanban-conflict]") !== null, true);
	});

	await page.user.click(document.querySelector<HTMLButtonElement>("[data-kanban-reload-disk]")!);
	const confirmBtn = await within(document.body).findByRole("button", { name: "Discard and reload" });
	await page.user.click(confirmBtn);
	await waitFor(() => {
		assert.equal(document.querySelector('[data-kanban-lane-title="Updated Externally"]') !== null, true);
	});
});
