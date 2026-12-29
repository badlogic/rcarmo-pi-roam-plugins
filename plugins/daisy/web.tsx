// Web facet for `rcarmo.daisy`: the Daisy session side pane (machine picker, scan
// controls, sunburst, largest entries), commands and personal preferences.

import { Button, Field, IconButton, Input, Search, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	callerKeyOf,
	contribute,
	defineFacet,
	type SessionId,
	Translations,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	CheckRow,
	CloseSmallIcon,
	type Command,
	command,
	ErrorLine,
	type Held,
	pageHold,
	RowList,
	RowNote,
	SettingsIcon,
	useAction,
	useCommand,
	useEvents,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { FilePane, FilesPane } from "@earendil-works/pi-roam/v1/web/files";
import { openModalRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { preferenceSection, usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	type SidePartProps,
	sidePart,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { cursorColor } from "../../shared/presence-cursor/presence-cursor.tsx";
import { type SendTarget, usePaneSend } from "../../shared/send-to-agent/send-to-agent.tsx";
import { resolveZoomPath, Sunburst, type SunburstNode } from "../../shared/sunburst/sunburst.tsx";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyLivePreference,
	DaisyPaneClose,
	DaisyPanePreference,
	DaisyPollPreference,
	DaisySession,
	type DaisyShared,
	type DaisyTarget,
	flatToTree,
	formatBytes,
	largestEntries,
	listSegments,
	MAX_DEPTH,
	messages,
	type ScanResult,
	type SegmentSort,
	segmentInfos,
	type TreeNode,
} from "./contract.ts";
import { DaisyPane } from "./contract.web.ts";
import styles from "./daisy.module.css";
import { DaisyIcon } from "./icon.tsx";
import { daisyPlugin } from "./plugin.ts";
import { watchKey } from "./updates.ts";

export { DaisyIcon } from "./icon.tsx";

const PROGRESS_READ = ["progress"] as const;
const SHARED_READ = ["shared"] as const;
const CURRENT_PREFS = ["current"] as const;
const CLOSE_READ = [] as const;

function PaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(DaisyPaneClose, tabs ? { session } : undefined, CLOSE_READ);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, () => {
		if (!tabs) return;
		const ids = closableSidePaneIds(tabs.views, DaisyPane.part);
		if (ids.length > 0) tabs.close(ids);
	});
	return null;
}

export const OpenDaisyPaneCommand: Command = {
	id: daisyPlugin.id("open-pane"),
	title: messages.message("commandOpenPane"),
	icon: DaisyIcon,
};

export const OpenDaisySettingsCommand: Command = {
	id: daisyPlugin.id("open-settings"),
	title: messages.message("commandOpenSettings"),
	icon: SettingsIcon,
};

function DaisySessionCommands({ open }: SideCommandsProps<undefined>) {
	useCommand(OpenDaisyPaneCommand, () => open());
	return null;
}

function makeDaisySidePart(inMenu: boolean): SessionPart {
	return sidePart({
		token: DaisyPane,
		title: messages.message("paneTitle"),
		icon: DaisyIcon,
		component: DaisySidePane,
		tabName: PaneCloseWatcher,
		route: { parse: () => ({ value: undefined, inner: [] }), format: () => [] },
		opens: inMenu ? "menu" : "open",
		...(inMenu ? { commands: DaisySessionCommands } : {}),
	});
}

const MENU_PARTS: readonly SessionPart[] = [makeDaisySidePart(true)];
const HIDDEN_PARTS: readonly SessionPart[] = [makeDaisySidePart(false)];

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);

	let setMenuInParts: ((inMenu: boolean) => void) | undefined;
	contribute(host, daisyPlugin.id("session-parts"), (contribSelf) => {
		let currentInMenu = true;
		const partsCell = contribSelf.writable<readonly SessionPart[]>(MENU_PARTS);
		setMenuInParts = (inMenu) => {
			if (currentInMenu === inMenu) return;
			currentInMenu = inMenu;
			partsCell.set(inMenu ? MENU_PARTS : HIDDEN_PARTS);
		};
		contribSelf.contribute(SessionParts, partsCell);
	});

	const handleMenuChange = (on: boolean) => setMenuInParts?.(on);
	const DaisyPageHold = () => <DaisyPreferenceFollower onChange={handleMenuChange} />;
	pageHold(self, DaisyPageHold);

	command(self, OpenDaisyPaneCommand);
	command(self, OpenDaisySettingsCommand);

	preferenceSection(self, {
		name: "daisy",
		title: messages.message("sectionTitle"),
		icon: DaisyIcon,
		component: DaisyPreferenceSection,
	});
});

function DaisyPreferenceFollower({ onChange }: { readonly onChange: (enabled: boolean) => void }) {
	const hold = useHeld(MyPreferences, { key: DaisyPanePreference.name }, CURRENT_PREFS);
	let enabled = DaisyPanePreference.default;
	if (hold.kind === "ready" && hold.held.data.current != null) {
		enabled = readPreferenceValue(DaisyPanePreference, hold.held.data.current);
	}
	useLayoutEffect(() => {
		onChange(enabled);
	}, [enabled, onChange]);
	useCommand(OpenDaisySettingsCommand, () => openModalRoute(MeModalRoute, ["daisy"]));
	return null;
}

