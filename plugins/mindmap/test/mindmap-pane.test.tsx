// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as ctx,
	deny,
	type FolderPath,
	forbidden,
	invalid,
	pathSegments,
} from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, PHONE, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { useHostedRoute } from "@earendil-works/pi-roam/v1/web";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type SessionSide, SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor } from "@testing-library/dom";
import { assertCloseReporters, CloseReady } from "../../../shared/pane-close/test/close-request.tsx";
import {
	sidePaneId,
	TabNameReporters,
	TestSessionTabsProvider,
	tabArea,
} from "../../../shared/pane-close/test/tabs.tsx";
import { fixturePage, type StandIn, standIn, standInValue } from "../../../shared/test/component.ts";
import {
	MindmapPaneClose,
	type MindmapPaneCloseEvent,
	type MindmapSaveResult,
	MindmapService,
	parseMindmapYaml,
} from "../contract.ts";
import { MindmapPane, mindmapPaneRoute } from "../contract.web.ts";
import mindmapWeb, { MindmapIcon, MindmapSidePane } from "../web.tsx";

const pi = ids.workspace("pi");
const session = ids.session("mindmap-session");
const machine = ids.thing("dev-machine", Machine);
const otherMachine = ids.thing("other-machine", Machine);
const agentThing = ids.thing("session-agent", AgentKind);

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

function makeRev(seed: number): string {
	return seed.toString(16).padStart(64, "a");
}

function HostedMindmapPane({
	piece,
	onPieceChange = () => {},
}: {
	readonly piece: readonly string[];
	readonly onPieceChange?: (next: readonly string[]) => void;
}) {
	const route = useHostedRoute(mindmapPaneRoute, piece, onPieceChange);
	return (
		<div style={{ width: "100%", height: "640px", display: "flex" }}>
			<MindmapSidePane conversation={ROOT_CONVERSATION} route={route} session={session} />
		</div>
	);
}

