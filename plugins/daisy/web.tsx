// Web facet for `rcarmo.daisy`: the Daisy session side pane (machine picker, scan
// controls, sunburst, largest entries), commands and personal preferences.

import { Button, Field, Input, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, contribute, defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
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
import { openModalRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { preferenceSection, usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	type SidePartProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { type SendTarget, usePaneSend } from "../../shared/send-to-agent/send-to-agent.tsx";
import { Sunburst, type SunburstNode } from "../../shared/sunburst/sunburst.tsx";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyPaneClose,
	DaisyPanePreference,
	DaisyPollPreference,
	type DaisyTarget,
	flatToTree,
	formatBytes,
	largestEntries,
	MAX_DEPTH,
	messages,
	type ScanResult,
	type TreeNode,
} from "./contract.ts";
import { DaisyPane } from "./contract.web.ts";
import styles from "./daisy.module.css";
import { DaisyIcon } from "./icon.tsx";
import { daisyPlugin } from "./plugin.ts";

export { DaisyIcon } from "./icon.tsx";

const PROGRESS_READ = ["progress"] as const;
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
	const action = useAction();
	return (
		<div data-daisy-settings="">
			<Stack gap="medium">
				<RowNote>{t("sectionLead")}</RowNote>
				<RowList>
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
							if (next !== undefined) void action.run((ctx) => setPoll(Number(next) as 0 | 30 | 120, ctx));
						}}
						value={[`${poll}`]}
					>
						<SegmentedControl.Item value="0">{t("pollOff")}</SegmentedControl.Item>
						<SegmentedControl.Item value="30">{t("poll30")}</SegmentedControl.Item>
						<SegmentedControl.Item value="120">{t("poll120")}</SegmentedControl.Item>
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

export function DaisyPaneView({
	session,
	client,
	progress,
	sendTarget,
}: {
	readonly session: SessionId;
	readonly client: DaisyClient;
	readonly progress: { readonly active: readonly { scanId: string; root: string; entries: number }[] };
	readonly sendTarget?: SendTarget | undefined;
}) {
	const { t } = useMessages(messages);
	const machines = useMachines(session);
	const [defaultDepth] = usePreference(DaisyDepthPreference);
	const [pollSeconds] = usePreference(DaisyPollPreference);
	const [kinds, setKinds] = useState<ReadonlyMap<string, DaisyTarget>>(new Map());
	const [machine, setMachine] = useState<string>("");
	const [root, setRoot] = useState("~");
	const [depth, setDepth] = useState<number | undefined>(undefined);
	const [ignoreDefaults, setIgnoreDefaults] = useState(true);
	const [extraIgnores, setExtraIgnores] = useState("");
	const [oneFileSystem, setOneFileSystem] = useState(false);
	const [result, setResult] = useState<ScanResult | null>(null);
	const [stale, setStale] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [scanning, setScanning] = useState<string | null>(null);
	const [hover, setHover] = useState<SunburstNode | null>(null);
	const scanSeq = useRef(0);

	const rows = machines.kind === "ready" ? machines.rows : [];
	const selected = rows.find((row) => row.machine === machine) ?? rows[0];
	const effectiveDepth = depth ?? defaultDepth;

	useEffect(() => {
		let live = true;
		client
			.targets({ workspace: session }, BACKGROUND_CONTEXT)
			.then((targets) => {
				if (live) setKinds(new Map(targets.map((target) => [target.machine, target])));
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [client, session]);

	// Read-only viewers see the last completed scan for the selected machine.
	useEffect(() => {
		if (!selected || selected.access === "use") return;
		let live = true;
		client
			.lastResult({ workspace: session, machine: selected.machine }, BACKGROUND_CONTEXT)
			.then((last) => {
				if (live && last) {
					setResult(last);
					setStale(true);
				}
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [client, session, selected]);

	const runScan = useCallback(async () => {
		if (!selected || selected.access !== "use" || scanning) return;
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
					extraIgnores: extraIgnores
						.split(",")
						.map((pattern) => pattern.trim())
						.filter(Boolean)
						.slice(0, 50),
					oneFileSystem,
				},
				BACKGROUND_CONTEXT,
			);
			setResult(next);
			setStale(false);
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
		extraIgnores,
		oneFileSystem,
		result,
		t,
	]);

	// Optional rescan polling; there is no live watch (daisy's SSE stream is dropped).
	useEffect(() => {
		if (!pollSeconds || !result || scanning) return;
		const timer = setInterval(() => void runScan(), pollSeconds * 1000);
		return () => clearInterval(timer);
	}, [pollSeconds, result, scanning, runScan]);

	const cancel = useCallback(async () => {
		if (!scanning) return;
		await client.cancel({ scanId: scanning }, BACKGROUND_CONTEXT).catch(() => {});
	}, [client, scanning]);

	const send = usePaneSend(sendTarget);
	const tree = useMemo(() => (result ? flatToTree(result.nodes) : undefined), [result]);
	const activeHere = progress.active.find((scan) => scan.scanId === scanning);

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
						<Button density="compact" onClick={() => setRoot("~")}>
							{t("homePreset")}
						</Button>
						<Button density="compact" onClick={() => setRoot("/")}>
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
					</p>
				</div>

				{scanning ? (
					<LoadingStatus
						label={`${t("scanning", root)}${activeHere ? ` ${t("scanEntries", activeHere.entries)}` : ""}`}
					/>
				) : null}
				<ErrorLine text={error ?? undefined} />

				{result && tree ? (
					<DaisyResultView result={result} stale={stale} hover={hover} onHover={setHover} />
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
}: {
	readonly result: ScanResult;
	readonly stale?: boolean;
	readonly hover?: SunburstNode | null;
	readonly onHover?: (node: SunburstNode | null) => void;
}) {
	const { t } = useMessages(messages);
	const tree = useMemo(() => flatToTree(result.nodes), [result]);
	if (!tree) return null;
	const largest = largestEntries(result.nodes, 15);
	const usedPercent =
		result.capacityBytes && result.freeBytes !== null
			? Math.max(0, Math.min(100, (1 - result.freeBytes / result.capacityBytes) * 100))
			: null;
	return (
		<div data-daisy-result="">
			<div className={styles.badges}>
				<span className={styles.badge}>{result.method === "du" ? t("methodDu") : t("methodWalk")}</span>
				{stale ? <span className={styles.badge}>{t("staleLabel")}</span> : null}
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
					segment: (node, fraction) =>
						t("segmentLabel", node.name, formatBytes(node.size), `${Math.round(fraction * 1000) / 10}%`),
					formatSize: formatBytes,
				}}
			/>
			<p className={styles.hoverDetail} aria-live="polite">
				{hover ? t("hoverDetail", hover.id ?? hover.name, formatBytes(hover.size)) : ""}
			</p>
			<h3>{t("largestTitle")}</h3>
			<ul className={styles.largest}>
				{largest.map((node) => (
					<li key={node.path}>
						<span className={styles.largestPath}>{node.path}</span>
						<span className={styles.largestSize}>{formatBytes(node.size)}</span>
					</li>
				))}
			</ul>
		</div>
	);
}