function DaisyPreferenceSection() {
	const { t } = useMessages(messages);
	const [enabled, setEnabled] = usePreference(DaisyPanePreference);
	const [depth, setDepth] = usePreference(DaisyDepthPreference);
	const [poll, setPoll] = usePreference(DaisyPollPreference);
	const [live, setLive] = usePreference(DaisyLivePreference);
	const action = useAction();
	return (
		<div data-daisy-settings="">
			<Stack gap="medium">
				<RowNote>{t("sectionLead")}</RowNote>
				<RowList>
					<CheckRow
						checked={live}
						data={{ "data-daisy-live-checkbox": "" }}
						description={t("liveDescription")}
						disabled={action.pending}
						label={t("liveLabel")}
						onChange={(next) => void action.run((ctx) => setLive(next, ctx))}
					/>
					<CheckRow
						checked={enabled}
						data={{ "data-daisy-pane-checkbox": "" }}
						description={t("paneDescription")}
						disabled={action.pending}
						label={t("paneLabel")}
						onChange={(next) => void action.run((ctx) => setEnabled(next, ctx))}
					/>
				</RowList>
				<Field.Root>
					<Field.Label>{t("defaultDepthLabel")}</Field.Label>
					<SegmentedControl.Root
						aria-label={t("defaultDepthLabel")}
						density="compact"
						onValueChange={([next]) => {
							if (next) void action.run((ctx) => setDepth(Number(next), ctx));
						}}
						value={[`${depth}`]}
					>
						{[3, 6, 9, 12].map((value) => (
							<SegmentedControl.Item key={value} value={`${value}`}>
								{value}
							</SegmentedControl.Item>
						))}
					</SegmentedControl.Root>
				</Field.Root>
				<Field.Root>
					<Field.Label>{t("pollLabel")}</Field.Label>
					<SegmentedControl.Root
						aria-label={t("pollLabel")}
						density="compact"
						onValueChange={([next]) => {
							if (next !== undefined)
								void action.run((ctx) => setPoll(Number(next) as 0 | 15 | 30 | 60 | 120 | 300, ctx));
						}}
						value={[`${poll}`]}
					>
						<SegmentedControl.Item value="0">{t("pollOff")}</SegmentedControl.Item>
						<SegmentedControl.Item value="15">{t("poll15")}</SegmentedControl.Item>
						<SegmentedControl.Item value="30">{t("poll30")}</SegmentedControl.Item>
						<SegmentedControl.Item value="60">{t("poll60")}</SegmentedControl.Item>
						<SegmentedControl.Item value="120">{t("poll120")}</SegmentedControl.Item>
						<SegmentedControl.Item value="300">{t("poll300")}</SegmentedControl.Item>
					</SegmentedControl.Root>
				</Field.Root>
				<ErrorLine text={action.error} />
			</Stack>
		</div>
	);
}

type DaisyClient = Held<typeof DaisyAdmin, typeof PROGRESS_READ>["plain"];

export function DaisySidePane(props: Partial<SidePartProps<undefined>> & { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const hold = useHeld(DaisyAdmin, {}, PROGRESS_READ);
	const sessionHold = useHeld(DaisySession, { session: props.session }, SHARED_READ);
	if (hold.kind === "unavailable") {
		return (
			<div className={styles.pane} data-daisy-pane="unavailable">
				<div className={styles.paneInner}>
					<RowNote>{t("accessNone")}</RowNote>
				</div>
			</div>
		);
	}
	if (hold.kind === "loading") {
		return (
			<div className={styles.pane} data-daisy-pane="loading">
				<div className={styles.paneInner}>
					<LoadingStatus label={t("loadingMachines")} />
				</div>
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane} data-daisy-pane="failed">
				<div className={styles.paneInner}>
					<ErrorLine text={hold.error} />
				</div>
			</div>
		);
	}
	return (
		<DaisyPaneView
			session={props.session}
			client={hold.held.plain}
			progress={hold.held.data.progress}
			shared={sessionHold.kind === "ready" ? sessionHold.held.data.shared : undefined}
			sessionClient={sessionHold.kind === "ready" ? sessionHold.held.plain : undefined}
			sendTarget={props.conversation ? { session: props.session, conversation: props.conversation } : undefined}
		/>
	);
}

function toSunburst(node: TreeNode): SunburstNode {
	return {
		name: node.name,
		size: node.size,
		kind: node.kind,
		id: node.path,
		children: node.children.map(toSunburst),
	};
}

type DaisySessionClient = Held<typeof DaisySession, typeof SHARED_READ>["plain"];
type ScanSource = {
	readonly client: DaisyClient;
	readonly session: SessionId;
	readonly machine: string;
	readonly key: string;
};
type ShowShare = (text: string, segmentId?: string) => ReactNode;
const NO_ZOOM: readonly string[] = [];