it("edits nodes and cross-links by keyboard and pointer, escapes raw HTML, switches 4 layouts, shares snapshots, and exports SVG & PNG", async () => {
	const mapPath = "/workspace/architecture.mindmap.yaml";
	let diskYaml = [
		"version: 1",
		"layout: horizontal-tree",
		"root:",
		"  id: root",
		'  text: "**Core** `api` <script>window.__mmXss=1</script><img src=x onerror=window.__mmXss=2>"',
		"  children:",
		"    - id: alpha",
		"      text: Alpha service",
		"      side: right",
		"      children:",
		"        - id: alpha-sub",
		"          text: Alpha worker",
		"    - id: beta",
		"      text: Beta store",
		"      side: left",
		"",
	].join("\n");
	let revCounter = 1;
	let currentRev = makeRev(revCounter);
	const savedWrites: { content: string; expectedRevision: string }[] = [];

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Mindmap" }],
			},
			serve: [
				PI_KEYS,
				{
					serve: (host) => {
						host.serve(
							MindmapService,
							() => ({
								findFiles: async () => ({
									machine,
									rootFolder: "/workspace",
									items: [
										{
											path: mapPath,
											displayPath: "architecture.mindmap.yaml",
											kind: "file" as const,
										},
									],
									truncated: false,
								}),
								resolveTarget: async ({ path }) => ({
									machine,
									resolvedPath: path.startsWith("/") ? path : `/workspace/${path}`,
									kind: "mindmap" as const,
								}),
								readFile: async ({ path }) => {
									const parsed = parseMindmapYaml(diskYaml);
									return {
										machine,
										path,
										content: diskYaml,
										size: diskYaml.length,
										mtimeMs: 1000,
										revision: currentRev,
										writable: true,
										valid: parsed.ok,
										diagnostics: parsed.ok ? [] : [...parsed.diagnostics],
									};
								},
								saveFile: async ({ content, expectedRevision }) => {
									savedWrites.push({ content, expectedRevision });
									diskYaml = content;
									revCounter += 1;
									currentRev = makeRev(revCounter);
									return {
										ok: true as const,
										path: mapPath,
										size: content.length,
										mtimeMs: 2000 + revCounter,
										revision: currentRev,
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.mindmap", facet: mindmapWeb }],
		},
		ctx,
	);

	try {
		await page.behavior.setViewport(DESKTOP, "light");
		const piece = [machine, ...pathSegments(mapPath)];
		page.render(
			<>
				<MindmapIcon aria-label="Mindmap icon" size={20} />
				<HostedMindmapPane piece={piece} />
			</>,
		);

		await waitFor(() => {
			assert.ok(document.querySelector('[data-node-id="root"]'));
		});

		// Opening the file makes zero writes, renders Markdown formatting, and never executes raw HTML
		assert.equal(savedWrites.length, 0);
		const rootCard = document.querySelector<HTMLElement>('[data-node-id="root"]')!;
		assert.ok(rootCard.querySelector("strong"));
		assert.ok(rootCard.querySelector("code"));
		assert.equal((window as unknown as { __mmXss?: number }).__mmXss, undefined);
		assert.ok(!rootCard.querySelector("script"));
		assert.ok(!rootCard.querySelector("img"));

		// Keyboard navigation & editing: focus root -> Tab adds child -> F2 edits -> Enter saves -> Undo/Redo
		rootCard.focus();
		fireEvent.keyDown(rootCard, { key: "Tab" });
		await waitFor(() => {
			assert.equal(document.querySelectorAll('[role="treeitem"]').length, 5);
		});

		const activeCreated = document.activeElement as HTMLElement;
		assert.equal(activeCreated?.getAttribute("role"), "treeitem");
		const createdId = activeCreated.getAttribute("data-node-id")!;

		fireEvent.keyDown(activeCreated, { key: "F2" });
		const editor = await waitFor(() => {
			const el = document.querySelector<HTMLTextAreaElement>(`[data-node-editor="${createdId}"]`);
			assert.ok(el);
			return el;
		});
		fireEvent.change(editor, { target: { value: "Gamma queue" } });
		fireEvent.keyDown(editor, { key: "Enter" });

		await waitFor(() => {
			assert.ok(savedWrites.some((w) => w.content.includes("Gamma queue")));
		});
		// Focus returns to the edited node treeitem
		assert.equal(document.activeElement?.getAttribute("data-node-id"), createdId);

		// Undo & Redo via keyboard
		const nodeAfterEdit = document.querySelector<HTMLElement>(`[data-node-id="${createdId}"]`)!;
		fireEvent.keyDown(nodeAfterEdit, { key: "z", ctrlKey: true });
		await waitFor(() => {
			assert.equal(document.body.textContent?.includes("Gamma queue"), false);
		});
		fireEvent.keyDown(document.querySelector<HTMLElement>(`[data-node-id="${createdId}"]`)!, {
			key: "z",
			ctrlKey: true,
			shiftKey: true,
		});
		await waitFor(() => {
			assert.equal(document.body.textContent?.includes("Gamma queue"), true);
		});

		// Keyboard-accessible reparenting via Move to… Popover (excludes descendants to prevent cycles)
		const alphaCard = document.querySelector<HTMLElement>('[data-node-id="alpha"]')!;
		alphaCard.focus();
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-move-trigger]")!);
		await waitFor(() => {
			assert.ok(document.querySelector('[data-mindmap-move-option="beta"]'));
		});
		// `alpha-sub` is a descendant of `alpha`, so it must NOT appear as a valid reparent target
		assert.ok(!document.querySelector('[data-mindmap-move-option="alpha-sub"]'));
		fireEvent.click(document.querySelector<HTMLElement>('[data-mindmap-move-option="beta"]')!);
		await waitFor(() => {
			const parsed = parseMindmapYaml(diskYaml);
			assert.equal(parsed.ok, true);
			if (parsed.ok) {
				const beta = parsed.document.root.children.find((c) => c.id === "beta");
				assert.equal(
					beta?.children.some((c) => c.id === "alpha"),
					true,
				);
			}
		});

		// Pointer drag cycle attempt: dragging `beta` onto its descendant `alpha-sub` leaves hierarchy unchanged
		const betaEl = document.querySelector<HTMLElement>('[data-node-id="beta"]')!;
		const alphaSubEl = document.querySelector<HTMLElement>('[data-node-id="alpha-sub"]')!;
		const betaBox = betaEl.getBoundingClientRect();
		const subBox = alphaSubEl.getBoundingClientRect();
		fireEvent.pointerDown(betaEl, {
			button: 0,
			pointerId: 11,
			clientX: betaBox.left + betaBox.width / 2,
			clientY: betaBox.top + betaBox.height / 2,
		});
		fireEvent.pointerMove(window, {
			pointerId: 11,
			clientX: subBox.left + subBox.width / 2,
			clientY: subBox.top + subBox.height / 2,
		});
		fireEvent.pointerUp(window, {
			pointerId: 11,
			clientX: subBox.left + subBox.width / 2,
			clientY: subBox.top + subBox.height / 2,
		});
		const afterCycleDrag = parseMindmapYaml(diskYaml);
		assert.equal(afterCycleDrag.ok, true);
		if (afterCycleDrag.ok) {
			assert.equal(
				afterCycleDrag.document.root.children.some((c) => c.id === "beta"),
				true,
			);
		}

		// Cross-reference via Ctrl+drag AND label via Links Popover
		const freshBetaBox = document.querySelector<HTMLElement>('[data-node-id="beta"]')!.getBoundingClientRect();
		const gammaEl = document.querySelector<HTMLElement>(`[data-node-id="${createdId}"]`)!;
		const gammaBox = gammaEl.getBoundingClientRect();
		fireEvent.pointerDown(document.querySelector<HTMLElement>('[data-node-id="beta"]')!, {
			button: 0,
			ctrlKey: true,
			pointerId: 12,
			clientX: freshBetaBox.left + freshBetaBox.width / 2,
			clientY: freshBetaBox.top + freshBetaBox.height / 2,
		});
		fireEvent.pointerMove(window, {
			pointerId: 12,
			clientX: gammaBox.left + gammaBox.width / 2,
			clientY: gammaBox.top + gammaBox.height / 2,
		});
		fireEvent.pointerUp(window, {
			pointerId: 12,
			clientX: gammaBox.left + gammaBox.width / 2,
			clientY: gammaBox.top + gammaBox.height / 2,
		});
		await waitFor(() => {
			assert.equal(document.querySelectorAll("[data-crosslink]").length, 1);
		});

		// Switch across all 4 layouts & verify zoom/fit never alters saved node hierarchy
		for (const mode of ["vertical-tree", "radial", "force-directed", "horizontal-tree"] as const) {
			fireEvent.click(document.querySelector<HTMLElement>(`[data-mindmap-layout-option="${mode}"]`)!);
			await waitFor(() => {
				assert.equal(document.querySelector("[data-mindmap-editor]")?.getAttribute("data-mindmap-layout"), mode);
			});
		}

		const writesBeforeZoom = savedWrites.length;
		const zoomBefore = document.querySelector("[data-mindmap-zoom]")?.textContent;
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-zoom-in]")!);
		await waitFor(() => {
			const zoomAfter = document.querySelector("[data-mindmap-zoom]")?.textContent;
			assert.notEqual(zoomAfter, zoomBefore);
		});
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-zoom-fit]")!);
		assert.equal(savedWrites.length, writesBeforeZoom);

		// Export SVG and Export PNG in real Chromium
		const capturedBlobs: { download: string; blob: Blob }[] = [];
		const origCreateObjectURL = URL.createObjectURL.bind(URL);
		const blobByUrl = new Map<string, Blob>();
		URL.createObjectURL = (obj: Blob | MediaSource) => {
			const url = origCreateObjectURL(obj);
			if (obj instanceof Blob) blobByUrl.set(url, obj);
			return url;
		};
		const origAnchorClick = HTMLAnchorElement.prototype.click;
		HTMLAnchorElement.prototype.click = function () {
			const b = blobByUrl.get(this.href);
			if (b) capturedBlobs.push({ download: this.download, blob: b });
		};

		try {
			fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-export-trigger]")!);
			const svgBtn = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mindmap-export-svg]");
				assert.ok(el);
				return el;
			});
			fireEvent.click(svgBtn);
			await waitFor(() => assert.equal(capturedBlobs.length, 1));
			assert.equal(capturedBlobs[0]!.download, "architecture-mindmap.svg");
			const svgText = await capturedBlobs[0]!.blob.text();
			assert.ok(svgText.startsWith("<svg "));
			assert.ok(svgText.includes("Gamma queue"));
			assert.ok(svgText.includes("data-crosslink="));

			fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-export-trigger]")!);
			const pngBtn = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mindmap-export-png]");
				assert.ok(el);
				return el;
			});
			fireEvent.click(pngBtn);
			await waitFor(() => assert.equal(capturedBlobs.length, 2));
			assert.equal(capturedBlobs[1]!.download, "architecture-mindmap.png");
			const pngBytes = new Uint8Array(await capturedBlobs[1]!.blob.arrayBuffer());
			assert.deepEqual([...pngBytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			HTMLAnchorElement.prototype.click = origAnchorClick;
		}

		assert.equal(page.errors.length, 0);
	} finally {
		await page.close(ctx);
	}
});

