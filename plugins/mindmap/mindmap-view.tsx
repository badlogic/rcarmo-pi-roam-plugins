import { Button, EmptyState, Field, IconButton, Input, SegmentedControl } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	lastName,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	AddIcon,
	CodeIcon,
	DeleteIcon,
	DownloadIcon,
	EditIcon,
	ErrorLine,
	type Held,
	LinkIcon,
	MoveUpIcon,
	NotAvailable,
	OpenInNewIcon,
	Popover,
	RedoIcon,
	RefreshIcon,
	RestartAltIcon,
	RowNote,
	SubdirectoryArrowRightIcon,
	UndoIcon,
	useHeld,
	useMessages,
	usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { type SessionTabs, useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import type { PaneId } from "@earendil-works/pi-roam/v1/web/layout";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type WheelEvent as ReactWheelEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CompactMarkdown } from "../../shared/compact-markdown/compact-markdown.tsx";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { WorkspacePathFinder } from "../../shared/workspace-finder/path-typeahead.tsx";
import {
	type MindmapDocument,
	type MindmapFileSnapshot,
	type MindmapLayout,
	type MindmapNode,
	type MindmapSaveResult,
	MindmapService,
	type MindmapSpot,
	messages,
	parseMindmapYaml,
	serializeMindmapYaml,
} from "./contract.ts";
import { MindmapPane, mindmapPaneKey, mindmapPaneRoute } from "./contract.web.ts";
import {
	computeFitTransform,
	computeMindmapLayout,
	estimateTextLinePx,
	MAX_ZOOM,
	MIN_ZOOM,
	type MindmapLayoutResult,
	type MindmapViewportTransform,
	navigateMindmapNode,
	type PositionedMindmapNode,
} from "./layout.ts";
import styles from "./mindmap.module.css";
import {
	addChildNode,
	addCrossLink,
	addSiblingNode,
	cloneMindmapNode,
	deleteNode,
	describeNodeTitle,
	EMPTY_MINDMAP_HISTORY,
	findNode,
	flattenAllNodes,
	isDescendantOrSelf,
	linksForNode,
	type MindmapHistory,
	moveNodePosition,
	pasteSubtree,
	promoteNode,
	recordHistory,
	redoHistory,
	removeCrossLink,
	reorderSibling,
	reparentNode,
	resetNodePositions,
	switchMindmapLayout,
	toggleNodeCollapsed,
	undoHistory,
	updateCrossLinkLabel,
	updateNodeText,
	validReparentTargets,
} from "./mindmap-model.ts";
import { type MindmapColorScheme, rasterizeMindmapSvgToPng, renderMindmapExportSvg } from "./svg-export.ts";

const EMPTY_READ = [] as const;
const AUTOSAVE_DEBOUNCE_MS = 220;
const ZOOM_FACTOR = 1.25;

type MindmapClient = Held<typeof MindmapService, typeof EMPTY_READ>["plain"];

function detectColorScheme(): MindmapColorScheme {
	if (typeof document !== "undefined") {
		const explicit =
			document.documentElement.getAttribute("data-color-scheme") ??
			document.documentElement.getAttribute("data-theme");
		if (explicit === "dark") return "dark";
		if (explicit === "light") return "light";
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		try {
			if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
		} catch {
			// Ignore unsupported media queries.
		}
	}
	return "light";
}

function useActiveColorScheme(): MindmapColorScheme {
	const [scheme, setScheme] = useState<MindmapColorScheme>(detectColorScheme);
	useEffect(() => {
		const sync = () => {
			const next = detectColorScheme();
			setScheme((prev) => (prev === next ? prev : next));
		};
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-color-scheme", "data-theme", "class"],
		});
		const mql = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
		mql?.addEventListener?.("change", sync);
		return () => {
			observer.disconnect();
			mql?.removeEventListener?.("change", sync);
		};
	}, []);
	return scheme;
}

function downloadBlob(filePath: string, suffix: "svg" | "png", blob: Blob): void {
	const base =
		lastName(filePath)
			.replace(/\.mindmap\.ya?ml$/i, "")
			.trim() || "mindmap";
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `${base}-mindmap.${suffix}`;
	document.body.append(link);
	try {
		link.click();
	} finally {
		link.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}

function hasManualPositions(node: MindmapNode): boolean {
	if (node.position !== undefined) return true;
	return node.children.some(hasManualPositions);
}

function mindmapTabs(tabs: SessionTabs, spot: MindmapSpot | undefined): PaneId[] {
	if (!spot) {
		return tabs.views
			.filter((view) => view.closable && view.pane === `side:${MindmapPane.part}`)
			.map((view) => view.pane);
	}
	const key = mindmapPaneKey(spot);
	return closableSidePaneIds(tabs.views, MindmapPane.part, (piece) => {
		const parsed = mindmapPaneRoute.parse(piece);
		return !!parsed && mindmapPaneKey(parsed.value) === key;
	});
}

function findHitNode(
	layoutResult: MindmapLayoutResult,
	worldX: number,
	worldY: number,
	excludeId: string,
): PositionedMindmapNode | undefined {
	const pad = 14;
	let best: PositionedMindmapNode | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const candidate of layoutResult.nodes) {
		if (candidate.id === excludeId) continue;
		const halfW = candidate.width / 2 + pad;
		const halfH = candidate.height / 2 + pad;
		if (Math.abs(worldX - candidate.x) <= halfW && Math.abs(worldY - candidate.y) <= halfH) {
			const dist = Math.hypot(worldX - candidate.x, worldY - candidate.y);
			if (dist < bestDist) {
				bestDist = dist;
				best = candidate;
			}
		}
	}
	return best;
}

type SaveStatus = "clean" | "unsaved" | "saving" | "saved" | "conflict" | "refused";
type ConflictRecord = Extract<MindmapSaveResult, { readonly ok: false }>;

interface FrozenTarget {
	readonly workspace: WorkspaceId;
	readonly machine: MachineId;
	readonly path: string;
}