export function DaisyPaneView({
	session,
	client,
	progress,
	shared,
	sessionClient,
	sendTarget,
}: {
	readonly session: SessionId;
	readonly client: DaisyClient;
	readonly progress: { readonly active: readonly { scanId: string; phase: string; entries: number }[] };
	readonly shared?: DaisyShared | undefined;
	readonly sessionClient?: DaisySessionClient | undefined;
	readonly sendTarget?: SendTarget | undefined;
}) {
	const { t } = useMessages(messages);
	const machines = useMachines(session);
	const [defaultDepth] = usePreference(DaisyDepthPreference);
	const [pollSeconds] = usePreference(DaisyPollPreference);
	const [live] = usePreference(DaisyLivePreference);
	const [kinds, setKinds] = useState<ReadonlyMap<string, DaisyTarget>>(new Map());
	const [machine, setMachine] = useState<string>();
	const [root, setRoot] = useState("~");
	const [depth, setDepth] = useState<number | undefined>(undefined);
	const [ignoreDefaults, setIgnoreDefaults] = useState(true);
	const [extraIgnores, setExtraIgnores] = useState("");
	const [oneFileSystem, setOneFileSystem] = useState(false);
	const [retained, setRetained] = useState<{ source: ScanSource; result: ScanResult }>();
	const [failure, setFailure] = useState<{ source: ScanSource; message: string }>();
	const [pending, setPending] = useState<{ source: ScanSource; scanId: string }>();
	const [hovered, setHovered] = useState<{ source: ScanSource; node: SunburstNode | null }>();
	const [selection, setSelection] = useState<{
		session: SessionId;
		key: string;
		path: string | null;
		zoom: readonly string[];
	}>();
	const [following, setFollowing] = useState(true);
	const [search, setSearch] = useState("");
	const [sort, setSort] = useState<SegmentSort>("size");
	const [visible, setVisible] = useState(true);
	const [now, setNow] = useState(() => Date.now());
	const scanSeq = useRef(0);
	const tab = useMemo(() => uuidv7(), []);
	const adoptedRevision = useRef(0);
	const autoScanned = useRef<ScanSource>(undefined);
	const inFlight = useRef<{ source: ScanSource; scanId: string }>(undefined);
	const currentSource = useRef<ScanSource>(undefined);

	const rows = machines.kind === "ready" ? machines.rows : [];
	const selected = rows.find((row) => row.machine === machine);
	const selectedMachine = selected?.machine;
	const selectedAccess = selected?.access;
	const canUse = selectedAccess === "use";
	const effectiveDepth = depth ?? defaultDepth;
	const extraList = useMemo(
		() =>
			extraIgnores
				.split(",")
				.map((pattern) => pattern.trim())
				.filter(Boolean)
				.slice(0, 50),
		[extraIgnores],
	);
	const rawRoot = root.trim() || "~";
	const viewKey = selectedMachine
		? watchKey(selectedMachine, rawRoot, {
				depth: effectiveDepth,
				ignoreDefaults,
				extraIgnores: extraList,
				oneFileSystem,
			})
		: "";
	// Use a new identity on every visit, including A → B → A. A previous visit's reply is not a cache.
	const source = useMemo<ScanSource | undefined>(
		() => (canUse && selectedMachine ? { client, session, machine: selectedMachine, key: viewKey } : undefined),
		[client, session, canUse, selectedMachine, viewKey],
	);
	const result = source && retained?.source === source ? retained.result : undefined;
	const error = source && failure?.source === source ? failure.message : undefined;
	const scanning = source && pending?.source === source ? pending.scanId : undefined;
	const currentSelection =
		source && selection?.session === session && selection.key === viewKey ? selection : undefined;
	const selectedPath = currentSelection?.path ?? null;
	const zoomPath = currentSelection?.zoom ?? NO_ZOOM;
	const hover = source && hovered?.source === source ? hovered.node : null;

	useLayoutEffect(() => {
		currentSource.current = source;
		return () => {
			currentSource.current = undefined;
		};
	}, [source]);

	useEffect(() => {
		setRetained((before) => (before?.source === source ? before : undefined));
		setFailure((before) => (before?.source === source ? before : undefined));
		setPending((before) => (before?.source === source ? before : undefined));
		setHovered((before) => (before?.source === source ? before : undefined));
		setSelection((before) =>
			source && before?.session === session && before.key === source.key ? before : undefined,
		);
		setSearch("");
	}, [source, session]);

	const firstMachine = rows[0]?.machine;
	useEffect(() => {
		// Pick a default once. If it disappears, don't apply its path to another machine.
		if (machine === undefined && firstMachine) setMachine(firstMachine);
	}, [machine, firstMachine]);

	const resetTargetOptions = useCallback(() => {
		setRoot("~");
		setDepth(undefined);
		setIgnoreDefaults(true);
		setExtraIgnores("");
		setOneFileSystem(false);
	}, []);
	useEffect(() => {
		if (!canUse) resetTargetOptions();
	}, [canUse, resetTargetOptions]);

	useEffect(() => {
		let liveFlag = true;
		client
			.targets({ workspace: session }, BACKGROUND_CONTEXT)
			.then((targets) => {
				if (liveFlag) setKinds(new Map(targets.map((target) => [target.machine, target])));
			})
			.catch(() => {});
		return () => {
			liveFlag = false;
		};
	}, [client, session]);

	useEffect(() => {
		const onVisibility = () => setVisible(document.visibilityState === "visible");
		onVisibility();
		document.addEventListener("visibilitychange", onVisibility);
		const tick = setInterval(() => setNow(Date.now()), 15_000);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			clearInterval(tick);
		};
	}, []);

	// Follow the shared view: adopt machine/root/options/zoom/selection as others present.
	useEffect(() => {
		const view = shared?.view;
		if (
			!following ||
			!view ||
			view.revision <= adoptedRevision.current ||
			machines.kind !== "ready" ||
			!machines.rows.some((row) => row.machine === view.machine && row.access === "use")
		)
			return;
		adoptedRevision.current = view.revision;
		setMachine(view.machine);
		setRoot(view.root);
		setDepth(view.depth);
		setIgnoreDefaults(view.ignoreDefaults);
		setExtraIgnores(view.extraIgnores.join(", "));
		setOneFileSystem(view.oneFileSystem);
		setSelection({
			session,
			key: watchKey(view.machine, view.root, view),
			path: view.selectedPath,
			zoom: view.zoomPath,
		});
	}, [shared?.view, following, machines, session]);

	const present = useCallback(
		(
			patch: Partial<{
				machine: string;
				root: string;
				depth: number;
				ignoreDefaults: boolean;
				extraIgnores: readonly string[];
				oneFileSystem: boolean;
				zoomPath: readonly string[];
				selectedPath: string | null;
			}>,
		) => {
			if (!following || !sessionClient || !selected) return;
			const proposed = {
				machine: patch.machine ?? selected.machine,
				root: (patch.root ?? root).trim() || "~",
				depth: patch.depth ?? effectiveDepth,
				ignoreDefaults: patch.ignoreDefaults ?? ignoreDefaults,
				extraIgnores: [...(patch.extraIgnores ?? extraList)],
				oneFileSystem: patch.oneFileSystem ?? oneFileSystem,
				zoomPath: [...(patch.zoomPath ?? zoomPath)],
				selectedPath: patch.selectedPath !== undefined ? patch.selectedPath : selectedPath,
			};
			const target = rows.find((row) => row.machine === proposed.machine);
			if (!target || target.access !== "use") return;
			const view = shared?.view;
			if (
				view &&
				view.machine === proposed.machine &&
				view.root === proposed.root &&
				view.depth === proposed.depth &&
				view.ignoreDefaults === proposed.ignoreDefaults &&
				view.oneFileSystem === proposed.oneFileSystem &&
				view.selectedPath === proposed.selectedPath &&
				JSON.stringify(view.extraIgnores) === JSON.stringify(proposed.extraIgnores) &&
				JSON.stringify(view.zoomPath) === JSON.stringify(proposed.zoomPath)
			) {
				return;
			}
			void sessionClient
				.setView({ ...proposed, revision: view?.revision ?? 0 }, BACKGROUND_CONTEXT)
				.then(({ revision, applied }) => {
					if (applied) adoptedRevision.current = Math.max(adoptedRevision.current, revision);
				})
				.catch(() => {});
		},
		[
			following,
			sessionClient,
			selected,
			rows,
			root,
			effectiveDepth,
			ignoreDefaults,
			extraList,
			oneFileSystem,
			zoomPath,
			selectedPath,
			shared?.view,
		],
	);

	// Presence + update lease: heartbeat while open; hidden panes lapse server-side.
	useEffect(() => {
		if (!sessionClient) return;
		const look = () => {
			void sessionClient
				.look(
					{
						tab,
						machine: source?.machine ?? "",
						root: source ? rawRoot : "",
						depth: effectiveDepth,
						ignoreDefaults,
						extraIgnores: source ? extraList : [],
						oneFileSystem,
						zoomPath: [...zoomPath],
						selectedPath,
						hoverPath: hover?.id ?? null,
						following,
						visible,
						live,
						pollSeconds,
					},
					BACKGROUND_CONTEXT,
				)
				.catch(() => {});
		};
		const debounce = setTimeout(look, 250);
		const heartbeat = setInterval(look, 10_000);
		return () => {
			clearTimeout(debounce);
			clearInterval(heartbeat);
		};
	}, [
		sessionClient,
		source,
		tab,
		rawRoot,
		effectiveDepth,
		ignoreDefaults,
		extraList,
		oneFileSystem,
		zoomPath,
		selectedPath,
		hover,
		following,
		visible,
		live,
		pollSeconds,
	]);

	useEffect(
		() => () => {
			void sessionClient?.leave({ tab }, BACKGROUND_CONTEXT).catch(() => {});
		},
		[sessionClient, tab],
	);

	const keepResult = useCallback((forSource: ScanSource, next: ScanResult) => {
		if (currentSource.current !== forSource || next.machine !== forSource.machine) return;
		setRetained((before) =>
			before?.source === forSource && before.result.scannedAt > next.scannedAt
				? before
				: { source: forSource, result: next },
		);
	}, []);

	// A shared update belongs only to its original workspace, raw root and scan options.
	const snapshot = shared?.snapshot;
	const snapshotId =
		snapshot?.requestKey === source?.key && snapshot?.machine === source?.machine ? snapshot?.scanId : undefined;
	const currentSharedId = useRef<string>(undefined);
	useLayoutEffect(() => {
		currentSharedId.current = snapshotId;
	}, [snapshotId]);
	useEffect(() => {
		if (!source || !snapshotId || result?.scanId === snapshotId) return;
		let active = true;
		void client
			.result({ workspace: source.session, machine: source.machine, scanId: snapshotId }, BACKGROUND_CONTEXT)
			.then((next) => {
				if (active && currentSharedId.current === snapshotId && next?.scanId === snapshotId)
					keepResult(source, next);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [snapshotId, source, result?.scanId, client, keepResult]);

	const currentPresent = useRef(present);
	useLayoutEffect(() => {
		currentPresent.current = present;
	}, [present]);
	const runScan = useCallback(async () => {
		if (!source || currentSource.current !== source || inFlight.current?.source === source) return;
		const scanId = `pane-${tab}-${++scanSeq.current}`;
		const attempt = { source, scanId };
		inFlight.current = attempt;
		setPending(attempt);
		setFailure(undefined);
		try {
			const next = await client.scan(
				{
					scanId,
					workspace: source.session,
					machine: source.machine,
					root: rawRoot,
					depth: effectiveDepth,
					ignoreDefaults,
					extraIgnores: extraList,
					oneFileSystem,
				},
				BACKGROUND_CONTEXT,
			);
			if (currentSource.current === source && next.machine === source.machine) {
				keepResult(source, next);
				currentPresent.current({});
			}
		} catch (err) {
			if (currentSource.current === source) {
				setFailure({ source, message: err instanceof Error ? err.message : t("scanFailed") });
			}
		} finally {
			if (inFlight.current === attempt) inFlight.current = undefined;
			setPending((before) => (before === attempt ? undefined : before));
		}
	}, [client, source, tab, rawRoot, effectiveDepth, ignoreDefaults, extraList, oneFileSystem, keepResult, t]);

	// Live panes scan once per visit; the server watcher/poller keeps it fresh after.
	useEffect(() => {
		if (!live || !visible || !source || scanning || result || autoScanned.current === source) return;
		const timer = setTimeout(() => {
			autoScanned.current = source;
			void runScan();
		}, 600);
		return () => clearTimeout(timer);
	}, [live, visible, source, scanning, result, runScan]);

	const cancel = useCallback(async () => {
		if (!scanning || !source || currentSource.current !== source) return;
		await client
			.cancel({ workspace: source.session, machine: source.machine, scanId: scanning }, BACKGROUND_CONTEXT)
			.catch(() => {});
	}, [client, scanning, source]);

	const send = usePaneSend(sendTarget);
	const currentShare = useRef<{ result: ScanResult | undefined; selectedPath: string | null }>(undefined);
	useLayoutEffect(() => {
		currentShare.current = { result, selectedPath };
		return () => {
			currentShare.current = undefined;
		};
	}, [result, selectedPath]);
	const showShare: ShowShare = (text, segmentId) => {
		if (!result || !source) return null;
		const stillCurrent = () =>
			currentSource.current === source &&
			currentShare.current?.result === result &&
			(segmentId === undefined || currentShare.current.selectedPath === segmentId);
		const authorize = async (ctx: Context) => {
			if (!stillCurrent()) return false;
			const target = segmentId ?? result.root;
			const check = await client.segment(
				{
					workspace: source.session,
					machine: source.machine,
					scanId: result.scanId,
					segmentId: target,
					limit: 1,
				},
				ctx,
			);
			return (
				stillCurrent() &&
				check?.scanId === result.scanId &&
				check.machine === source.machine &&
				check.segment.id === target
			);
		};
		return (
			<Fragment key={JSON.stringify([source.key, result.scanId, segmentId])}>
				{send({
					source: t("paneTitle"),
					t,
					context: () => (stillCurrent() ? text : null),
					...(segmentId === undefined ? {} : { compact: true, triggerLabel: t("askSegmentLabel") }),
					guard: { authorize, denied: t("shareUnavailable") },
				})}
			</Fragment>
		);
	};
	const activeHere = progress.active.find((scan) => scan.scanId === scanning);
	const peers = (shared?.here ?? []).filter((row) => row.tab !== tab);
	const peerSegments = peers
		.filter((row) => source && row.selectedPath && row.machine === source.machine && row.root === rawRoot)
		.map((row) => ({ id: row.selectedPath!, color: cursorColor(callerKeyOf(row.by)) }));
	const sharedView = shared?.view;
	const inSharedView =
		source &&
		sharedView?.machine === source.machine &&
		watchKey(sharedView.machine, sharedView.root, sharedView) === source.key;

	if (machines.kind === "loading") {
		return (
			<div className={styles.pane} data-daisy-pane="loading">
				<div className={styles.paneInner}>
					<LoadingStatus label={t("loadingMachines")} />
				</div>
			</div>
		);
	}
	if (machines.kind !== "ready" || rows.length === 0) {
		return (
			<div className={styles.pane} data-daisy-pane="empty">
				<div className={styles.paneInner}>
					<RowNote>
						{machines.kind === "failed"
							? machines.error
							: machines.kind === "unavailable"
								? (machines.why ?? t("noMachines"))
								: t("noMachines")}
					</RowNote>
				</div>
			</div>
		);
	}

	const accessLabel =
		selected?.access === "use"
			? t("accessUseLabel")
			: selected?.access === "read"
				? t("accessReadLabel")
				: t("accessNoneLabel");
	const ageSeconds = result ? Math.max(0, Math.round((now - Date.parse(result.scannedAt)) / 1000)) : 0;
	const freshnessLabel = !live
		? t("liveOff")
		: inSharedView && shared?.watching
			? t("liveWatching")
			: pollSeconds > 0
				? t("livePolling", pollSeconds)
				: t("liveOn");

	return (
		<div className={styles.pane} data-daisy-pane="ready">
			<div className={styles.paneInner}>
				<div className={styles.controls}>
					<div className={styles.row}>
						<Field.Root className={styles.grow}>
							<Field.Label>{t("machineLabel")}</Field.Label>
							<select
								aria-label={t("machineLabel")}
								data-daisy-machine=""
								value={selected?.machine ?? ""}
								onChange={(event) => {
									setMachine(event.target.value);
									resetTargetOptions();
									setSelection(undefined);
								}}
							>
								{!selected && (
									<option value="" disabled>
										{t("chooseMachine")}
									</option>
								)}
								{rows.map((row) => (
									<option key={row.machine} value={row.machine}>
										{row.name} · {kinds.get(row.machine)?.kindLabel ?? t("kindMachine")} · {row.access}
										{row.status === "unavailable" ? " · unavailable" : ""}
									</option>
								))}
							</select>
						</Field.Root>
					</div>
					{selected && selected.access !== "use" ? (
						<RowNote>{selected.access === "read" ? t("accessRead") : t("accessNone")}</RowNote>
					) : null}
					{selected?.status === "unavailable" ? <RowNote>{t("statusUnavailable")}</RowNote> : null}
					<div className={styles.row}>
						<Field.Root className={styles.grow}>
							<Field.Label>{t("rootLabel")}</Field.Label>
							<Input
								data-daisy-root=""
								placeholder={t("rootPlaceholder")}
								value={canUse ? root : ""}
								disabled={!canUse}
								onChange={(event) => setRoot(event.target.value)}
							/>
						</Field.Root>
						<Button
							density="compact"
							disabled={!canUse}
							onClick={() => {
								setRoot("~");
								present({ root: "~", zoomPath: [], selectedPath: null });
							}}
						>
							{t("homePreset")}
						</Button>
						<Button
							density="compact"
							disabled={!canUse}
							onClick={() => {
								setRoot("/");
								present({ root: "/", zoomPath: [], selectedPath: null });
							}}
						>
							{t("rootPreset")}
						</Button>
					</div>
					<div className={styles.row}>
						<Field.Root>
							<Field.Label>{t("depthLabel")}</Field.Label>
							<SegmentedControl.Root
								aria-label={t("depthLabel")}
								density="compact"
								onValueChange={([next]) => {
									if (next) setDepth(Math.min(MAX_DEPTH, Number(next)));
								}}
								value={[`${effectiveDepth}`]}
							>
								{[3, 6, 9, 12].map((value) => (
									<SegmentedControl.Item key={value} value={`${value}`}>
										{value}
									</SegmentedControl.Item>
								))}
							</SegmentedControl.Root>
						</Field.Root>
						{scanning ? (
							<Button data-daisy-cancel="" onClick={() => void cancel()}>
								{t("cancelAction")}
							</Button>
						) : (
							<Button
								data-daisy-scan=""
								disabled={!selected || selected.access !== "use"}
								onClick={() => void runScan()}
							>
								{result ? t("rescanAction") : t("scanAction")}
							</Button>
						)}
						{result
							? showShare(
									t(
										"sendSummary",
										result.machineName,
										result.root,
										formatBytes(result.totalBytes),
										result.method === "du" ? t("methodDu") : t("methodWalk"),
										largestEntries(result.nodes, 5)
											.map((node) => `${node.path} (${formatBytes(node.size)})`)
											.join(", "),
									),
								)
							: null}
					</div>
					<RowList>
						<CheckRow
							checked={following}
							data={{ "data-daisy-follow-checkbox": "" }}
							description={t("followDescription")}
							label={t("followLabel")}
							onChange={setFollowing}
						/>
						<CheckRow
							checked={ignoreDefaults}
							description={t("ignoreDefaultsDescription")}
							label={t("ignoreDefaultsLabel")}
							onChange={setIgnoreDefaults}
						/>
						<CheckRow
							checked={oneFileSystem}
							description={t("oneFileSystemDescription")}
							label={t("oneFileSystemLabel")}
							onChange={setOneFileSystem}
						/>
					</RowList>
					<Field.Root>
						<Field.Label>{t("extraIgnoresLabel")}</Field.Label>
						<Input
							placeholder={t("extraIgnoresPlaceholder")}
							value={canUse ? extraIgnores : ""}
							disabled={!canUse}
							onChange={(event) => setExtraIgnores(event.target.value)}
						/>
					</Field.Root>
					<p className={styles.meta}>
						{selected?.name} · {kinds.get(selected?.machine ?? "")?.kindLabel ?? t("kindMachine")} · {accessLabel}
						{" · "}
						{freshnessLabel}
						{(inSharedView && shared?.updating) || scanning ? ` · ${t("updatingLabel")}` : ""}
						{result ? ` · ${t("updatedAgo", `${ageSeconds}s ago`)}` : ""}
					</p>
					{peers.length > 0 ? (
						<div className={styles.badges} data-daisy-presence="">
							<span className={styles.badge}>{t("viewersLabel", peers.length + 1)}</span>
							{peers.map((row) => (
								<span
									key={row.tab}
									className={styles.badge}
									style={{ borderColor: cursorColor(callerKeyOf(row.by)) }}
								>
									{row.selectedPath && source && row.machine === source.machine && row.root === rawRoot
										? t(
												"viewerLookingAt",
												row.name || "Someone",
												row.selectedPath.split("/").pop() ?? row.selectedPath,
											)
										: row.name || "Someone"}
								</span>
							))}
							{inSharedView && shared?.view?.byName ? (
								<span className={styles.badge}>{t("presentingLabel", shared.view.byName)}</span>
							) : null}
						</div>
					) : null}
					{inSharedView && shared?.lastError ? <RowNote>{shared.lastError}</RowNote> : null}
				</div>

				{scanning ? (
					<LoadingStatus
						label={`${t("scanning", root)}${activeHere ? ` ${t("scanEntries", activeHere.entries)}` : ""}`}
					/>
				) : null}
				<ErrorLine text={error ?? undefined} />

				{source && result ? (
					<DaisyResultView
						result={result}
						stale={error !== undefined}
						hover={hover}
						onHover={(node) => setHovered({ source, node })}
						zoomPath={zoomPath}
						selectedPath={selectedPath}
						peerSegments={peerSegments}
						search={search}
						onSearch={setSearch}
						sort={sort}
						onSort={setSort}
						showShare={showShare}
						onSelectSegment={(path, nextZoom) => {
							setSelection({ session, key: source.key, path, zoom: nextZoom });
							present({ zoomPath: nextZoom, selectedPath: path });
						}}
					/>
				) : (
					<RowNote>{t("emptyResult")}</RowNote>
				)}
			</div>
		</div>
	);
}

export function DaisyResultView({
	result,
	stale,
	hover,
	onHover,
	zoomPath = [],
	selectedPath,
	peerSegments = [],
	search = "",
	onSearch,
	sort = "size",
	onSort,
	showShare,
	onSelectSegment,
}: {
	readonly result: ScanResult;
	readonly stale?: boolean;
	readonly hover?: SunburstNode | null;
	readonly onHover?: (node: SunburstNode | null) => void;
	readonly zoomPath?: readonly string[];
	readonly selectedPath?: string | null;
	readonly peerSegments?: readonly { readonly id: string; readonly color: string }[];
	readonly search?: string;
	readonly onSearch?: (value: string) => void;
	readonly sort?: SegmentSort;
	readonly onSort?: (value: SegmentSort) => void;
	readonly showShare?: ShowShare;
	readonly onSelectSegment?: (path: string | null, zoomPath: readonly string[]) => void;
}) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const [page, setPage] = useState({ scanId: result.scanId, search, sort, offset: 0 });
	const pageMatches = page.scanId === result.scanId && page.search === search && page.sort === sort;
	if (!pageMatches) setPage({ scanId: result.scanId, search, sort, offset: 0 });
	const offset = pageMatches ? page.offset : 0;
	const chart = useMemo(() => {
		const tree = flatToTree(result.nodes);
		return tree ? toSunburst(tree) : undefined;
	}, [result.nodes]);
	const largest = useMemo(() => largestEntries(result.nodes, 3), [result.nodes]);
	const previous = useMemo(() => {
		const map = new Map<string, number>();
		for (const node of result.nodes) map.set(node.path, node.size);
		for (const change of result.changed) {
			map.set(change.path, (map.get(change.path) ?? 0) - change.deltaBytes);
		}
		return map;
	}, [result]);
	const infos = useMemo(() => segmentInfos(result.nodes, previous), [result, previous]);
	const segmentPage = useMemo(
		() => listSegments(result.nodes, { query: search, sort, offset, limit: SEGMENTS_PER_PAGE }, previous),
		[result.nodes, search, sort, offset, previous],
	);
	const segments = segmentPage.segments;
	if (!chart) return null;
	const chartRoot = resolveZoomPath(chart, zoomPath).at(-1) ?? chart;
	const partial = result.nodes[0]?.partial || (result.method === "du" && result.skipped > 0);
	const hasNextPage = offset + segments.length < segmentPage.total;
	const selected = selectedPath ? infos.get(selectedPath) : undefined;
	const usedPercent =
		result.capacityBytes && result.freeBytes !== null
			? Math.max(0, Math.min(100, (1 - result.freeBytes / result.capacityBytes) * 100))
			: null;
	const reveal = (segment: { readonly path: string; readonly kind: string }) => {
		if (!side) return;
		const machine = result.machine as MachineId;
		if (segment.kind === "dir") {
			side.open(FilesPane, { spot: { machine, path: segment.path } });
		} else if (segment.kind === "file") {
			side.open(FilePane, { machine, path: segment.path }, { pending: true });
		} else {
			const parent = segment.path.replace(/[\\/][^\\/]*$/, "") || segment.path;
			side.open(FilesPane, { spot: { machine, path: parent } });
		}
	};
	const zoomFor = (path: string): string[] | undefined => {
		const chain: string[] = [];
		const visited = new Set<number>();
		let cursor = result.nodes.findIndex((node) => node.path === path);
		while (cursor >= 0) {
			const node = result.nodes[cursor];
			if (!node || visited.has(cursor)) return undefined;
			if (node.depth === 0) return node.parent === -1 ? chain.reverse() : undefined;
			visited.add(cursor);
			chain.push(node.path);
			cursor = node.parent;
		}
		return undefined;
	};
	return (
		<Stack className={styles.result} gap="small" data-daisy-result="">
			<div className={styles.badges}>
				<span className={styles.badge}>{result.method === "du" ? t("methodDu") : t("methodWalk")}</span>
				<span className={styles.badge}>
					{result.trigger === "watch"
						? t("triggerWatch")
						: result.trigger === "poll"
							? t("triggerPoll")
							: t("triggerManual")}
				</span>
				{stale ? <span className={styles.badge}>{t("staleLabel")}</span> : null}
				{result.changedCount > 0 ? (
					<span className={styles.badge}>
						{t(
							"changedLabel",
							result.changedCount,
							`${result.totalDeltaBytes >= 0 ? "+" : "−"}${formatBytes(Math.abs(result.totalDeltaBytes))}`,
						)}
					</span>
				) : null}
				{partial ? <span className={styles.badge}>{t("partialLabel")}</span> : null}
				{result.truncated ? <span className={styles.badge}>{t("truncatedLabel")}</span> : null}
				{result.skipped > 0 ? <span className={styles.badge}>{t("skippedLabel", result.skipped)}</span> : null}
			</div>
			<p className={styles.meta}>
				{t("totalLabel", formatBytes(result.totalBytes), result.root)} ·{" "}
				{t("scannedAtLabel", new Date(result.scannedAt).toLocaleString())}
				{result.capacityBytes && result.freeBytes !== null
					? ` · ${t("capacityLabel", formatBytes(result.freeBytes), formatBytes(result.capacityBytes))}`
					: ""}
			</p>
			{usedPercent !== null ? (
				<div className={styles.capacityBar} aria-hidden="true">
					<div className={styles.capacityUsed} style={{ inlineSize: `${usedPercent}%` }} />
				</div>
			) : null}
			{result.warnings.map((warning) => (
				<RowNote key={warning}>{warning}</RowNote>
			))}
			<Sunburst
				root={chart}
				maxDepth={result.depth}
				onHover={onHover}
				zoomPath={zoomPath}
				selectedId={selectedPath ?? undefined}
				highlightedIds={result.changed.map((change) => change.path)}
				peerSegments={peerSegments}
				onSelect={(node, path) => {
					const ids = path.map((step) => step.id ?? step.name);
					onSelectSegment?.(node.id ?? null, ids);
				}}
				labels={{
					chart: t("chartLabel", result.root),
					summary: t(
						"chartSummary",
						formatBytes(result.totalBytes),
						largest.map((node) => `${node.name} ${formatBytes(node.size)}`).join(", "),
					),
					root: result.root,
					segment: (node, fraction) => {
						const info = node.id ? infos.get(node.id) : undefined;
						return `${t(
							"segmentLabel",
							node.name,
							formatBytes(node.size),
							`${Math.round(fraction * 1000) / 10}%`,
							chartRoot.id ?? chartRoot.name,
						)}${
							info?.deltaBytes
								? `, ${t("deltaLabel", `${info.deltaBytes >= 0 ? "+" : "−"}${formatBytes(Math.abs(info.deltaBytes))}`)}`
								: ""
						} — ${node.id ?? node.name}`;
					},
					formatSize: formatBytes,
				}}
			/>
			<p className={styles.hoverDetail} aria-live="polite">
				{hover
					? t("hoverDetail", hover.id ?? hover.name, formatBytes(hover.size))
					: selected
						? t("selectedSegment", selected.path, selected.sizeLabel, `${selected.shareRootPercent}%`)
						: ""}
			</p>
			{selected && (showShare || side) ? (
				<div className={styles.segmentActions}>
					{showShare?.(
						t(
							"askSegment",
							selected.path,
							selected.sizeLabel,
							`${selected.shareRootPercent}%`,
							result.machineName,
							result.machine,
							result.root,
							result.scanId,
						),
						selected.id,
					)}
					{side ? (
						<Button
							aria-label={t("openSegmentInFiles", selected.path)}
							density="compact"
							hierarchy="secondary"
							onClick={() => reveal(selected)}
						>
							{t("openInFiles")}
						</Button>
					) : null}
				</div>
			) : null}
			<h2 className={styles.segmentsHeading}>{t("segmentsTitle")}</h2>
			<div className={styles.segmentFilters}>
				<DaisySegmentSearch value={search} onChange={onSearch} />
				<Field.Root>
					<Field.Label>{t("sortLabel")}</Field.Label>
					<SegmentedControl.Root
						aria-label={t("sortLabel")}
						density="compact"
						onValueChange={([next]) => {
							if (next) onSort?.(next as SegmentSort);
						}}
						value={[sort]}
					>
						<SegmentedControl.Item value="size">{t("sortSize")}</SegmentedControl.Item>
						<SegmentedControl.Item value="name">{t("sortName")}</SegmentedControl.Item>
						<SegmentedControl.Item value="delta">{t("sortDelta")}</SegmentedControl.Item>
					</SegmentedControl.Root>
				</Field.Root>
			</div>
			{segments.length === 0 ? <RowNote>{t("noSegments")}</RowNote> : null}
			{segmentPage.total > SEGMENTS_PER_PAGE ? (
				<div className={styles.segmentActions}>
					<output className={styles.meta}>
						{t("segmentPageLabel", offset + 1, offset + segments.length, segmentPage.total)}
					</output>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={offset === 0}
						focusableWhenDisabled
						onClick={() => setPage({ ...page, offset: offset - SEGMENTS_PER_PAGE })}
					>
						{t("previousSegments")}
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!hasNextPage}
						focusableWhenDisabled
						onClick={() => setPage({ ...page, offset: offset + SEGMENTS_PER_PAGE })}
					>
						{t("nextSegments")}
					</Button>
				</div>
			) : null}
			<ul className={styles.largest}>
				{segments.map((segment) => (
					<li key={segment.path} data-daisy-segment={segment.path}>
						<button
							type="button"
							className={styles.segmentRow}
							aria-current={segment.path === selectedPath ? "true" : undefined}
							onClick={() => {
								const zoom = zoomFor(segment.path);
								if (zoom) onSelectSegment?.(segment.path, zoom);
							}}
						>
							<span className={styles.largestPath}>{segment.path}</span>
							<span className={styles.largestSize}>
								{segment.sizeLabel} · {segment.shareRootPercent}%
								{segment.deltaBytes
									? ` · Δ ${segment.deltaBytes >= 0 ? "+" : "−"}${formatBytes(Math.abs(segment.deltaBytes))}`
									: ""}
							</span>
						</button>
						<div className={styles.segmentActions}>
							{side ? (
								<Button
									aria-label={t("openSegmentInFiles", segment.path)}
									density="compact"
									hierarchy="tertiary"
									onClick={() => reveal(segment)}
								>
									{t("openInFiles")}
								</Button>
							) : null}
							<DaisyCopySegment key={result.scanId} path={segment.path} />
						</div>
					</li>
				))}
			</ul>
		</Stack>
	);
}