it("preserves zoom, selection, active draft, and keyboard focus across narrow/wide viewports and live light/dark switches", async () => {
	const mapPath = "/workspace/theme.mindmap.yml";
	const yaml = "title: Theme Map\nchildren:\n  - title: First branch\n  - title: Second branch\n";

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Theme test" }],
			},
			serve: [
				PI_KEYS,
				{
					serve: (host) => {
						host.serve(
							MindmapService,
							() => ({
								findFiles: async () => ({
									machine,
									rootFolder: "/workspace",
									items: [],
									truncated: false,
								}),
								resolveTarget: async ({ path }) => ({
									machine,
									resolvedPath: path,
									kind: "mindmap" as const,
								}),
								readFile: async ({ path }) => ({
									machine,
									path,
									content: yaml,
									size: yaml.length,
									mtimeMs: 1000,
									revision: makeRev(1),
									writable: true,
									valid: true,
									diagnostics: [],
								}),
								saveFile: async ({ path, content }) => ({
									ok: true as const,
									path,
									size: content.length,
									mtimeMs: 2000,
									revision: makeRev(2),
								}),
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.mindmap", facet: mindmapWeb }],
		},
		ctx,
	);

	try {
		await page.behavior.setViewport(DESKTOP, "light");
		page.render(<HostedMindmapPane piece={[machine, ...pathSegments(mapPath)]} />);

		const branch = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-node-id="node-1"]');
			assert.ok(el);
			return el;
		});

		const readCanvasBrightness = () => {
			const viewport = document.querySelector<HTMLElement>("[data-mindmap-viewport]")!;
			const bg = getComputedStyle(viewport).backgroundColor;
			const nums = bg.match(/\d+/g)?.map(Number) ?? [128, 128, 128];
			return (nums[0]! + nums[1]! + nums[2]!) / 3;
		};

		assert.equal(document.querySelector("[data-mindmap-editor]")?.getAttribute("data-mindmap-scheme"), "light");
		const lightShade = readCanvasBrightness();
		assert.ok(lightShade > 180, `Expected light canvas shade > 180, got ${lightShade}`);

		// Zoom in, select node-1, enter inline editing, and type an unsaved draft
		const initialZoom = document.querySelector("[data-mindmap-zoom]")?.textContent;
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-zoom-in]")!);
		const zoomedLabel = await waitFor(() => {
			const current = document.querySelector("[data-mindmap-zoom]")?.textContent;
			assert.ok(current && current !== initialZoom);
			return current;
		});

		branch.focus();
		fireEvent.keyDown(branch, { key: "F2" });
		const textarea = await waitFor(() => {
			const el = document.querySelector<HTMLTextAreaElement>('[data-node-editor="node-1"]');
			assert.ok(el);
			return el;
		});
		fireEvent.change(textarea, { target: { value: "Draft preserved across live scheme switch" } });
		textarea.focus();
		assert.equal(document.activeElement === textarea, true);

		// Switch live to PHONE (390px narrow) + DARK scheme!
		await page.behavior.setViewport(PHONE, "dark");
		await waitFor(() => {
			assert.equal(document.querySelector("[data-mindmap-editor]")?.getAttribute("data-mindmap-scheme"), "dark");
		});

		const darkShade = readCanvasBrightness();
		assert.ok(darkShade < 80, `Expected dark canvas shade < 80, got ${darkShade}`);
		assert.equal(document.querySelector("[data-mindmap-zoom]")?.textContent, zoomedLabel);
		assert.equal(document.querySelector('[data-node-id="node-1"]')?.getAttribute("aria-selected"), "true");
		assert.equal(textarea.value, "Draft preserved across live scheme switch");
		assert.equal(document.activeElement === textarea, true);

		// Check narrow toolbar fits within the 390px pane without overflowing off-screen
		const paneBox = document.querySelector<HTMLElement>('[data-mindmap-pane="ready"]')!.getBoundingClientRect();
		const toolbarBox = document.querySelector<HTMLElement>('[role="toolbar"]')!.getBoundingClientRect();
		assert.ok(toolbarBox.right <= paneBox.right + 1);

		// Also verify explicit data-color-scheme attribute override back to light
		document.documentElement.setAttribute("data-color-scheme", "light");
		await waitFor(() => {
			assert.equal(document.querySelector("[data-mindmap-editor]")?.getAttribute("data-mindmap-scheme"), "light");
		});
		assert.equal(document.activeElement === textarea, true);
		assert.equal(textarea.value, "Draft preserved across live scheme switch");
		document.documentElement.removeAttribute("data-color-scheme");
		assert.equal(page.errors.length, 0);
	} finally {
		await page.close(ctx);
	}
});

