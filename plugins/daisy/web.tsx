// Web facet for `rcarmo.daisy`: the Daisy session side pane (machine picker, scan
// controls, sunburst, largest entries), commands and personal preferences.

import { Button, Field, Input, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { cursorColor } from "../../shared/presence-cursor/presence-cursor.tsx";
import { type SendTarget, usePaneSend } from "../../shared/send-to-agent/send-to-agent.tsx";
import { Sunburst, type SunburstNode } from "../../shared/sunburst/sunburst.tsx";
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
	const [machine, setMachine] = useState<string>("");
	const [root, setRoot] = useState("~");
	const [depth, setDepth] = useState<number | undefined>(undefined);
	const [ignoreDefaults, setIgnoreDefaults] = useState(true);
	const [extraIgnores, setExtraIgnores] = useState("");
	const [oneFileSystem, setOneFileSystem] = useState(false);
	const [result, setResult] = useState<ScanResult | null>(null);
	const [resultKey, setResultKey] = useState("");
	const [stale, setStale] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [scanning, setScanning] = useState<string | null>(null);
	const [hover, setHover] = useState<SunburstNode | null>(null);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [zoomPath, setZoomPath] = useState<readonly string[]>([]);
	const [following, setFollowing] = useState(true);
	const [search, setSearch] = useState("");
	const [sort, setSort] = useState<SegmentSort>("size");
	const [visible, setVisible] = useState(true);
	const [now, setNow] = useState(() => Date.now());
	const scanSeq = useRef(0);
	const tab = useMemo(() => uuidv7(), []);
	const adoptedRevision = useRef(0);
	const autoScanned = useRef(new Set<string>());

	const rows = machines.kind === "ready" ? machines.rows : [];
	const selected = rows.find((row) => row.machine === machine) ?? rows[0];
	const selectedMachine = selected?.machine;
	const selectedAccess = selected?.access;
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
	const viewKey = selected
		? JSON.stringify([selected.machine, root.trim() || "~", effectiveDepth, ignoreDefaults, extraList, oneFileSystem])
		: "";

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
		if (!following || !view || !view.machine || view.revision <= adoptedRevision.current) return;
		adoptedRevision.current = view.revision;
		setMachine(view.machine);
		setRoot(view.root);
		setDepth(view.depth);
		setIgnoreDefaults(view.ignoreDefaults);
		setExtraIgnores(view.extraIgnores.join(", "));
		setOneFileSystem(view.oneFileSystem);
		setZoomPath(view.zoomPath);
		setSelectedPath(view.selectedPath);
	}, [shared?.view, following]);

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
					if (applied) adoptedRevision.current = revision;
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
		if (!sessionClient || !selected) return;
		const look = () => {
			void sessionClient
				.look(
					{
						tab,
						machine: selected.machine,
						root: root.trim() || "~",
						depth: effectiveDepth,
						ignoreDefaults,
						extraIgnores: extraList,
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
		selected,
		tab,
		root,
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

	// A newer shared snapshot (watch/poll/other viewer/agent) replaces ours.
	useEffect(() => {
		const snapshot = shared?.snapshot;
		if (!snapshot || !selectedMachine || snapshot.machine !== selectedMachine) return;
		if (result?.scanId === snapshot.scanId) return;
		let liveFlag = true;
		client
			.result({ workspace: session, machine: snapshot.machine, scanId: snapshot.scanId }, BACKGROUND_CONTEXT)
			.then((next) => {
				if (liveFlag && next) {
					setResult(next);
					setResultKey(viewKey);
					setStale(false);
				}
			})
			.catch(() => {});
		return () => {
			liveFlag = false;
		};
	}, [shared?.snapshot, selectedMachine, result?.scanId, client, session, viewKey]);

	// Read-only viewers see the last completed scan for the selected machine.
	useEffect(() => {
		if (!selectedMachine || selectedAccess === "use") return;
		let liveFlag = true;
		client
			.lastResult({ workspace: session, machine: selectedMachine }, BACKGROUND_CONTEXT)
			.then((last) => {
				if (liveFlag && last) {
					setResult(last);
					setResultKey("");
					setStale(true);
				}
			})
			.catch(() => {});
		return () => {
			liveFlag = false;
		};
	}, [client, session, selectedMachine, selectedAccess]);

	const runScan = useCallback(async () => {
		if (!selected || selected.access !== "use" || scanning) return;
		const scanViewKey = viewKey;
		const scanId = `pane-${Date.now().toString(36)}-${++scanSeq.current}`;
		setScanning(scanId);
		setError(null);
		try {
			const next = await client.scan(
				{
					scanId,
					workspace: session,
					machine: selected.machine,
					root: root.trim() || "~",
					depth: effectiveDepth,
					ignoreDefaults,
					extraIgnores: extraList,
					oneFileSystem,
				},
				BACKGROUND_CONTEXT,
			);
			setResult(next);
			setResultKey(scanViewKey);
			setStale(false);
			present({});
		} catch (err) {
			setError(err instanceof Error ? err.message : t("scanFailed"));
			if (result) setStale(true);
		} finally {
			setScanning(null);
		}
	}, [
		client,
		session,
		selected,
		scanning,
		root,
		effectiveDepth,
		ignoreDefaults,
		extraList,
		oneFileSystem,
		result,
		t,
		present,
		viewKey,
	]);

	// Live panes scan once per target; the server watcher/poller keeps it fresh after.
	useEffect(() => {
		if (!live || !visible || !selected || selected.access !== "use" || scanning) return;
		if (result && resultKey === viewKey && !stale) return;
		if (autoScanned.current.has(viewKey)) return;
		const timer = setTimeout(() => {
			autoScanned.current.add(viewKey);
			void runScan();
		}, 600);
		return () => clearTimeout(timer);
	}, [live, visible, selected, scanning, result, resultKey, stale, viewKey, runScan]);

	const cancel = useCallback(async () => {
		if (!scanning || !selected) return;
		await client
			.cancel({ workspace: session, machine: selected.machine, scanId: scanning }, BACKGROUND_CONTEXT)
			.catch(() => {});
	}, [client, scanning, selected, session]);

	const send = usePaneSend(sendTarget);
	const tree = useMemo(() => (result ? flatToTree(result.nodes) : undefined), [result]);
	const activeHere = progress.active.find((scan) => scan.scanId === scanning);
	const peers = (shared?.here ?? []).filter((row) => row.tab !== tab);
	const peerSegments = peers
		.filter((row) => row.selectedPath && row.machine === selected?.machine)
		.map((row) => ({ id: row.selectedPath!, color: cursorColor(callerKeyOf(row.by)) }));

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
		: shared?.watching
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
									setResult(null);
									setStale(false);
									setError(null);
									setSelectedPath(null);
									setZoomPath([]);
								}}
							>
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
								value={root}
								onChange={(event) => setRoot(event.target.value)}
							/>
						</Field.Root>
						<Button
							density="compact"
							onClick={() => {
								setRoot("~");
								present({ root: "~", zoomPath: [], selectedPath: null });
							}}
						>
							{t("homePreset")}
						</Button>
						<Button
							density="compact"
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
						{result && sendTarget
							? send({
									source: t("paneTitle"),
									t,
									triggerLabel: t("sendSummaryLabel"),
									context: () =>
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
								})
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
							value={extraIgnores}
							onChange={(event) => setExtraIgnores(event.target.value)}
						/>
					</Field.Root>
					<p className={styles.meta}>
						{selected?.name} · {kinds.get(selected?.machine ?? "")?.kindLabel ?? t("kindMachine")} · {accessLabel}
						{" · "}
						{freshnessLabel}
						{shared?.updating || scanning ? ` · ${t("updatingLabel")}` : ""}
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
									{row.selectedPath
										? t(
												"viewerLookingAt",
												row.name || "Someone",
												row.selectedPath.split("/").pop() ?? row.selectedPath,
											)
										: row.name || "Someone"}
								</span>
							))}
							{shared?.view?.byName ? (
								<span className={styles.badge}>{t("presentingLabel", shared.view.byName)}</span>
							) : null}
						</div>
					) : null}
					{shared?.lastError ? <RowNote>{shared.lastError}</RowNote> : null}
				</div>

				{scanning ? (
					<LoadingStatus
						label={`${t("scanning", root)}${activeHere ? ` ${t("scanEntries", activeHere.entries)}` : ""}`}
					/>
				) : null}
				<ErrorLine text={error ?? undefined} />

				{result && tree ? (
					<DaisyResultView
						result={result}
						stale={stale}
						hover={hover}
						onHover={setHover}
						zoomPath={zoomPath}
						selectedPath={selectedPath}
						peerSegments={peerSegments}
						search={search}
						onSearch={setSearch}
						sort={sort}
						onSort={setSort}
						sendTarget={sendTarget}
						onSelectSegment={(path, nextZoom) => {
							setSelectedPath(path);
							setZoomPath(nextZoom);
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
	sendTarget,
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
	readonly sendTarget?: SendTarget | undefined;
	readonly onSelectSegment?: (path: string | null, zoomPath: readonly string[]) => void;
}) {
	const { t } = useMessages(messages);
	const send = usePaneSend(sendTarget);
	const side = useSessionSide();
	const [copied, setCopied] = useState<string | null>(null);
	const [shownState, setShownState] = useState({ key: "", value: 50 });
	const shownKey = `${result.scanId}|${search}|${sort}`;
	const shown = shownState.key === shownKey ? shownState.value : 50;
	const tree = useMemo(() => flatToTree(result.nodes), [result]);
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
		() => listSegments(result.nodes, { query: search, sort, limit: shown }, previous),
		[result, search, sort, shown, previous],
	);
	const segments = segmentPage.segments;
	if (!tree) return null;
	const largest = largestEntries(result.nodes, 15);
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
	const zoomFor = (path: string): string[] => {
		const chain: string[] = [];
		let cursor = result.nodes.find((node) => node.path === path);
		while (cursor && cursor.depth > 0) {
			chain.unshift(cursor.path);
			cursor = cursor.parent >= 0 ? result.nodes[cursor.parent] : undefined;
		}
		return chain;
	};
	return (
		<div data-daisy-result="">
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
				root={toSunburst(tree)}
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
						largest
							.slice(0, 3)
							.map((node) => `${node.name} ${formatBytes(node.size)}`)
							.join(", "),
					),
					root: result.root,
					segment: (node, fraction) => {
						const info = node.id ? infos.get(node.id) : undefined;
						return `${t("segmentLabel", node.name, formatBytes(node.size), `${Math.round(fraction * 1000) / 10}%`)}${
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
			{selected && sendTarget
				? send({
						source: t("paneTitle"),
						t,
						triggerLabel: t("askSegmentLabel"),
						context: () =>
							t(
								"askSegment",
								selected.path,
								selected.sizeLabel,
								`${selected.shareRootPercent}%`,
								result.machineName,
								result.root,
								result.scanId,
							),
					})
				: null}
			{selected && side ? (
				<Button density="compact" onClick={() => reveal(selected)}>
					{t("openInFiles")}
				</Button>
			) : null}
			<h3>{t("segmentsTitle")}</h3>
			<div className={styles.row}>
				<Field.Root className={styles.grow}>
					<Field.Label>{t("searchSegmentsLabel")}</Field.Label>
					<Input
						data-daisy-search=""
						placeholder={t("searchSegmentsPlaceholder")}
						value={search}
						onChange={(event) => onSearch?.(event.target.value)}
					/>
				</Field.Root>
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
			<ul className={styles.largest}>
				{segments.map((segment) => (
					<li key={segment.path} data-daisy-segment={segment.path}>
						<button
							type="button"
							className={styles.segmentRow}
							aria-current={segment.path === selectedPath ? "true" : undefined}
							onClick={() => onSelectSegment?.(segment.path, zoomFor(segment.path))}
						>
							<span className={styles.largestPath}>{segment.path}</span>
							<span className={styles.largestSize}>
								{segment.sizeLabel} · {segment.shareRootPercent}%
								{segment.deltaBytes
									? ` · Δ ${segment.deltaBytes >= 0 ? "+" : "−"}${formatBytes(Math.abs(segment.deltaBytes))}`
									: ""}
							</span>
						</button>
						{side ? (
							<Button density="compact" onClick={() => reveal(segment)}>
								{t("openInFiles")}
							</Button>
						) : null}
						<Button
							density="compact"
							onClick={() => {
								void navigator.clipboard?.writeText(segment.path).catch(() => {});
								setCopied(segment.path);
							}}
						>
							{copied === segment.path ? t("copiedPath") : t("copyPath")}
						</Button>
					</li>
				))}
			</ul>
			{segments.length < segmentPage.total ? (
				<Button density="compact" onClick={() => setShownState({ key: shownKey, value: shown + 50 })}>
					{t("showMoreSegments", segmentPage.total - segments.length)}
				</Button>
			) : null}
		</div>
	);
}