const SEGMENTS_PER_PAGE = 50;

function DaisySegmentSearch({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
	const { t } = useMessages(messages);
	const input = useRef<HTMLInputElement>(null);
	const clear = () => {
		onChange?.("");
		input.current?.focus();
	};
	// Use Elanor Search directly: the host SearchField's query limit can clip a full path.
	return (
		<Field.Root className={styles.segmentSearch}>
			<Field.Label>{t("searchSegmentsLabel")}</Field.Label>
			<Search
				aria-label={t("searchSegmentsLabel")}
				data-daisy-search=""
				endAdornment={
					value ? (
						<IconButton
							aria-label={t("clearSegmentsSearch")}
							density="compact"
							hierarchy="tertiary"
							onClick={clear}
						>
							<CloseSmallIcon />
						</IconButton>
					) : null
				}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || !value || event.nativeEvent.isComposing || event.defaultPrevented) return;
					event.preventDefault();
					event.stopPropagation();
					clear();
				}}
				onValueChange={onChange}
				placeholder={t("searchSegmentsPlaceholder")}
				ref={input}
				value={value}
			/>
		</Field.Root>
	);
}

function DaisyCopySegment({ path }: { path: string }) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [copied, setCopied] = useState(false);
	const copy = async () => {
		const reply = await action.run(async () => {
			setCopied(false);
			if (!navigator.clipboard) throw new Error(t("copyPathFailed"));
			await navigator.clipboard.writeText(path);
		});
		if (reply.kind === "done") setCopied(true);
	};
	return (
		<>
			<Button
				aria-label={t("copySegmentPath", path)}
				density="compact"
				hierarchy="tertiary"
				onClick={() => void copy()}
				pending={action.pending}
			>
				{t("copyPath")}
			</Button>
			<output className={styles.copyStatus}>{copied ? t("copiedPath") : null}</output>
			<ErrorLine text={action.error === undefined ? undefined : t("copyPathFailed")} />
		</>
	);
}