it("closes only matching, closable Mindmap tabs across areas and sessions with event deduplication", async ({
	mock,
}) => {
	await assertCloseReporters<MindmapPaneCloseEvent>({
		contract: MindmapPaneClose,
		facet: mindmapWeb,
		part: MindmapPane.part,
		dedup: { mock, nextId: { id: 2 } },
		serve: (host, setEmit) => {
			host.serve(
				MindmapPaneClose,
				(_params, _principal, _admitted, self) => {
					const requested = self.events<MindmapPaneCloseEvent>();
					setEmit((val) => requested.emit(val));
					return { requested: () => requested };
				},
				{ admit: () => constant(allow({ granted: ["read"] })) },
			);
		},
		request: { id: 1 },
	});
});

it("handles diagnostics, plain YAML fallback, repeated opens, read-only files, conflicts, refused saves, and machine+path pane-close protection", async () => {
	let mode: "malformed" | "readonly" | "conflict" | "refused" = "malformed";
	let diskText = "title: Bad\nchildren:\n  - [unclosed\n";
	let saveCalls = 0;
	const openedSideCalls: { token: unknown; value: unknown }[] = [];

	const fakeSide: SessionSide = {
		open(token: unknown, value?: unknown) {
			openedSideCalls.push({ token, value });
		},
	} as unknown as SessionSide;

	let emitClose: ((ev: MindmapPaneCloseEvent) => void) | undefined;

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Conflict test" }],
			},
			serve: [
				PI_KEYS,
				{
					session,
					serve: (host) => {
						host.serve(
							MindmapPaneClose,
							(_params, _principal, _admitted, self) => {
								const requested = self.events<MindmapPaneCloseEvent>();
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
							MindmapService,
							() => ({
								findFiles: async () => ({
									machine,
									rootFolder: "/workspace",
									items: [],
									truncated: false,
								}),
								resolveTarget: async ({ path }) => {
									const full = path.startsWith("/") ? path : `/workspace/${path}`;
									const isMm = /\.mindmap\.ya?ml$/i.test(full);
									return {
										machine,
										resolvedPath: full,
										kind: isMm ? ("mindmap" as const) : ("other-file" as const),
									};
								},
								readFile: async ({ path }) => {
									const parsed = parseMindmapYaml(diskText);
									return {
										machine,
										path,
										content: diskText,
										size: diskText.length,
										mtimeMs: 1000,
										revision: makeRev(1),
										writable: mode !== "readonly",
										valid: parsed.ok,
										diagnostics: parsed.ok ? [] : [...parsed.diagnostics],
									};
								},
								saveFile: async ({ path, content, expectedRevision }): Promise<MindmapSaveResult> => {
									saveCalls += 1;
									if (mode === "refused") {
										throw forbidden("Write permission revoked.");
									}
									if (mode === "conflict" && expectedRevision === makeRev(1)) {
										return {
											ok: false,
											conflict: true,
											reason: "stale",
											error: "Changed externally.",
											remoteContent: "title: External Disk\n",
											remoteMtimeMs: 3000,
											remoteRevision: makeRev(9),
										};
									}
									diskText = content;
									return {
										ok: true,
										path,
										size: content.length,
										mtimeMs: 4000,
										revision: makeRev(10),
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.mindmap", facet: mindmapWeb }],
		},
		ctx,
	);

	try {
		const mapPath = "/workspace/active.mindmap.yaml";
		const piece = [machine, ...pathSegments(mapPath)];

		// Malformed YAML: shows diagnostics + selectable raw source + Open in Files, zero saves
		page.render(
			<SessionSideProvider value={fakeSide}>
				<HostedMindmapPane piece={piece} />
			</SessionSideProvider>,
		);
		await waitFor(() => {
			assert.ok(document.querySelector("[data-mindmap-diagnostics]"));
		});
		assert.match(document.querySelector("[data-mindmap-raw-source]")?.textContent ?? "", /\[unclosed/);
		assert.equal(saveCalls, 0);

		const openFilesBtn = [...document.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Open in Files"),
		)!;
		fireEvent.click(openFilesBtn);
		assert.equal(openedSideCalls.length, 1);
		assert.equal(openedSideCalls[0]!.token, FilePane);

		// Opening plain YAML in WorkspacePathFinder delegates to FilePane instead of loading in Mindmap
		const searchInput = document.querySelector<HTMLInputElement>('input[type="search"], input')!;
		fireEvent.change(searchInput, { target: { value: "/workspace/plain.yaml" } });
		const openFinderBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Open")!;
		fireEvent.click(openFinderBtn);
		await waitFor(() => {
			assert.equal(openedSideCalls.length, 2);
		});
		assert.deepEqual(openedSideCalls[1], {
			token: FilePane,
			value: { machine, path: "/workspace/plain.yaml" },
		});

		// Read-only valid file: shows Read-only badge, omits edit controls, ignores Tab mutation
		mode = "readonly";
		diskText = "title: ReadOnly Map\nchildren:\n  - title: Locked node\n";
		const reloadBtn = [...document.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Reload from disk"),
		)!;
		fireEvent.click(reloadBtn);

		await waitFor(() => {
			assert.equal(document.querySelector("[data-mindmap-status-badge]")?.textContent, "Read-only");
		});
		assert.ok(!document.querySelector("[data-mindmap-add-child]"));
		const roRoot = document.querySelector<HTMLElement>('[data-node-id="root"]')!;
		roRoot.focus();
		fireEvent.keyDown(roRoot, { key: "Tab" });
		assert.equal(document.querySelectorAll('[role="treeitem"]').length, 2);
		assert.equal(saveCalls, 0);

		// Repeated open of existing tab focuses existing tab instead of duplicating, and dirty draft blocks close
		mode = "conflict";
		diskText = "title: Editable Map\nchildren:\n  - title: Original\n";
		const existingPaneId = sidePaneId(MindmapPane.part, piece);
		const otherPiece = [machine, ...pathSegments("/workspace/other.mindmap.yaml")];
		const otherPaneId = sidePaneId(MindmapPane.part, otherPiece);
		const shownCalls: string[] = [];
		const area = tabArea(otherPaneId, [existingPaneId]);
		const tabsWithSpy = {
			...area.tabs,
			show(id: typeof existingPaneId) {
				shownCalls.push(id);
				area.tabs.show(id);
			},
		};

		page.render(
			<SessionSideProvider value={fakeSide}>
				<TestSessionTabsProvider value={tabsWithSpy}>
					<HostedMindmapPane piece={otherPiece} />
				</TestSessionTabsProvider>
			</SessionSideProvider>,
		);

		await waitFor(
			() => {
				assert.equal(document.body.textContent?.includes("Editable Map"), true);
			},
			{ timeout: 3000 },
		);
		const otherInput = document.querySelector<HTMLInputElement>("[data-workspace-finder-input]")!;
		fireEvent.change(otherInput, { target: { value: mapPath } });
		await page.user.click(document.querySelector<HTMLButtonElement>("[data-workspace-finder-open] button")!);
		await waitFor(
			() => {
				assert.deepEqual(shownCalls, [existingPaneId]);
			},
			{ timeout: 3000 },
		);

		// Mount the active mindmap tab alongside a background tab at the SAME path on `otherMachine`
		const samePathOtherMachinePiece = [otherMachine, ...pathSegments(mapPath)];
		const samePathOtherMachineId = sidePaneId(MindmapPane.part, samePathOtherMachinePiece);
		const activeArea = tabArea(existingPaneId, [samePathOtherMachineId]);
		page.render(
			<SessionSideProvider value={fakeSide}>
				<TestSessionTabsProvider value={activeArea.tabs}>
					<TabNameReporters
						part={MindmapPane.part}
						pieces={[piece, samePathOtherMachinePiece]}
						session={session}
						tabs={activeArea.tabs}
					/>
					<CloseReady contract={MindmapPaneClose} session={session} />
					<HostedMindmapPane piece={piece} />
				</TestSessionTabsProvider>
			</SessionSideProvider>,
		);

		await waitFor(() => {
			assert.ok(document.querySelector("[data-close-ready]"));
			assert.ok(document.querySelector('[data-node-id="root"]'));
		});

		// Trigger edit -> saveFile returns stale conflict -> draft retained & close request blocked!
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-add-child]")!);
		await waitFor(() => {
			assert.equal(
				document.querySelector("[data-mindmap-conflict]")?.getAttribute("data-mindmap-conflict"),
				"stale",
			);
		});
		assert.equal(document.querySelectorAll('[role="treeitem"]').length, 3);

		emitClose?.({ id: 50, machine, path: mapPath });
		// Dirty conflicted tab must remain protected and NOT closed!
		assert.deepEqual(activeArea.closed, []);

		// Overwrite resolves the conflict against remoteRevision; once saved, close request for `machine` closes ONLY `machine`'s tab, leaving `otherMachine`'s tab open!
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-overwrite-disk]")!);
		await waitFor(() => {
			assert.equal(document.querySelector("[data-mindmap-editor]")?.getAttribute("data-mindmap-status"), "saved");
		});

		emitClose?.({ id: 51, machine, path: mapPath });
		await waitFor(() => {
			assert.deepEqual(activeArea.closed, [[existingPaneId]]);
		});

		// Refused save retains local draft and surfaces retry banner
		mode = "refused";
		fireEvent.click(document.querySelector<HTMLElement>("[data-mindmap-add-child]")!);
		await waitFor(() => {
			assert.ok(document.querySelector("[data-mindmap-save-refused]"));
		});
		assert.equal(document.querySelectorAll('[role="treeitem"]').length, 4);
		assert.equal(page.errors.length, 0);
	} finally {
		await page.close(ctx);
	}
});

it("does not reload, reset unsaved drafts, or retarget saves when live conversation machine or folder changes while editing", async () => {
	const mapPath = "/workspace/project-a/plan.mindmap.yaml";
	const initialYaml = "title: Project A\nchildren:\n  - title: Keep me safe\n";
	const liveLocation = standInValue<{ machine: typeof machine; folder: FolderPath }>({
		machine,
		folder: "/workspace/project-a" as FolderPath,
	});
	const emptyRows = constant({ rows: [], moreAfter: false });
	const noWrite = async () => {
		throw invalid("args", "unused");
	};

	const readCalls: { machine: string; path: string }[] = [];
	const resolveCalls: { machine: string; path: string; folder?: string | undefined }[] = [];
	const saveCalls: { machine: string; path: string; content: string }[] = [];

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [
					{
						workspace: session,
						kind: ids.kind("pi.sessions.session"),
						name: "Live location test",
						things: [{ thing: agentThing, kind: AgentKind.name, name: "Agent", ticks: ["read"] }],
					},
				],
			},
			serve: [
				PI_KEYS,
				standIn(AgentKind, ({ self }) => ({
					main: constant(ROOT_CONVERSATION),
					location: liveLocation.watch(self),
					model: constant(null),
					settings: emptyRows,
					conversations: emptyRows,
					subagents: emptyRows,
					archivedSubagents: emptyRows,
					moveLocation: noWrite,
					setModel: noWrite,
					setCompaction: noWrite,
					setMain: noWrite,
					addAgent: noWrite,
					setTools: noWrite,
					archiveAgent: noWrite,
				})),
				{
					serve: (host) => {
						host.serve(
							MindmapService,
							() => ({
								findFiles: async ({ machine: m, folder }) => ({
									machine: m ?? machine,
									rootFolder: folder ?? "/workspace",
									items: [],
									truncated: false,
								}),
								resolveTarget: async ({ machine: m, path, folder }) => {
									resolveCalls.push({ machine: m, path, folder });
									return {
										machine: m,
										resolvedPath: path,
										kind: "mindmap" as const,
									};
								},
								readFile: async ({ machine: m, path }) => {
									readCalls.push({ machine: m, path });
									return {
										machine: m,
										path,
										content: initialYaml,
										size: initialYaml.length,
										mtimeMs: 1000,
										revision: makeRev(1),
										writable: true,
										valid: true,
										diagnostics: [],
									};
								},
								saveFile: async ({ machine: m, path, content }) => {
									saveCalls.push({ machine: m, path, content });
									return {
										ok: true as const,
										path,
										size: content.length,
										mtimeMs: 2000,
										revision: makeRev(2),
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: BUILT_INS,
			facets: [{ name: "rcarmo.mindmap", facet: mindmapWeb }],
		},
		ctx,
	);

	try {
		const piece = [machine, ...pathSegments(mapPath)];
		page.render(<HostedMindmapPane piece={piece} />);

		const childNode = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-node-id="node-1"]');
			assert.ok(el);
			return el;
		});
		const initialReads = readCalls.length;
		const initialResolves = resolveCalls.length;
		assert.ok(initialReads >= 1);
		assert.ok(initialResolves >= 1);

		// Start an inline edit draft on `node-1`
		childNode.focus();
		fireEvent.keyDown(childNode, { key: "F2" });
		const editor = await waitFor(() => {
			const el = document.querySelector<HTMLTextAreaElement>('[data-node-editor="node-1"]');
			assert.ok(el);
			return el;
		});
		fireEvent.change(editor, { target: { value: "Unsaved edit surviving folder & machine switch" } });
		editor.focus();
		assert.equal(document.activeElement === editor, true);

		// Mutate the live conversation folder on the SAME machine, then switch the conversation to `otherMachine`!
		liveLocation.set({
			machine,
			folder: "/workspace/project-b-different-folder" as FolderPath,
		});
		liveLocation.set({
			machine: otherMachine,
			folder: "/remote/other-host-folder" as FolderPath,
		});
		await page.loaded();

		// Must NOT re-read, re-resolve, reset draft, or steal focus!
		assert.equal(readCalls.length, initialReads);
		assert.equal(resolveCalls.length, initialResolves);
		assert.equal(editor.value, "Unsaved edit surviving folder & machine switch");
		assert.equal(document.activeElement === editor, true);

		// Committing the draft saves to the frozen original `(machine, mapPath)`, NEVER `otherMachine`!
		fireEvent.keyDown(editor, { key: "Enter" });
		await waitFor(() => {
			assert.equal(saveCalls.length, 1);
		});
		assert.equal(saveCalls[0]!.machine, machine);
		assert.equal(saveCalls[0]!.path, mapPath);
		assert.match(saveCalls[0]!.content, /Unsaved edit surviving folder & machine switch/);
		assert.equal(page.errors.length, 0);
	} finally {
		await page.close(ctx);
	}
});