export function MindmapSidePane({ session, conversation, route }: SidePartProps<MindmapSpot | undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(MindmapService, {}, EMPTY_READ);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const tabs = useSessionTabs();
	const side = useSessionSide();
	const convLoc = useConversationLocation(session, conversation);
	const sessionMachine = convLoc.kind === "ready" ? (convLoc.chosen?.machine ?? undefined) : undefined;
	const sessionFolder = convLoc.kind === "ready" ? (convLoc.chosen?.folder ?? undefined) : undefined;

	const routeMachine = route.value?.machine;
	const routePath = route.value?.path;

	const [pathInput, setPathInput] = useState(routePath ?? "");
	const [localSpot, setLocalSpot] = useState<MindmapSpot>();
	const [checkedSpot, setCheckedSpot] = useState<
		| { readonly kind: "mindmap"; readonly spot: MindmapSpot }
		| { readonly kind: "other-file"; readonly spot: MindmapSpot }
	>();
	const [loadErr, setLoadErr] = useState<string>();
	const [resolvingRoute, setResolvingRoute] = useState(false);

	const unsavedRef = useRef(false);
	const replacing = useRef<{ from: PaneId; to: MindmapSpot } | null>(null);

	const onUnsavedChange = useCallback((dirty: boolean) => {
		unsavedRef.current = dirty;
	}, []);

	useEffect(() => {
		const move = replacing.current;
		if (!tabs || !move || tabs.shown === move.from) return;
		replacing.current = null;
		if (!unsavedRef.current && mindmapTabs(tabs, move.to).includes(tabs.shown)) {
			tabs.close([move.from]);
		}
	}, [tabs]);

	useEffect(() => {
		setPathInput(routePath ?? "");
		setLocalSpot(undefined);
		setLoadErr(undefined);
	}, [routePath]);

	const activeSpot = localSpot ?? route.value;
	const effectiveMachine = activeSpot?.machine ?? sessionMachine;
	// Never pass a session folder belonging to a different machine.
	const effectiveFolder =
		effectiveMachine !== undefined && effectiveMachine === sessionMachine ? sessionFolder : undefined;

	const openTargetSpot = useCallback(
		(spot: MindmapSpot) => {
			setLoadErr(undefined);
			setPathInput(spot.path);
			if (!side || !tabs) {
				setLocalSpot(spot);
				setCheckedSpot({ kind: "mindmap", spot });
				return;
			}
			const existing = mindmapTabs(tabs, spot)[0];
			const currentKey = mindmapPaneKey(route.value);
			const nextKey = mindmapPaneKey(spot);
			if (currentKey === nextKey) {
				setCheckedSpot({ kind: "mindmap", spot });
				return;
			}
			// Never discard or close a tab that has unsaved edits; open the new file beside it.
			if (unsavedRef.current) {
				side.open(MindmapPane, spot);
				return;
			}
			const sources = mindmapTabs(tabs, route.value);
			const from = sources.length === 1 ? sources[0] : undefined;
			if (!from) {
				side.open(MindmapPane, spot);
				return;
			}
			replacing.current = { from, to: spot };
			if (existing) {
				tabs.show(existing);
			} else {
				route.replace(spot);
			}
		},
		[route, side, tabs],
	);

	const resolveFinderPath = useCallback(
		async (typedPath: string, context: Context) => {
			if (!client || !effectiveMachine) return undefined;
			setLoadErr(undefined);
			try {
				const target = await client.resolveTarget(
					{
						workspace: session,
						machine: effectiveMachine,
						...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
						path: typedPath,
					},
					context,
				);
				if (context.abortSignal?.aborted) return undefined;
				if (target.kind === "missing") {
					setLoadErr(t("missingFile"));
					return undefined;
				}
				if (target.kind === "directory") {
					return { kind: "directory" as const, machine: target.machine, path: target.resolvedPath };
				}
				if (target.kind === "other-file") {
					if (side) {
						side.open(FilePane, { machine: target.machine, path: target.resolvedPath });
					} else {
						setCheckedSpot({
							kind: "other-file",
							spot: { machine: target.machine, path: target.resolvedPath },
						});
					}
					return undefined;
				}
				return { kind: "file" as const, machine: target.machine, path: target.resolvedPath };
			} catch (err) {
				if (!context.abortSignal?.aborted) {
					setLoadErr(err instanceof Error ? err.message : String(err));
				}
				return undefined;
			}
		},
		[client, effectiveFolder, effectiveMachine, session, side, t],
	);

	const handleFinderOpen = useCallback(
		(path: string, machine = effectiveMachine) => {
			if (!client || !machine) return;
			void client
				.resolveTarget(
					{
						workspace: session,
						machine,
						...(machine === sessionMachine && sessionFolder ? { folder: sessionFolder } : {}),
						path,
					},
					BACKGROUND_CONTEXT,
				)
				.then(
					(resolved) => {
						if (resolved.kind === "missing") {
							setLoadErr(t("missingFile"));
							return;
						}
						if (resolved.kind === "directory") {
							const dir = resolved.resolvedPath.endsWith("/")
								? resolved.resolvedPath
								: `${resolved.resolvedPath}/`;
							setPathInput(dir);
							return;
						}
						if (resolved.kind === "other-file") {
							if (side) {
								side.open(FilePane, { machine: resolved.machine, path: resolved.resolvedPath });
							} else {
								setCheckedSpot({
									kind: "other-file",
									spot: { machine: resolved.machine, path: resolved.resolvedPath },
								});
							}
							return;
						}
						openTargetSpot({ machine: resolved.machine, path: resolved.resolvedPath });
					},
					(err) => {
						setLoadErr(err instanceof Error ? err.message : String(err));
					},
				);
		},
		[client, effectiveMachine, openTargetSpot, session, sessionFolder, sessionMachine, side, t],
	);

	const routeNavRef = useRef({ route, side, tabs, t });
	routeNavRef.current = { route, side, tabs, t };

	// Canonicalize restored or agent-opened route targets before mounting the document editor.
	// Depends strictly on the tab's own (session, routeMachine, routePath, localSpot, client) so
	// live conversation location switches or other tab movements never reload an open draft.
	useEffect(() => {
		if (!client || !routeMachine || !routePath || localSpot) return;
		const controller = new AbortController();
		setResolvingRoute(true);
		setLoadErr(undefined);
		void client
			.resolveTarget(
				{
					workspace: session,
					machine: routeMachine,
					path: routePath,
				},
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			)
			.then(
				(resolved) => {
					if (controller.signal.aborted) return;
					setResolvingRoute(false);
					const nav = routeNavRef.current;
					if (resolved.kind === "missing") {
						setCheckedSpot(undefined);
						setLoadErr(nav.t("missingFile"));
						return;
					}
					if (resolved.kind === "directory") {
						setCheckedSpot(undefined);
						const dir = resolved.resolvedPath.endsWith("/") ? resolved.resolvedPath : `${resolved.resolvedPath}/`;
						setPathInput(dir);
						return;
					}
					const canonicalSpot: MindmapSpot = {
						machine: resolved.machine,
						path: resolved.resolvedPath,
					};
					if (resolved.kind === "other-file") {
						setCheckedSpot({ kind: "other-file", spot: canonicalSpot });
						return;
					}
					setCheckedSpot({ kind: "mindmap", spot: canonicalSpot });
					if (resolved.resolvedPath !== routePath && nav.side && nav.tabs) {
						const existing = mindmapTabs(nav.tabs, canonicalSpot)[0];
						const sources = mindmapTabs(nav.tabs, nav.route.value);
						const from = sources.length === 1 ? sources[0] : undefined;
						if (existing && from && existing !== from) {
							replacing.current = { from, to: canonicalSpot };
							nav.tabs.show(existing);
						} else {
							nav.route.replace(canonicalSpot);
						}
					}
				},
				(err) => {
					if (!controller.signal.aborted) {
						setResolvingRoute(false);
						setCheckedSpot(undefined);
						setLoadErr(err instanceof Error ? err.message : String(err));
					}
				},
			);
		return () => controller.abort();
	}, [client, localSpot, routeMachine, routePath, session]);

	if (hold.kind === "loading") {
		return (
			<div className={styles.pane} data-mindmap-pane="loading">
				<LoadingStatus label={t("loading")} />
			</div>
		);
	}
	if (hold.kind === "unavailable") {
		return (
			<div className={styles.pane} data-mindmap-pane="unavailable">
				<NotAvailable />
				<RowNote>{hold.why ?? t("unavailable")}</RowNote>
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane} data-mindmap-pane="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	const readyClient = hold.held.plain;
	const verifiedSpot =
		localSpot ??
		(checkedSpot?.kind === "mindmap" &&
		checkedSpot.spot.machine === routeMachine &&
		(checkedSpot.spot.path === routePath || routePath !== undefined)
			? checkedSpot.spot
			: undefined);
	const rejectedOtherSpot = checkedSpot?.kind === "other-file" ? checkedSpot.spot : undefined;

	return (
		<section
			aria-label={t("paneTitle")}
			className={styles.pane}
			data-coding-session={session}
			data-mindmap-pane="ready"
		>
			<div className={styles.finderBar}>
				<WorkspacePathFinder
					findFiles={effectiveMachine ? readyClient.findFiles : undefined}
					folder={effectiveFolder}
					folderLabel={t("typeaheadFolder")}
					machine={effectiveMachine}
					noMatchesLabel={t("typeaheadNoMatches")}
					onChange={setPathInput}
					onOpenFile={handleFinderOpen}
					openLabel={t("openFileButton")}
					placeholder={t("pathPlaceholder")}
					resolvePath={effectiveMachine ? resolveFinderPath : undefined}
					value={pathInput}
					workspace={session}
				/>
			</div>

			<ErrorLine text={loadErr} />
			<LoadingStatus label={resolvingRoute ? t("loading") : undefined} />

			{rejectedOtherSpot ? (
				<section
					aria-label={t("notMindmapFile")}
					className={styles.diagnosticsPanel}
					data-mindmap-fallback="other-file"
				>
					<div className={styles.diagnosticsHeader}>
						<h3 className={styles.diagnosticsTitle}>{t("notMindmapFile")}</h3>
						{side ? (
							<Button
								density="compact"
								onClick={() =>
									side.open(FilePane, {
										machine: rejectedOtherSpot.machine,
										path: rejectedOtherSpot.path,
									})
								}
							>
								<OpenInNewIcon />
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</section>
			) : verifiedSpot ? (
				<MindmapDocumentHost
					client={readyClient}
					closeKey={mindmapPaneKey(route.value ?? verifiedSpot)}
					key={`${session}\0${verifiedSpot.machine}\0${verifiedSpot.path}`}
					onUnsavedChange={onUnsavedChange}
					target={{
						workspace: session,
						machine: verifiedSpot.machine,
						path: verifiedSpot.path,
					}}
				/>
			) : !resolvingRoute ? (
				<EmptyState.Root data-mindmap-empty="">
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Description>
								{effectiveMachine ? t("emptyPane") : t("noMachine")}
							</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			) : null}
		</section>
	);
}

function MindmapDocumentHost({
	client,
	target,
	closeKey,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly closeKey: string;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const [reloadEpoch, setReloadEpoch] = useState(0);
	const [loaded, setLoaded] = useState<
		({ readonly snapshot: MindmapFileSnapshot } | { readonly error: string }) & { readonly epoch: number }
	>();

	useEffect(() => {
		let active = true;
		setLoaded(undefined);
		void client
			.readFile(
				{
					workspace: target.workspace,
					machine: target.machine,
					path: target.path,
				},
				BACKGROUND_CONTEXT,
			)
			.then(
				(snapshot) => {
					if (active) setLoaded({ snapshot, epoch: reloadEpoch });
				},
				(err) => {
					if (active) {
						setLoaded({
							error: err instanceof Error ? err.message : String(err),
							epoch: reloadEpoch,
						});
					}
				},
			);
		return () => {
			active = false;
		};
	}, [client, reloadEpoch, target.machine, target.path, target.workspace]);

	const triggerReload = useCallback(() => {
		onUnsavedChange(false);
		setLoaded(undefined);
		setReloadEpoch((n) => n + 1);
	}, [onUnsavedChange]);

	if (!loaded || loaded.epoch !== reloadEpoch) {
		return <LoadingStatus label={t("loading")} />;
	}
	if ("error" in loaded) {
		return <ErrorLine text={loaded.error} />;
	}

	return (
		<MindmapEditorSurface
			client={client}
			closeKey={closeKey}
			key={`${loaded.snapshot.revision}\0${reloadEpoch}`}
			onReloadDisk={triggerReload}
			onUnsavedChange={onUnsavedChange}
			snapshot={loaded.snapshot}
			target={target}
		/>
	);
}

function MindmapEditorSurface({
	client,
	target,
	snapshot,
	closeKey,
	onReloadDisk,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly snapshot: MindmapFileSnapshot;
	readonly closeKey: string;
	readonly onReloadDisk: () => void;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const scheme = useActiveColorScheme();
	const svgMarkerId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

	const initialParsed = useMemo(() => parseMindmapYaml(snapshot.content), [snapshot.content]);

	const openInFiles = useCallback(() => {
		side?.open(FilePane, { machine: snapshot.machine, path: snapshot.path });
	}, [side, snapshot.machine, snapshot.path]);

	if (!snapshot.valid || !initialParsed.ok) {
		const diagnostics = !initialParsed.ok ? initialParsed.diagnostics : snapshot.diagnostics;
		return (
			<section
				aria-label={t("diagnosticsHeading")}
				className={styles.diagnosticsPanel}
				data-mindmap-diagnostics=""
				data-mindmap-scheme={scheme}
			>
				<div className={styles.diagnosticsHeader}>
					<h3 className={styles.diagnosticsTitle}>{t("diagnosticsHeading")}</h3>
					<div className={styles.bannerActions}>
						<Button density="compact" onClick={onReloadDisk}>
							<RefreshIcon />
							{t("reloadDisk")}
						</Button>
						{side ? (
							<Button density="compact" onClick={openInFiles}>
								<OpenInNewIcon />
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</div>
				<RowNote>{t("diagnosticsLead")}</RowNote>
				<ul className={styles.diagnosticsList}>
					{diagnostics.map((diag, idx) => (
						<li key={`${idx}-${diag.line ?? 0}-${diag.column ?? 0}`}>
							{diag.line !== undefined ? (
								<span className={styles.diagnosticsLocation}>
									{diag.column !== undefined
										? t("diagnosticLineCol", diag.line, diag.column)
										: t("diagnosticLine", diag.line)}
									:
								</span>
							) : null}
							<span>{diag.message}</span>
						</li>
					))}
				</ul>
				<pre className={styles.sourceDrawer} data-mindmap-raw-source="" data-selectable="">
					{snapshot.content}
				</pre>
			</section>
		);
	}

	return (
		<MindmapValidCanvas
			client={client}
			closeKey={closeKey}
			initialDoc={initialParsed.document}
			onOpenInFiles={side ? openInFiles : undefined}
			onReloadDisk={onReloadDisk}
			onUnsavedChange={onUnsavedChange}
			scheme={scheme}
			snapshot={snapshot}
			svgMarkerId={svgMarkerId}
			target={target}
		/>
	);
}

interface ActiveDragState {
	readonly kind: "node" | "pan" | "crosslink";
	readonly pointerId: number;
	readonly startClientX: number;
	readonly startClientY: number;
	readonly startPanX: number;
	readonly startPanY: number;
	readonly nodeId?: string | undefined;
	readonly startNodeX?: number | undefined;
	readonly startNodeY?: number | undefined;
	currentWorldX: number;
	currentWorldY: number;
	moved: boolean;
	hoverTargetId: string | null;
}

function MindmapValidCanvas({
	client,
	target,
	snapshot,
	initialDoc,
	scheme,
	svgMarkerId,
	closeKey,
	onOpenInFiles,
	onReloadDisk,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly snapshot: MindmapFileSnapshot;
	readonly initialDoc: MindmapDocument;
	readonly scheme: MindmapColorScheme;
	readonly svgMarkerId: string;
	readonly closeKey: string;
	readonly onOpenInFiles: (() => void) | undefined;
	readonly onReloadDisk: () => void;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);

	const frozenTargetRef = useRef<FrozenTarget>({
		workspace: target.workspace,
		machine: snapshot.machine,
		path: snapshot.path,
	});
	const baseRevisionRef = useRef(snapshot.revision);
	const savedYamlRef = useRef(snapshot.content);
	const latestYamlRef = useRef(snapshot.content);
	const unmountedRef = useRef(false);
	const saveInFlightRef = useRef(false);
	const autosaveTimerRef = useRef<number | null>(null);

	const [doc, setDoc] = useState<MindmapDocument>(initialDoc);
	const [history, setHistory] = useState<MindmapHistory>(EMPTY_MINDMAP_HISTORY);
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(initialDoc.root.id);
	const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
	const [editingDraft, setEditingDraft] = useState("");
	const [clipboardSubtree, setClipboardSubtree] = useState<MindmapNode | null>(null);

	const [saveStatus, setSaveStatus] = useState<SaveStatus>("clean");
	const [conflict, setConflict] = useState<ConflictRecord | null>(null);
	const [saveError, setSaveError] = useState<string | undefined>();
	const [exportError, setExportError] = useState<string | undefined>();
	const [showSource, setShowSource] = useState(false);

	// Cross-link Popover form state
	const movePopup = usePopup();
	const linksPopup = usePopup();
	const exportPopup = usePopup();
	const [linkTargetChoice, setLinkTargetChoice] = useState("");
	const [linkLabelInput, setLinkLabelInput] = useState("");

	const viewportRef = useRef<HTMLDivElement>(null);
	const editorRootRef = useRef<HTMLDivElement>(null);
	const nodeElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
	const inlineTextareaRef = useRef<HTMLTextAreaElement>(null);
	const pendingNodeFocusRef = useRef<string | null>(null);

	const layoutResult = useMemo(() => computeMindmapLayout(doc), [doc]);

	const [transform, setTransform] = useState<MindmapViewportTransform>(() =>
		computeFitTransform(layoutResult, 760, 480),
	);
	const hasFittedInitialRef = useRef(false);

	// Drag preview state (does not mutate `doc` until drop)
	const dragRef = useRef<ActiveDragState | null>(null);
	const [dragOverlay, setDragOverlay] = useState<{
		readonly kind: "node" | "crosslink";
		readonly nodeId: string;
		readonly x: number;
		readonly y: number;
		readonly hoverTargetId: string | null;
	} | null>(null);

	const writable = snapshot.writable;
	const isUnsaved =
		saveStatus === "unsaved" ||
		saveStatus === "saving" ||
		saveStatus === "conflict" ||
		saveStatus === "refused" ||
		editingNodeId !== null;

	usePaneCloseProtection(MindmapPane.part, closeKey, isUnsaved);
	useLayoutEffect(() => {
		onUnsavedChange(isUnsaved);
	}, [isUnsaved, onUnsavedChange]);

	useEffect(() => {
		unmountedRef.current = false;
		return () => {
			unmountedRef.current = true;
			if (autosaveTimerRef.current !== null) {
				window.clearTimeout(autosaveTimerRef.current);
				autosaveTimerRef.current = null;
			}
		};
	}, []);

	// Fit once when real viewport dimensions become measurable.
	useLayoutEffect(() => {
		if (hasFittedInitialRef.current) return;
		const el = viewportRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		if (rect.width > 40 && rect.height > 40) {
			hasFittedInitialRef.current = true;
			setTransform(computeFitTransform(layoutResult, rect.width, rect.height));
		}
	}, [layoutResult]);

	// Restore focus to a target node card after keyboard actions or closing inline editing.
	useLayoutEffect(() => {
		const focusId = pendingNodeFocusRef.current;
		if (!focusId) return;
		const el = nodeElementsRef.current.get(focusId);
		if (el) {
			pendingNodeFocusRef.current = null;
			el.focus({ preventScroll: true });
		}
	});

	useEffect(() => {
		if (editingNodeId) {
			inlineTextareaRef.current?.focus();
			inlineTextareaRef.current?.select();
		}
	}, [editingNodeId]);

	const commitSave = useCallback(
		async (yamlContent: string, expectedRevision: string) => {
			if (!writable || unmountedRef.current || saveInFlightRef.current) return;
			const frozen = frozenTargetRef.current;
			if (
				frozen.workspace !== target.workspace ||
				frozen.machine !== snapshot.machine ||
				frozen.path !== snapshot.path
			) {
				setSaveError(t("saveRefused"));
				setSaveStatus("refused");
				return;
			}

			saveInFlightRef.current = true;
			setSaveStatus("saving");
			setSaveError(undefined);

			try {
				const result = await client.saveFile(
					{
						workspace: frozen.workspace,
						machine: frozen.machine,
						path: frozen.path,
						content: yamlContent,
						expectedRevision,
					},
					BACKGROUND_CONTEXT,
				);
				if (unmountedRef.current) return;

				if (result.ok) {
					baseRevisionRef.current = result.revision;
					savedYamlRef.current = yamlContent;
					setConflict(null);
					setSaveError(undefined);
					if (latestYamlRef.current !== yamlContent) {
						setSaveStatus("unsaved");
						saveInFlightRef.current = false;
						void commitSave(latestYamlRef.current, result.revision);
						return;
					}
					setSaveStatus("saved");
				} else {
					setConflict(result);
					setSaveStatus("conflict");
				}
			} catch (err) {
				if (!unmountedRef.current) {
					setSaveError(err instanceof Error ? err.message : String(err));
					setSaveStatus("refused");
				}
			} finally {
				saveInFlightRef.current = false;
			}
		},
		[client, snapshot.machine, snapshot.path, t, target.workspace, writable],
	);

	const scheduleAutosave = useCallback(
		(nextDoc: MindmapDocument) => {
			if (!writable) return;
			const nextYaml = serializeMindmapYaml(nextDoc);
			latestYamlRef.current = nextYaml;

			if (autosaveTimerRef.current !== null) {
				window.clearTimeout(autosaveTimerRef.current);
				autosaveTimerRef.current = null;
			}

			if (nextYaml === savedYamlRef.current && conflict === null && saveError === undefined) {
				setSaveStatus("saved");
				return;
			}

			// Do not auto-retry over an unresolved disk conflict; keep the draft safe until the person chooses.
			if (conflict !== null) {
				setSaveStatus("conflict");
				return;
			}

			setSaveStatus("unsaved");
			autosaveTimerRef.current = window.setTimeout(() => {
				autosaveTimerRef.current = null;
				void commitSave(latestYamlRef.current, baseRevisionRef.current);
			}, AUTOSAVE_DEBOUNCE_MS);
		},
		[commitSave, conflict, saveError, writable],
	);

	const applyMutation = useCallback(
		(nextDoc: MindmapDocument, label: string, nextSelected?: string | null, focusNode = false) => {
			if (!writable) return;
			setHistory((prev) => recordHistory(prev, doc, label));
			setDoc(nextDoc);
			if (nextSelected !== undefined) {
				setSelectedNodeId(nextSelected);
				if (focusNode && nextSelected) {
					pendingNodeFocusRef.current = nextSelected;
				}
			}
			scheduleAutosave(nextDoc);
		},
		[doc, scheduleAutosave, writable],
	);

	const handleUndo = useCallback(() => {
		if (!writable) return;
		const res = undoHistory(history, doc);
		if (!res.restored) return;
		setEditingNodeId(null);
		setHistory(res.history);
		setDoc(res.restored);
		const keepSel =
			selectedNodeId && findNode(res.restored.root, selectedNodeId) ? selectedNodeId : res.restored.root.id;
		setSelectedNodeId(keepSel);
		scheduleAutosave(res.restored);
	}, [doc, history, scheduleAutosave, selectedNodeId, writable]);

	const handleRedo = useCallback(() => {
		if (!writable) return;
		const res = redoHistory(history, doc);
		if (!res.restored) return;
		setEditingNodeId(null);
		setHistory(res.history);
		setDoc(res.restored);
		const keepSel =
			selectedNodeId && findNode(res.restored.root, selectedNodeId) ? selectedNodeId : res.restored.root.id;
		setSelectedNodeId(keepSel);
		scheduleAutosave(res.restored);
	}, [doc, history, scheduleAutosave, selectedNodeId, writable]);

	const startEditing = useCallback(
		(nodeId: string) => {
			if (!writable) return;
			const targetNode = findNode(doc.root, nodeId);
			if (!targetNode) return;
			setSelectedNodeId(nodeId);
			setEditingNodeId(nodeId);
			setEditingDraft(targetNode.text);
		},
		[doc.root, writable],
	);

	const commitInlineEdit = useCallback(() => {
		if (!editingNodeId) return;
		const targetId = editingNodeId;
		setEditingNodeId(null);
		pendingNodeFocusRef.current = targetId;
		const updated = updateNodeText(doc, targetId, editingDraft);
		if (updated) {
			applyMutation(updated.document, updated.label, targetId, true);
		}
	}, [applyMutation, doc, editingDraft, editingNodeId]);

	const cancelInlineEdit = useCallback(() => {
		if (!editingNodeId) return;
		const targetId = editingNodeId;
		setEditingNodeId(null);
		pendingNodeFocusRef.current = targetId;
	}, [editingNodeId]);

	const handleFit = useCallback(
		(forLayout = layoutResult) => {
			const rect = viewportRef.current?.getBoundingClientRect();
			const w = rect && rect.width > 40 ? rect.width : 760;
			const h = rect && rect.height > 40 ? rect.height : 480;
			setTransform(computeFitTransform(forLayout, w, h));
		},
		[layoutResult],
	);

	const handleZoomStep = useCallback((factor: number) => {
		const rect = viewportRef.current?.getBoundingClientRect();
		const cx = rect && rect.width > 0 ? rect.width / 2 : 380;
		const cy = rect && rect.height > 0 ? rect.height / 2 : 240;
		setTransform((prev) => {
			const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(prev.zoom * factor * 1000) / 1000));
			const ratio = nextZoom / prev.zoom;
			return {
				zoom: nextZoom,
				panX: Math.round((cx - (cx - prev.panX) * ratio) * 10) / 10,
				panY: Math.round((cy - (cy - prev.panY) * ratio) * 10) / 10,
			};
		});
	}, []);

	const handleLayoutSwitch = useCallback(
		(nextLayout: MindmapLayout) => {
			if (doc.layout === nextLayout) return;
			if (!writable) {
				// View-only layout inspection in read-only mode without saving or marking dirty.
				const preview = switchMindmapLayout(doc, nextLayout);
				if (preview) {
					setDoc(preview.document);
					handleFit(computeMindmapLayout(preview.document));
				}
				return;
			}
			const switched = switchMindmapLayout(doc, nextLayout);
			if (!switched) return;
			applyMutation(switched.document, switched.label);
			handleFit(computeMindmapLayout(switched.document));
		},
		[applyMutation, doc, handleFit, writable],
	);

	const handleAddChild = useCallback(
		(focusCreated = true) => {
			const targetId = selectedNodeId ?? doc.root.id;
			const res = addChildNode(doc, targetId);
			if (!res) return;
			applyMutation(res.document, res.label, res.createdId, focusCreated);
		},
		[applyMutation, doc, selectedNodeId],
	);

	const handleAddSibling = useCallback(
		(focusCreated = true) => {
			if (!selectedNodeId || selectedNodeId === doc.root.id) return;
			const res = addSiblingNode(doc, selectedNodeId);
			if (!res) return;
			applyMutation(res.document, res.label, res.createdId, focusCreated);
		},
		[applyMutation, doc, selectedNodeId],
	);

	const handleDeleteSelected = useCallback(
		(focusNext = true) => {
			if (!selectedNodeId || selectedNodeId === doc.root.id) return;
			const res = deleteNode(doc, selectedNodeId);
			if (!res) return;
			applyMutation(res.document, res.label, res.nextSelectedId, focusNext);
		},
		[applyMutation, doc, selectedNodeId],
	);

	const handleExportSvg = useCallback(() => {
		setExportError(undefined);
		try {
			const exported = renderMindmapExportSvg(doc, layoutResult, {
				scheme,
				selectedNodeId,
			});
			const blob = new Blob([exported.svg], { type: "image/svg+xml;charset=utf-8" });
			downloadBlob(snapshot.path, "svg", blob);
			exportPopup.onOpenChange(false);
		} catch (err) {
			setExportError(err instanceof Error ? err.message : t("exportFailed"));
		}
	}, [doc, exportPopup, layoutResult, scheme, selectedNodeId, snapshot.path, t]);

	const handleExportPng = useCallback(async () => {
		setExportError(undefined);
		try {
			const exported = renderMindmapExportSvg(doc, layoutResult, {
				scheme,
				selectedNodeId,
			});
			const pngBlob = await rasterizeMindmapSvgToPng(exported, 2);
			downloadBlob(snapshot.path, "png", pngBlob);
			exportPopup.onOpenChange(false);
		} catch (err) {
			setExportError(err instanceof Error ? err.message : t("exportFailed"));
		}
	}, [doc, exportPopup, layoutResult, scheme, selectedNodeId, snapshot.path, t]);

	const handleCanvasKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (editingNodeId) return;
			const targetEl = event.target as HTMLElement | null;
			if (
				targetEl &&
				(targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.tagName === "SELECT")
			) {
				return;
			}
			const focusedNodeId =
				(event.currentTarget as HTMLElement | null)?.getAttribute?.("data-node-id") ?? selectedNodeId;

			if (event.ctrlKey || event.metaKey) {
				const lower = event.key.toLowerCase();
				if (lower === "z") {
					event.preventDefault();
					if (event.shiftKey) handleRedo();
					else handleUndo();
					return;
				}
				if (lower === "y") {
					event.preventDefault();
					handleRedo();
					return;
				}
				if (lower === "c" && focusedNodeId) {
					const found = findNode(doc.root, focusedNodeId);
					if (found) {
						event.preventDefault();
						setClipboardSubtree(cloneMindmapNode(found));
					}
					return;
				}
				if (lower === "x" && writable && focusedNodeId && focusedNodeId !== doc.root.id) {
					const found = findNode(doc.root, focusedNodeId);
					if (found) {
						event.preventDefault();
						setClipboardSubtree(cloneMindmapNode(found));
						const res = deleteNode(doc, focusedNodeId);
						if (res) applyMutation(res.document, res.label, res.nextSelectedId, true);
					}
					return;
				}
				if (lower === "v" && writable && focusedNodeId && clipboardSubtree) {
					event.preventDefault();
					const pasted = pasteSubtree(doc, focusedNodeId, clipboardSubtree);
					if (pasted) {
						applyMutation(pasted.document, pasted.label, pasted.pastedId, true);
					}
					return;
				}
				return;
			}

			if (event.altKey && writable && focusedNodeId && focusedNodeId !== doc.root.id) {
				if (event.key === "ArrowUp") {
					event.preventDefault();
					const res = reorderSibling(doc, focusedNodeId, -1);
					if (res) applyMutation(res.document, res.label, focusedNodeId, true);
					return;
				}
				if (event.key === "ArrowDown") {
					event.preventDefault();
					const res = reorderSibling(doc, focusedNodeId, 1);
					if (res) applyMutation(res.document, res.label, focusedNodeId, true);
					return;
				}
			}

			switch (event.key) {
				case "ArrowUp":
				case "ArrowDown":
				case "ArrowLeft":
				case "ArrowRight": {
					event.preventDefault();
					const dir =
						event.key === "ArrowUp"
							? "up"
							: event.key === "ArrowDown"
								? "down"
								: event.key === "ArrowLeft"
									? "left"
									: "right";
					const nextId = navigateMindmapNode(doc, layoutResult, focusedNodeId, dir);
					setSelectedNodeId(nextId);
					pendingNodeFocusRef.current = nextId;
					break;
				}
				case "Tab": {
					if (!writable) return;
					event.preventDefault();
					if (event.shiftKey) {
						if (focusedNodeId && focusedNodeId !== doc.root.id) {
							const res = promoteNode(doc, focusedNodeId);
							if (res.ok) applyMutation(res.document, res.label, focusedNodeId, true);
						}
					} else {
						const res = addChildNode(doc, focusedNodeId ?? doc.root.id);
						if (res) applyMutation(res.document, res.label, res.createdId, true);
					}
					break;
				}
				case "Enter": {
					if (!writable || !focusedNodeId) return;
					event.preventDefault();
					if (focusedNodeId === doc.root.id) {
						const res = addChildNode(doc, doc.root.id);
						if (res) applyMutation(res.document, res.label, res.createdId, true);
					} else {
						const res = addSiblingNode(doc, focusedNodeId);
						if (res) applyMutation(res.document, res.label, res.createdId, true);
					}
					break;
				}
				case "F2": {
					if (!writable || !focusedNodeId) return;
					event.preventDefault();
					startEditing(focusedNodeId);
					break;
				}
				case "Delete":
				case "Backspace": {
					if (!writable || !focusedNodeId || focusedNodeId === doc.root.id) return;
					event.preventDefault();
					const res = deleteNode(doc, focusedNodeId);
					if (res) applyMutation(res.document, res.label, res.nextSelectedId, true);
					break;
				}
				case " ": {
					if (!focusedNodeId || focusedNodeId === doc.root.id) return;
					const node = findNode(doc.root, focusedNodeId);
					if (!node || node.children.length === 0) return;
					event.preventDefault();
					if (writable) {
						const toggled = toggleNodeCollapsed(doc, focusedNodeId);
						if (toggled) applyMutation(toggled.document, toggled.label, focusedNodeId, true);
					}
					break;
				}
				case "Escape": {
					if (dragRef.current) {
						dragRef.current = null;
						setDragOverlay(null);
					}
					break;
				}
			}
		},
		[
			applyMutation,
			clipboardSubtree,
			doc,
			editingNodeId,
			handleRedo,
			handleUndo,
			layoutResult,
			selectedNodeId,
			startEditing,
			writable,
		],
	);

	// Global pointer listeners during active node drag, cross-link drag, or canvas pan.
	useEffect(() => {
		const clientToWorld = (clientX: number, clientY: number, tr: MindmapViewportTransform) => {
			const rect = viewportRef.current?.getBoundingClientRect();
			const left = rect?.left ?? 0;
			const top = rect?.top ?? 0;
			return {
				x: (clientX - left - tr.panX) / tr.zoom,
				y: (clientY - top - tr.panY) / tr.zoom,
			};
		};

		const onPointerMove = (ev: PointerEvent) => {
			const drag = dragRef.current;
			if (!drag || ev.pointerId !== drag.pointerId) return;

			const dxPx = ev.clientX - drag.startClientX;
			const dyPx = ev.clientY - drag.startClientY;
			if (!drag.moved && Math.hypot(dxPx, dyPx) > 4) {
				drag.moved = true;
			}

			if (drag.kind === "pan") {
				if (!drag.moved) return;
				setTransform((prev) => ({
					...prev,
					panX: Math.round((drag.startPanX + dxPx) * 10) / 10,
					panY: Math.round((drag.startPanY + dyPx) * 10) / 10,
				}));
				return;
			}

			const world = clientToWorld(ev.clientX, ev.clientY, transform);
			drag.currentWorldX = world.x;
			drag.currentWorldY = world.y;

			if (drag.kind === "crosslink" && drag.nodeId) {
				const hit = findHitNode(layoutResult, world.x, world.y, drag.nodeId);
				drag.hoverTargetId = hit?.id ?? null;
				setDragOverlay({
					kind: "crosslink",
					nodeId: drag.nodeId,
					x: world.x,
					y: world.y,
					hoverTargetId: drag.hoverTargetId,
				});
				return;
			}

			if (drag.kind === "node" && drag.nodeId && drag.moved) {
				const nextX = (drag.startNodeX ?? 0) + dxPx / transform.zoom;
				const nextY = (drag.startNodeY ?? 0) + dyPx / transform.zoom;
				drag.currentWorldX = nextX;
				drag.currentWorldY = nextY;

				let validDropId: string | null = null;
				if (drag.nodeId !== doc.root.id) {
					const hit = findHitNode(layoutResult, nextX, nextY, drag.nodeId);
					const moving = findNode(doc.root, drag.nodeId);
					if (hit && moving && !isDescendantOrSelf(moving, hit.id)) {
						validDropId = hit.id;
					}
				}
				drag.hoverTargetId = validDropId;
				setDragOverlay({
					kind: "node",
					nodeId: drag.nodeId,
					x: nextX,
					y: nextY,
					hoverTargetId: validDropId,
				});
			}
		};

		const onPointerUp = (ev: PointerEvent) => {
			const drag = dragRef.current;
			if (!drag || ev.pointerId !== drag.pointerId) return;
			dragRef.current = null;
			setDragOverlay(null);

			if (drag.kind === "crosslink" && drag.nodeId && drag.hoverTargetId && writable) {
				const linked = addCrossLink(doc, drag.nodeId, drag.hoverTargetId);
				if (linked) {
					applyMutation(linked.document, linked.label);
				}
				return;
			}

			if (drag.kind === "node" && drag.nodeId && drag.moved && writable) {
				// Check if dropped onto any other node (including a descendant, which reparentNode safely rejects).
				const rawHit =
					drag.nodeId !== doc.root.id
						? findHitNode(layoutResult, drag.currentWorldX, drag.currentWorldY, drag.nodeId)
						: undefined;
				if (rawHit) {
					const reparented = reparentNode(doc, drag.nodeId, rawHit.id);
					if (reparented.ok) {
						applyMutation(reparented.document, reparented.label, drag.nodeId);
					}
					return;
				}
				const moved = moveNodePosition(doc, drag.nodeId, {
					x: drag.currentWorldX,
					y: drag.currentWorldY,
				});
				if (moved) {
					applyMutation(moved.document, moved.label, drag.nodeId);
				}
			}
		};

		window.addEventListener("pointermove", onPointerMove);
		window.addEventListener("pointerup", onPointerUp);
		window.addEventListener("pointercancel", onPointerUp);
		return () => {
			window.removeEventListener("pointermove", onPointerMove);
			window.removeEventListener("pointerup", onPointerUp);
			window.removeEventListener("pointercancel", onPointerUp);
		};
	}, [applyMutation, doc, layoutResult, transform, writable]);

	const handleViewportPointerDown = useCallback(
		(event: ReactPointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			const targetEl = event.target as HTMLElement | null;
			if (targetEl?.closest("[data-node-id]")) return;
			if (editingNodeId) commitInlineEdit();
			dragRef.current = {
				kind: "pan",
				pointerId: event.pointerId,
				startClientX: event.clientX,
				startClientY: event.clientY,
				startPanX: transform.panX,
				startPanY: transform.panY,
				currentWorldX: 0,
				currentWorldY: 0,
				moved: false,
				hoverTargetId: null,
			};
		},
		[commitInlineEdit, editingNodeId, transform.panX, transform.panY],
	);

	const handleViewportWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
		event.preventDefault();
		const rect = viewportRef.current?.getBoundingClientRect();
		const ox = event.clientX - (rect?.left ?? 0);
		const oy = event.clientY - (rect?.top ?? 0);
		const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
		setTransform((prev) => {
			const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(prev.zoom * factor * 1000) / 1000));
			const ratio = nextZoom / prev.zoom;
			return {
				zoom: nextZoom,
				panX: Math.round((ox - (ox - prev.panX) * ratio) * 10) / 10,
				panY: Math.round((oy - (oy - prev.panY) * ratio) * 10) / 10,
			};
		});
	}, []);

	const handleNodePointerDown = useCallback(
		(event: ReactPointerEvent<HTMLDivElement>, item: PositionedMindmapNode) => {
			if (event.button !== 0) return;
			const targetEl = event.target as HTMLElement | null;
			if (targetEl?.closest("textarea, input, button, a") || editingNodeId === item.id) {
				return;
			}
			event.stopPropagation();
			if (editingNodeId && editingNodeId !== item.id) {
				commitInlineEdit();
			}
			setSelectedNodeId(item.id);
			nodeElementsRef.current.get(item.id)?.focus({ preventScroll: true });

			if (!writable) return;

			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				dragRef.current = {
					kind: "crosslink",
					pointerId: event.pointerId,
					startClientX: event.clientX,
					startClientY: event.clientY,
					startPanX: transform.panX,
					startPanY: transform.panY,
					nodeId: item.id,
					currentWorldX: item.x,
					currentWorldY: item.y,
					moved: true,
					hoverTargetId: null,
				};
				setDragOverlay({
					kind: "crosslink",
					nodeId: item.id,
					x: item.x,
					y: item.y,
					hoverTargetId: null,
				});
				return;
			}

			dragRef.current = {
				kind: "node",
				pointerId: event.pointerId,
				startClientX: event.clientX,
				startClientY: event.clientY,
				startPanX: transform.panX,
				startPanY: transform.panY,
				nodeId: item.id,
				startNodeX: item.x,
				startNodeY: item.y,
				currentWorldX: item.x,
				currentWorldY: item.y,
				moved: false,
				hoverTargetId: null,
			};
		},
		[commitInlineEdit, editingNodeId, transform.panX, transform.panY, writable],
	);

	const handleNodeBodyClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
		const anchor = (event.target as HTMLElement | null)?.closest("a");
		if (!anchor) return;
		const href = anchor.getAttribute("href") ?? "";
		event.preventDefault();
		event.stopPropagation();
		if (/^(?:https?:|mailto:)/i.test(href)) {
			window.open(href, "_blank", "noopener,noreferrer");
		}
	}, []);

	const allFlattened = useMemo(() => flattenAllNodes(doc.root), [doc.root]);
	const moveTargets = useMemo(
		() => (selectedNodeId ? validReparentTargets(doc, selectedNodeId) : []),
		[doc, selectedNodeId],
	);
	const currentNodeLinks = useMemo(
		() => (selectedNodeId ? linksForNode(doc, selectedNodeId) : []),
		[doc, selectedNodeId],
	);
	const availableLinkTargets = useMemo(() => {
		if (!selectedNodeId) return [];
		return allFlattened.filter((entry) => {
			if (entry.node.id === selectedNodeId) return false;
			return !doc.links.some(
				(l) =>
					(l.from === selectedNodeId && l.to === entry.node.id) ||
					(l.from === entry.node.id && l.to === selectedNodeId),
			);
		});
	}, [allFlattened, doc.links, selectedNodeId]);

	useEffect(() => {
		if (availableLinkTargets.length === 0) {
			setLinkTargetChoice("");
		} else if (!availableLinkTargets.some((e) => e.node.id === linkTargetChoice)) {
			setLinkTargetChoice(availableLinkTargets[0]!.node.id);
		}
	}, [availableLinkTargets, linkTargetChoice]);

	const serializedYaml = useMemo(() => serializeMindmapYaml(doc), [doc]);
	const hasAnyManualPos = useMemo(() => hasManualPositions(doc.root), [doc.root]);

	const sourceNodeForLinkDrag =
		dragOverlay?.kind === "crosslink" ? layoutResult.nodeById.get(dragOverlay.nodeId) : undefined;

	const statusText = !writable
		? t("readOnly")
		: saveStatus === "saving"
			? t("saving")
			: saveStatus === "unsaved"
				? t("unsaved")
				: saveStatus === "saved"
					? t("saved")
					: undefined;

	useEffect(() => {
		const rootEl = editorRootRef.current;
		if (!rootEl) return;
		const onRootKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const targetEl = event.target as HTMLElement | null;
			if (
				targetEl &&
				(targetEl.tagName === "INPUT" ||
					targetEl.tagName === "TEXTAREA" ||
					targetEl.tagName === "SELECT" ||
					targetEl.closest('[role="treeitem"]'))
			) {
				return;
			}
			if (event.ctrlKey || event.metaKey) {
				const lower = event.key.toLowerCase();
				if (lower === "z") {
					event.preventDefault();
					if (event.shiftKey) handleRedo();
					else handleUndo();
				} else if (lower === "y") {
					event.preventDefault();
					handleRedo();
				}
			}
		};
		rootEl.addEventListener("keydown", onRootKeyDown);
		return () => rootEl.removeEventListener("keydown", onRootKeyDown);
	}, [handleRedo, handleUndo]);

	return (
		<div
			className={styles.editorRoot}
			data-mindmap-editor=""
			data-mindmap-layout={doc.layout}
			data-mindmap-scheme={scheme}
			data-mindmap-status={saveStatus}
			ref={editorRootRef}
		>
			<div aria-label={t("paneTitle")} className={styles.toolbar} role="toolbar">
				<SegmentedControl.Root<MindmapLayout>
					aria-label={t("layoutLabel")}
					density="compact"
					onValueChange={([val]) => {
						if (val) handleLayoutSwitch(val);
					}}
					value={[doc.layout]}
				>
					<SegmentedControl.Item data-mindmap-layout-option="horizontal-tree" value="horizontal-tree">
						{t("layoutHorizontal")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="vertical-tree" value="vertical-tree">
						{t("layoutVertical")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="radial" value="radial">
						{t("layoutRadial")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="force-directed" value="force-directed">
						{t("layoutForce")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>

				<div className={styles.toolbarGroup}>
					<IconButton
						aria-label={t("zoomOut")}
						data-mindmap-zoom-out=""
						onClick={() => handleZoomStep(1 / ZOOM_FACTOR)}
						title={t("zoomOut")}
					>
						<span aria-hidden="true">−</span>
					</IconButton>
					<span className={styles.zoomReadout} data-mindmap-zoom="">
						{Math.round(transform.zoom * 100)}%
					</span>
					<IconButton
						aria-label={t("zoomIn")}
						data-mindmap-zoom-in=""
						onClick={() => handleZoomStep(ZOOM_FACTOR)}
						title={t("zoomIn")}
					>
						<span aria-hidden="true">+</span>
					</IconButton>
					<Button density="compact" data-mindmap-zoom-fit="" hierarchy="secondary" onClick={() => handleFit()}>
						{t("zoomFit")}
					</Button>
					{writable ? (
						<IconButton
							aria-label={t("resetPositions")}
							data-mindmap-reset-positions=""
							disabled={!hasAnyManualPos}
							onClick={() => {
								const reset = resetNodePositions(doc);
								if (reset) applyMutation(reset.document, reset.label);
							}}
							title={t("resetPositions")}
						>
							<RestartAltIcon />
						</IconButton>
					) : null}
				</div>

				{writable ? (
					<div className={styles.toolbarGroup}>
						<IconButton
							aria-label={t("undo")}
							data-mindmap-undo=""
							disabled={history.undoStack.length === 0}
							onClick={handleUndo}
							title={t("undo")}
						>
							<UndoIcon />
						</IconButton>
						<IconButton
							aria-label={t("redo")}
							data-mindmap-redo=""
							disabled={history.redoStack.length === 0}
							onClick={handleRedo}
							title={t("redo")}
						>
							<RedoIcon />
						</IconButton>
						<Button
							density="compact"
							data-mindmap-add-child=""
							disabled={!selectedNodeId}
							hierarchy="secondary"
							onClick={() => handleAddChild(true)}
						>
							<SubdirectoryArrowRightIcon />
							{t("addChild")}
						</Button>
						<Button
							density="compact"
							data-mindmap-add-sibling=""
							disabled={!selectedNodeId || selectedNodeId === doc.root.id}
							hierarchy="secondary"
							onClick={() => handleAddSibling(true)}
						>
							<AddIcon />
							{t("addSibling")}
						</Button>
						<IconButton
							aria-label={t("editNode")}
							data-mindmap-edit-node=""
							disabled={!selectedNodeId}
							onClick={() => selectedNodeId && startEditing(selectedNodeId)}
							title={t("editNode")}
						>
							<EditIcon />
						</IconButton>
						<IconButton
							aria-label={t("deleteNode")}
							data-mindmap-delete-node=""
							disabled={!selectedNodeId || selectedNodeId === doc.root.id}
							onClick={() => handleDeleteSelected(true)}
							title={t("deleteNode")}
						>
							<DeleteIcon />
						</IconButton>

						<Popover.Root popup={movePopup}>
							<Popover.Trigger
								render={
									<Button
										density="compact"
										data-mindmap-move-trigger=""
										disabled={!selectedNodeId || selectedNodeId === doc.root.id}
										hierarchy="secondary"
									/>
								}
							>
								<MoveUpIcon />
								{t("moveNode")}
							</Popover.Trigger>
							<Popover.Portal>
								<Popover.Positioner align="start" side="bottom" sideOffset={4}>
									<Popover.Popup aria-label={t("moveNodeHeading")} className={styles.popoverBody}>
										<h4 className={styles.popoverHeading}>{t("moveNodeHeading")}</h4>
										{moveTargets.length === 0 ? (
											<RowNote>{t("noMoveTargets")}</RowNote>
										) : (
											<div className={styles.targetList}>
												{moveTargets.map((entry) => (
													<button
														className={styles.targetOption}
														data-mindmap-move-option={entry.node.id}
														key={entry.node.id}
														onClick={() => {
															if (!selectedNodeId) return;
															const moved = reparentNode(doc, selectedNodeId, entry.node.id);
															if (moved.ok) {
																movePopup.onOpenChange(false);
																applyMutation(moved.document, moved.label, selectedNodeId, true);
															}
														}}
														style={{
															paddingInlineStart: `${8 + entry.depth * 12}px`,
														}}
														type="button"
													>
														{describeNodeTitle(entry.node)}
													</button>
												))}
											</div>
										)}
									</Popover.Popup>
								</Popover.Positioner>
							</Popover.Portal>
						</Popover.Root>

						<Popover.Root popup={linksPopup}>
							<Popover.Trigger
								render={
									<Button
										density="compact"
										data-mindmap-links-trigger=""
										disabled={!selectedNodeId}
										hierarchy="secondary"
									/>
								}
							>
								<LinkIcon />
								{t("crossLinks")}
							</Popover.Trigger>
							<Popover.Portal>
								<Popover.Positioner align="start" side="bottom" sideOffset={4}>
									<Popover.Popup aria-label={t("crossLinksHeading")} className={styles.popoverBody}>
										<h4 className={styles.popoverHeading}>{t("crossLinksHeading")}</h4>
										<RowNote>{t("startPointerLink")}</RowNote>
										{currentNodeLinks.length === 0 ? (
											<RowNote>{t("noCrossLinks")}</RowNote>
										) : (
											<div className={styles.targetList}>
												{currentNodeLinks.map((link) => {
													const fromTitle = describeNodeTitle(findNode(doc.root, link.from));
													const toTitle = describeNodeTitle(findNode(doc.root, link.to));
													return (
														<div
															className={styles.linkRow}
															data-mindmap-link-row={`${link.from}->${link.to}`}
															key={`${link.from}->${link.to}`}
														>
															<div className={styles.linkRowTop}>
																<span>
																	{fromTitle} → {toTitle}
																</span>
																<IconButton
																	aria-label={t("removeCrossLink")}
																	data-mindmap-remove-link={`${link.from}->${link.to}`}
																	onClick={() => {
																		const removed = removeCrossLink(doc, link.from, link.to);
																		if (removed) {
																			applyMutation(removed.document, removed.label);
																		}
																	}}
																	title={t("removeCrossLink")}
																>
																	<DeleteIcon />
																</IconButton>
															</div>
															<Input
																aria-label={t("crossLinkLabel")}
																onValueChange={(next) => {
																	const updated = updateCrossLinkLabel(doc, link.from, link.to, next);
																	if (updated) {
																		applyMutation(updated.document, updated.label);
																	}
																}}
																placeholder={t("crossLinkLabel")}
																value={link.label ?? ""}
															/>
														</div>
													);
												})}
											</div>
										)}

										{availableLinkTargets.length === 0 ? (
											<RowNote>{t("noLinkTargets")}</RowNote>
										) : (
											<>
												<Field.Root>
													<Field.Label>{t("crossLinkTarget")}</Field.Label>
													<select
														aria-label={t("crossLinkTarget")}
														className={styles.nativeSelect}
														data-mindmap-link-target-select=""
														onChange={(e) => setLinkTargetChoice(e.target.value)}
														value={linkTargetChoice}
													>
														{availableLinkTargets.map((entry) => (
															<option key={entry.node.id} value={entry.node.id}>
																{describeNodeTitle(entry.node)}
															</option>
														))}
													</select>
												</Field.Root>
												<Field.Root>
													<Field.Label>{t("crossLinkLabel")}</Field.Label>
													<Input
														data-mindmap-link-label-input=""
														onValueChange={setLinkLabelInput}
														placeholder={t("crossLinkLabel")}
														value={linkLabelInput}
													/>
												</Field.Root>
												<Button
													density="compact"
													data-mindmap-add-link=""
													disabled={!selectedNodeId || !linkTargetChoice}
													onClick={() => {
														if (!selectedNodeId || !linkTargetChoice) return;
														const added = addCrossLink(
															doc,
															selectedNodeId,
															linkTargetChoice,
															linkLabelInput,
														);
														if (added) {
															setLinkLabelInput("");
															applyMutation(added.document, added.label);
														}
													}}
												>
													{t("addCrossLink")}
												</Button>
											</>
										)}
									</Popover.Popup>
								</Popover.Positioner>
							</Popover.Portal>
						</Popover.Root>
					</div>
				) : null}

				<div className={styles.toolbarSpacer} />

				{statusText ? (
					<span
						className={styles.statusBadge}
						data-mindmap-status-badge=""
						data-tone={!writable ? "warning" : undefined}
					>
						{statusText}
					</span>
				) : null}

				<div className={styles.toolbarGroup}>
					<Popover.Root popup={exportPopup}>
						<Popover.Trigger
							render={<Button density="compact" data-mindmap-export-trigger="" hierarchy="secondary" />}
						>
							<DownloadIcon />
							{t("exportMenu")}
						</Popover.Trigger>
						<Popover.Portal>
							<Popover.Positioner align="end" side="bottom" sideOffset={4}>
								<Popover.Popup aria-label={t("exportMenu")} className={styles.popoverBody}>
									<Button density="compact" data-mindmap-export-svg="" onClick={handleExportSvg}>
										{t("exportSvg")}
									</Button>
									<Button
										density="compact"
										data-mindmap-export-png=""
										hierarchy="secondary"
										onClick={() => void handleExportPng()}
									>
										{t("exportPng")}
									</Button>
								</Popover.Popup>
							</Popover.Positioner>
						</Popover.Portal>
					</Popover.Root>

					<Button
						aria-pressed={showSource}
						density="compact"
						data-mindmap-source-toggle=""
						hierarchy="secondary"
						onClick={() => setShowSource((s) => !s)}
					>
						<CodeIcon />
						{showSource ? t("hideSource") : t("toggleSource")}
					</Button>

					{onOpenInFiles ? (
						<Button density="compact" data-mindmap-open-files="" hierarchy="secondary" onClick={onOpenInFiles}>
							<OpenInNewIcon />
							{t("openInFiles")}
						</Button>
					) : null}
				</div>
			</div>

			{conflict ? (
				<div className={styles.banner} data-mindmap-conflict={conflict.reason} role="alert">
					<span>
						{conflict.reason === "missing"
							? t("missingBanner")
							: conflict.reason === "busy"
								? t("busyBanner")
								: t("conflictBanner")}
					</span>
					<div className={styles.bannerActions}>
						<Button density="compact" data-mindmap-reload-disk="" onClick={onReloadDisk}>
							<RefreshIcon />
							{t("reloadDisk")}
						</Button>
						{conflict.reason === "stale" && conflict.remoteRevision ? (
							<Button
								density="compact"
								data-mindmap-overwrite-disk=""
								hierarchy="secondary"
								onClick={() => {
									const nextExpected = conflict.remoteRevision!;
									setConflict(null);
									void commitSave(latestYamlRef.current, nextExpected);
								}}
							>
								{t("overwriteDisk")}
							</Button>
						) : conflict.reason === "busy" ? (
							<Button
								density="compact"
								data-mindmap-retry-save=""
								hierarchy="secondary"
								onClick={() => {
									setConflict(null);
									void commitSave(latestYamlRef.current, baseRevisionRef.current);
								}}
							>
								{t("retrySave")}
							</Button>
						) : null}
						{onOpenInFiles ? (
							<Button density="compact" hierarchy="secondary" onClick={onOpenInFiles}>
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</div>
			) : null}

			{saveError ? (
				<div className={styles.banner} data-mindmap-save-refused="" role="alert">
					<span>
						{t("saveRefused")} ({saveError})
					</span>
					<div className={styles.bannerActions}>
						<Button
							density="compact"
							data-mindmap-retry-save=""
							onClick={() => void commitSave(latestYamlRef.current, baseRevisionRef.current)}
						>
							{t("retrySave")}
						</Button>
						<Button density="compact" hierarchy="secondary" onClick={onReloadDisk}>
							{t("reloadDisk")}
						</Button>
					</div>
				</div>
			) : null}

			<ErrorLine text={exportError} />

			<div className={styles.workspaceSplit}>
				<div
					className={styles.canvasViewport}
					data-creating-link={dragOverlay?.kind === "crosslink" ? "true" : undefined}
					data-mindmap-viewport=""
					onPointerDown={handleViewportPointerDown}
					onWheel={handleViewportWheel}
					ref={viewportRef}
				>
					<svg aria-hidden="true" className={styles.connectorSvg} data-mindmap-svg="">
						<defs>
							<marker
								id={`${svgMarkerId}-arrow`}
								markerHeight="6"
								markerWidth="6"
								orient="auto"
								refX="8"
								refY="0"
								viewBox="0 -5 10 10"
							>
								<path className={styles.crossArrow} d="M0,-4.5L10,0L0,4.5" />
							</marker>
						</defs>
						<g
							data-mindmap-zoom-layer=""
							transform={`translate(${transform.panX}, ${transform.panY}) scale(${transform.zoom})`}
						>
							<g data-layer="tree-edges">
								{layoutResult.treeEdges.map((edge) => (
									<path className={styles.treeEdge} d={edge.path} data-tree-edge={edge.key} key={edge.key} />
								))}
							</g>
							<g data-layer="cross-links">
								{layoutResult.crossLinks.map((link) => {
									const pillW = link.label ? Math.max(32, estimateTextLinePx(link.label) + 14) : 0;
									return (
										<g data-crosslink={link.key} key={link.key}>
											<path
												className={styles.crossEdge}
												d={link.path}
												markerEnd={`url(#${svgMarkerId}-arrow)`}
											/>
											{link.label ? (
												<>
													<rect
														className={styles.crossLabelPill}
														height="20"
														rx="10"
														width={pillW}
														x={link.labelX - pillW / 2}
														y={link.labelY - 15}
													/>
													<text
														className={styles.crossLabelText}
														textAnchor="middle"
														x={link.labelX}
														y={link.labelY}
													>
														{link.label}
													</text>
												</>
											) : null}
										</g>
									);
								})}
							</g>
							{sourceNodeForLinkDrag && dragOverlay?.kind === "crosslink" ? (
								<line
									className={styles.linkPreview}
									data-mindmap-link-preview=""
									x1={sourceNodeForLinkDrag.x}
									x2={dragOverlay.x}
									y1={sourceNodeForLinkDrag.y}
									y2={dragOverlay.y}
								/>
							) : null}
						</g>
					</svg>

					<div
						aria-label={t("paneTitle")}
						className={styles.nodeLayer}
						role="tree"
						style={{
							transform: `translate(${transform.panX}px, ${transform.panY}px) scale(${transform.zoom})`,
						}}
					>
						{layoutResult.nodes.map((item) => {
							const isSelected = selectedNodeId === item.id;
							const isEditing = editingNodeId === item.id;
							const isRoot = item.depth === 0;
							const hasChildren = item.node.children.length > 0;
							const displayX =
								dragOverlay?.kind === "node" && dragOverlay.nodeId === item.id ? dragOverlay.x : item.x;
							const displayY =
								dragOverlay?.kind === "node" && dragOverlay.nodeId === item.id ? dragOverlay.y : item.y;
							const isDropTarget = dragOverlay?.kind === "node" && dragOverlay.hoverTargetId === item.id;
							const isLinkTarget = dragOverlay?.kind === "crosslink" && dragOverlay.hoverTargetId === item.id;

							return (
								<div
									aria-expanded={hasChildren && !isRoot ? !item.node.collapsed : undefined}
									aria-label={describeNodeTitle(item.node)}
									aria-level={item.depth + 1}
									aria-selected={isSelected}
									className={styles.nodeCard}
									data-drop-target={isDropTarget ? "true" : undefined}
									data-link-target={isLinkTarget ? "true" : undefined}
									data-node-id={item.id}
									data-readonly={!writable ? "true" : undefined}
									data-root={isRoot ? "true" : undefined}
									data-selected={isSelected ? "true" : undefined}
									key={item.id}
									onClick={handleNodeBodyClick}
									onDoubleClick={(e) => {
										e.stopPropagation();
										if (writable) startEditing(item.id);
									}}
									onFocus={() => {
										if (selectedNodeId !== item.id) setSelectedNodeId(item.id);
									}}
									onKeyDown={handleCanvasKeyDown}
									onPointerDown={(e) => handleNodePointerDown(e, item)}
									ref={(el) => {
										if (el) nodeElementsRef.current.set(item.id, el);
										else nodeElementsRef.current.delete(item.id);
									}}
									role="treeitem"
									style={{
										left: `${Math.round((displayX - item.width / 2) * 10) / 10}px`,
										top: `${Math.round((displayY - item.height / 2) * 10) / 10}px`,
										width: `${isEditing ? Math.max(item.width, 200) : item.width}px`,
										minHeight: `${item.height}px`,
									}}
									tabIndex={isSelected || (!selectedNodeId && isRoot) ? 0 : -1}
								>
									{isEditing ? (
										<div className={styles.inlineEditorWrap}>
											<textarea
												aria-label={t("nodeEditorLabel")}
												className={styles.inlineTextarea}
												data-node-editor={item.id}
												onChange={(e) => setEditingDraft(e.target.value)}
												onKeyDown={(e) => {
													if (e.key === "Escape") {
														e.preventDefault();
														e.stopPropagation();
														cancelInlineEdit();
													} else if (e.key === "Enter" && !e.shiftKey) {
														e.preventDefault();
														e.stopPropagation();
														commitInlineEdit();
													}
												}}
												ref={inlineTextareaRef}
												value={editingDraft}
											/>
											<div className={styles.inlineEditorActions}>
												<Button
													density="compact"
													hierarchy="secondary"
													onClick={(e) => {
														e.stopPropagation();
														cancelInlineEdit();
													}}
												>
													{t("cancelEdit")}
												</Button>
												<Button
													density="compact"
													data-node-editor-apply=""
													onClick={(e) => {
														e.stopPropagation();
														commitInlineEdit();
													}}
												>
													{t("applyEdit")}
												</Button>
											</div>
										</div>
									) : (
										<>
											<div className={styles.nodeBody}>
												<CompactMarkdown text={item.node.text} />
											</div>
											{hasChildren && !isRoot && writable ? (
												<button
													aria-label={item.node.collapsed ? t("expandBranch") : t("collapseBranch")}
													className={styles.collapseButton}
													data-node-collapse={item.id}
													onClick={(e) => {
														e.stopPropagation();
														const toggled = toggleNodeCollapsed(doc, item.id);
														if (toggled) {
															applyMutation(toggled.document, toggled.label, item.id, true);
														}
													}}
													title={item.node.collapsed ? t("expandBranch") : t("collapseBranch")}
													type="button"
												>
													{item.node.collapsed ? `+${item.hiddenChildCount}` : "−"}
												</button>
											) : item.hiddenChildCount > 0 ? (
												<span className={styles.collapseButton} aria-hidden="true">
													+{item.hiddenChildCount}
												</span>
											) : null}
										</>
									)}
								</div>
							);
						})}
					</div>
				</div>

				{showSource ? (
					<pre className={styles.sourceDrawer} data-mindmap-source="" data-selectable="">
						{serializedYaml}
					</pre>
				) : null}
			</div>

			<div className={styles.shortcutBar} data-mindmap-shortcuts="">
				{t("shortcutsHint")}
			</div>
		</div>
	);
}
