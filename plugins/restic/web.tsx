// Web facet for `rcarmo.restic`: registers the repository Thing's Make form, Settings, Status,
// and Snapshots view via `thingPage`. Credentials are staged through `ResticDraft` and sealed
// server-side; the password field is cleared as soon as staging succeeds.

import { Button, Field, Input, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	type MakeState,
	RowHeading,
	RowList,
	RowNote,
	type ThingSettingsProps,
	type ThingViewProps,
	thingPage,
	useAction,
	useHeld,
	useMakeState,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useMemo, useState } from "react";
import {
	type CredentialHandle,
	type RepositoryInput,
	RepositoryKind,
	RepositoryView,
	ResticDraft,
	type Retention,
} from "./contract.ts";
import { ResticIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { parseCredentialEnv, validateBackupPaths, validateRepositoryUri } from "./validate.ts";

const SUMMARY_READ = ["summary"] as const;
const EMPTY_READ = [] as const;

export default defineFacet((_host, self) => {
	thingPage(self, RepositoryKind, {
		title: messages.message("kindTitle"),
		icon: ResticIcon,
		configuration: true,
		views: [
			{
				id: RepositoryView,
				title: messages.message("viewTitle"),
				area: "main",
				component: RepositoryScreen,
				read: SUMMARY_READ,
			},
		],
		make: { component: RepositoryMake },
		settings: { component: RepositorySettings, read: SUMMARY_READ },
		status: { component: RepositoryStatus, read: SUMMARY_READ },
	});
	self.contribute(Translations, messages.translations);
});

function retentionFrom(fields: Record<string, string>): Retention {
	const count = (value: string) => {
		const parsed = Number.parseInt(value, 10);
		return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
	};
	return {
		keepLast: count(fields.keepLast ?? ""),
		keepDaily: count(fields.keepDaily ?? ""),
		keepWeekly: count(fields.keepWeekly ?? ""),
		keepMonthly: count(fields.keepMonthly ?? ""),
	};
}

function RetentionFields({
	values,
	onChange,
	disabled,
}: {
	readonly values: Record<string, string>;
	readonly onChange: (key: string, value: string) => void;
	readonly disabled?: boolean;
}) {
	const { t } = useMessages(messages);
	const fields = [
		["keepLast", t("keepLastLabel")],
		["keepDaily", t("keepDailyLabel")],
		["keepWeekly", t("keepWeeklyLabel")],
		["keepMonthly", t("keepMonthlyLabel")],
	] as const;
	return (
		<Stack gap="small">
			<RowHeading>{t("retentionHeading")}</RowHeading>
			{fields.map(([key, label]) => (
				<Field.Root disabled={disabled} key={key}>
					<Field.Label>{label}</Field.Label>
					<Input
						data-restic-input={key}
						inputMode="numeric"
						onValueChange={(next) => onChange(key, next)}
						value={values[key] ?? ""}
					/>
				</Field.Root>
			))}
		</Stack>
	);
}

function MachinePicker({
	workspace,
	value,
	onChange,
	disabled,
}: {
	readonly workspace: WorkspaceId;
	readonly value: MachineId | undefined;
	readonly onChange: (machine: MachineId) => void;
	readonly disabled?: boolean;
}) {
	const { t } = useMessages(messages);
	const machines = useMachines(workspace);
	if (machines.kind === "loading") return <RowNote>{t("machineLabel")}…</RowNote>;
	if (machines.kind !== "ready") return <ErrorLine text={t("machineMissing")} />;
	const usable = machines.rows.filter((row) => row.access === "use");
	return (
		<Stack gap="small">
			<RowHeading>{t("machineLabel")}</RowHeading>
			{usable.length === 0 ? <ErrorLine text={t("machineMissing")} /> : null}
			<RowList>
				{usable.map((row) => (
					<ValueRow
						data={{ "data-restic-machine": row.machine }}
						key={row.machine}
						label={row.name}
						value={
							<Button
								disabled={disabled || row.status === "unavailable"}
								onClick={() => onChange(row.machine)}
								pending={false}
							>
								{value === row.machine ? "✓" : t("machineLabel")}
							</Button>
						}
					/>
				))}
			</RowList>
		</Stack>
	);
}

export function RepositoryMake({ workspace, onState, blocked, prefill }: MakeProps<RepositoryInput>) {
	const { t } = useMessages(messages);
	const draftHold = useHeld(ResticDraft, {}, EMPTY_READ);
	const draft = draftHold.kind === "ready" ? draftHold.held.plain : undefined;
	const stageAction = useAction();
	const [repository, setRepository] = useState(prefill?.repository ?? "");
	const [machine, setMachine] = useState<MachineId | undefined>(prefill?.machine);
	const [pathsText, setPathsText] = useState((prefill?.paths ?? []).join("\n"));
	const [password, setPassword] = useState("");
	const [envText, setEnvText] = useState("");
	const [retention, setRetention] = useState<Record<string, string>>({
		keepLast: String(prefill?.retention?.keepLast ?? 7),
		keepDaily: String(prefill?.retention?.keepDaily ?? 7),
		keepWeekly: String(prefill?.retention?.keepWeekly ?? 4),
		keepMonthly: String(prefill?.retention?.keepMonthly ?? 6),
	});
	const [staged, setStaged] = useState<CredentialHandle | null>(null);

	const paths = useMemo(
		() =>
			pathsText
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean),
		[pathsText],
	);
	const repositoryOk = (() => {
		try {
			validateRepositoryUri(repository);
			return true;
		} catch {
			return false;
		}
	})();
	const pathsOk = (() => {
		try {
			validateBackupPaths(paths);
			return true;
		} catch {
			return false;
		}
	})();

	useMakeState(onState, (): MakeState<RepositoryInput> => {
		if (draftHold.kind === "loading" || stageAction.pending) return { kind: "waiting" };
		if (!repositoryOk) return { kind: "missing", line: t("makeMissingRepository") };
		if (!machine) return { kind: "missing", line: t("machineMissing") };
		if (!pathsOk) return { kind: "missing", line: t("makeMissingPaths") };
		if (!staged) return { kind: "missing", line: t("makeMissingPassword") };
		return {
			kind: "ready",
			input: {
				repository: validateRepositoryUri(repository),
				machine,
				paths: validateBackupPaths(paths),
				retention: retentionFrom(retention),
				credentialHandle: staged,
			},
		};
	}, [draftHold.kind, stageAction.pending, repositoryOk, machine, pathsOk, staged, repository, paths, retention, t]);

	const busy = blocked || stageAction.pending;
	return (
		<Stack data-restic-make="" gap="small">
			<Field.Root disabled={busy}>
				<Field.Label>{t("repositoryLabel")}</Field.Label>
				<Input
					autoComplete="off"
					data-restic-input="repository"
					onValueChange={setRepository}
					placeholder={t("repositoryPlaceholder")}
					value={repository}
				/>
			</Field.Root>
			<MachinePicker disabled={busy} onChange={setMachine} value={machine} workspace={workspace} />
			<Field.Root disabled={busy}>
				<Field.Label>{t("pathsLabel")}</Field.Label>
				<TextArea
					data-restic-input="paths"
					onValueChange={setPathsText}
					placeholder={t("pathsPlaceholder")}
					value={pathsText}
				/>
			</Field.Root>
			<RetentionFields
				disabled={busy}
				onChange={(key, value) => setRetention((prev) => ({ ...prev, [key]: value }))}
				values={retention}
			/>
			<Field.Root disabled={busy}>
				<Field.Label>{t("passwordLabel")}</Field.Label>
				<Input
					autoComplete="off"
					data-restic-input="password"
					onValueChange={(next) => {
						setPassword(next);
						setStaged(null);
					}}
					placeholder={t("passwordPlaceholder")}
					type="password"
					value={password}
				/>
			</Field.Root>
			<Field.Root disabled={busy}>
				<Field.Label>{t("envLabel")}</Field.Label>
				<TextArea
					data-restic-input="env"
					onValueChange={(next) => {
						setEnvText(next);
						setStaged(null);
					}}
					placeholder={t("envPlaceholder")}
					value={envText}
				/>
			</Field.Root>
			<Button
				disabled={busy || !draft || !password}
				onClick={() =>
					void stageAction.run(async (ctx) => {
						const env = parseCredentialEnv(envText);
						const result = await draft!.stageCredential(
							{ password, ...(Object.keys(env).length ? { env } : {}) },
							ctx,
						);
						setStaged(result.credentialHandle);
						setPassword("");
						setEnvText("");
					})
				}
				pending={stageAction.pending}
			>
				{t("stageCredential")}
			</Button>
			{staged ? <RowNote>{t("credentialStaged")}</RowNote> : null}
			<ErrorLine text={stageAction.error} />
		</Stack>
	);
}

export function RepositoryStatus({ held }: ThingSettingsProps<typeof RepositoryKind, typeof SUMMARY_READ>) {
	const { t } = useMessages(messages);
	const { summary } = held.data;
	return (
		<Text data-restic-status={summary.running ?? "idle"}>
			{summary.running
				? t("running")
				: summary.history[0]
					? summary.history[0].ok
						? t("lastRunOk")
						: t("lastRunFailed")
					: t("neverRun")}
		</Text>
	);
}

export function RepositoryScreen({ held, workspace }: ThingViewProps<typeof RepositoryKind, typeof SUMMARY_READ>) {
	const { t } = useMessages(messages);
	const { summary } = held.data;
	const can = held.can;
	const action = useAction(held);
	const [pruneConfirm, setPruneConfirm] = useState("");
	const [restoreTarget, setRestoreTarget] = useState("");
	const [restoreSnapshot, setRestoreSnapshot] = useState("");
	const [restoreConfirm, setRestoreConfirm] = useState("");
	const [overwrite, setOverwrite] = useState(false);
	const [lastOutput, setLastOutput] = useState("");
	void workspace;

	const run = (call: (ctx: Parameters<Parameters<typeof action.run>[0]>[0]) => Promise<{ outputTail: string }>) =>
		void action.run(async (ctx) => {
			const result = await call(ctx);
			setLastOutput(result.outputTail);
		});

	return (
		<Stack data-restic-view="" gap="small">
			<ResticIcon size={28} />
			<Text>{summary.repository}</Text>
			<RowNote>{summary.credentialConfigured ? t("credentialConfigured") : t("credentialMissing")}</RowNote>
			{summary.running ? <RowNote>{t("running")}</RowNote> : null}

			<RowHeading>{t("snapshotsHeading")}</RowHeading>
			{summary.snapshots.length === 0 ? (
				<RowNote>{t("noSnapshots")}</RowNote>
			) : (
				<RowList>
					{summary.snapshots.map((snapshot) => (
						<ValueRow
							data={{ "data-restic-snapshot": snapshot.id }}
							key={snapshot.id}
							label={`${snapshot.shortId} · ${snapshot.time}`}
							value={snapshot.paths.join(", ")}
						/>
					))}
				</RowList>
			)}

			{can.run ? (
				<Stack gap="small">
					<Button
						disabled={action.pending || summary.running !== null}
						onClick={() =>
							void action.run(async (ctx) => {
								await can.run!.listSnapshots({}, ctx);
							})
						}
						pending={action.pending}
					>
						{t("refreshSnapshots")}
					</Button>
					<Button
						disabled={action.pending || summary.running !== null}
						onClick={() => run((ctx) => can.run!.backup({}, ctx))}
						pending={action.pending}
					>
						{t("runBackup")}
					</Button>
					<Button
						disabled={action.pending || summary.running !== null}
						onClick={() => run((ctx) => can.run!.check({}, ctx))}
						pending={action.pending}
					>
						{t("runCheck")}
					</Button>
				</Stack>
			) : (
				<RowNote>{t("readOnlyNote")}</RowNote>
			)}

			{can.destructive ? (
				<Stack gap="small">
					<Field.Root>
						<Field.Label>{t("pruneConfirmLabel")}</Field.Label>
						<Input data-restic-input="prune-confirm" onValueChange={setPruneConfirm} value={pruneConfirm} />
					</Field.Root>
					<Button
						disabled={action.pending || pruneConfirm !== "prune"}
						onClick={() => run((ctx) => can.destructive!.forgetPrune({ confirm: pruneConfirm }, ctx))}
						pending={action.pending}
					>
						{t("prune")}
					</Button>
					<Field.Root>
						<Field.Label>{t("restoreTargetLabel")}</Field.Label>
						<Input data-restic-input="restore-target" onValueChange={setRestoreTarget} value={restoreTarget} />
					</Field.Root>
					<Field.Root>
						<Field.Label>{t("snapshotsHeading")}</Field.Label>
						<Input
							data-restic-input="restore-snapshot"
							onValueChange={setRestoreSnapshot}
							placeholder={summary.snapshots[0]?.id ?? ""}
							value={restoreSnapshot}
						/>
					</Field.Root>
					<Field.Root>
						<Field.Label>{t("restoreConfirmLabel")}</Field.Label>
						<Input data-restic-input="restore-confirm" onValueChange={setRestoreConfirm} value={restoreConfirm} />
					</Field.Root>
					<RowList>
						<CheckRow
							checked={overwrite}
							data={{ "data-restic-restore-overwrite": "" }}
							label={t("restoreOverwriteLabel")}
							onChange={setOverwrite}
						/>
					</RowList>
					<Button
						disabled={action.pending || !restoreTarget || !restoreSnapshot || restoreConfirm.length < 8}
						onClick={() =>
							run((ctx) =>
								can.destructive!.restore(
									{ snapshotId: restoreSnapshot, target: restoreTarget, confirm: restoreConfirm, overwrite },
									ctx,
								),
							)
						}
						pending={action.pending}
					>
						{t("restore")}
					</Button>
				</Stack>
			) : null}

			{lastOutput ? <Text data-restic-output="">{lastOutput}</Text> : null}
			<ErrorLine text={action.error} />

			<RowHeading>{t("historyHeading")}</RowHeading>
			{summary.history.length === 0 ? (
				<RowNote>{t("noHistory")}</RowNote>
			) : (
				<RowList>
					{summary.history.map((entry) => (
						<ValueRow
							data={{ "data-restic-history": entry.kind }}
							key={`${entry.startedAt}-${entry.kind}`}
							label={`${entry.kind} · ${new Date(entry.startedAt).toISOString()}`}
							value={entry.summary}
						/>
					))}
				</RowList>
			)}
		</Stack>
	);
}

export function RepositorySettings({
	held,
	workspace,
	readOnly,
}: ThingSettingsProps<typeof RepositoryKind, typeof SUMMARY_READ>) {
	const { t } = useMessages(messages);
	const { summary } = held.data;
	const can = held.can;
	const action = useAction(held);
	const draftHold = useHeld(ResticDraft, {}, EMPTY_READ);
	const draft = draftHold.kind === "ready" ? draftHold.held.plain : undefined;
	const [repository, setRepository] = useState(summary.repository);
	const [machine, setMachine] = useState<MachineId | undefined>(summary.machine);
	const [pathsText, setPathsText] = useState(summary.paths.join("\n"));
	const [retention, setRetention] = useState<Record<string, string>>({
		keepLast: String(summary.retention.keepLast),
		keepDaily: String(summary.retention.keepDaily),
		keepWeekly: String(summary.retention.keepWeekly),
		keepMonthly: String(summary.retention.keepMonthly),
	});
	const [password, setPassword] = useState("");
	const [envText, setEnvText] = useState("");
	const [initConfirm, setInitConfirm] = useState("");

	if (!can.edit || readOnly) {
		return (
			<Stack data-restic-settings="" gap="small">
				<Text>{summary.repository}</Text>
				<RowNote>{t("readOnlyNote")}</RowNote>
			</Stack>
		);
	}
	const edit = can.edit;
	return (
		<Stack data-restic-settings="" gap="small">
			<Field.Root>
				<Field.Label>{t("repositoryLabel")}</Field.Label>
				<Input data-restic-input="settings-repository" onValueChange={setRepository} value={repository} />
			</Field.Root>
			<MachinePicker onChange={setMachine} value={machine} workspace={workspace} />
			<Field.Root>
				<Field.Label>{t("pathsLabel")}</Field.Label>
				<TextArea data-restic-input="settings-paths" onValueChange={setPathsText} value={pathsText} />
			</Field.Root>
			<RetentionFields
				onChange={(key, value) => setRetention((prev) => ({ ...prev, [key]: value }))}
				values={retention}
			/>
			<Button
				disabled={action.pending || !machine}
				onClick={() =>
					void action.run((ctx) =>
						edit.setRepository(
							{
								repository,
								machine: machine!,
								paths: pathsText
									.split("\n")
									.map((line) => line.trim())
									.filter(Boolean),
								retention: retentionFrom(retention),
							},
							ctx,
						),
					)
				}
				pending={action.pending}
			>
				{t("saveSettings")}
			</Button>
			<RowNote>{summary.credentialConfigured ? t("credentialConfigured") : t("credentialMissing")}</RowNote>
			<Field.Root>
				<Field.Label>{t("passwordLabel")}</Field.Label>
				<Input
					autoComplete="off"
					data-restic-input="settings-password"
					onValueChange={setPassword}
					type="password"
					value={password}
				/>
			</Field.Root>
			<Field.Root>
				<Field.Label>{t("envLabel")}</Field.Label>
				<TextArea data-restic-input="settings-env" onValueChange={setEnvText} value={envText} />
			</Field.Root>
			<Button
				disabled={action.pending || !draft || !password}
				onClick={() =>
					void action.run(async (ctx) => {
						const env = parseCredentialEnv(envText);
						const staged = await draft!.stageCredential(
							{ password, ...(Object.keys(env).length ? { env } : {}) },
							ctx,
						);
						setPassword("");
						setEnvText("");
						await edit.setCredential({ credentialHandle: staged.credentialHandle }, ctx);
					})
				}
				pending={action.pending}
			>
				{t("replaceCredential")}
			</Button>
			<Button
				disabled={action.pending || !summary.credentialConfigured}
				onClick={() => void action.run((ctx) => edit.clearCredential({}, ctx))}
				pending={action.pending}
			>
				{t("clearCredential")}
			</Button>
			<Field.Root>
				<Field.Label>{t("initRepository")}</Field.Label>
				<Input data-restic-input="init-confirm" onValueChange={setInitConfirm} value={initConfirm} />
			</Field.Root>
			<Button
				disabled={action.pending || initConfirm !== "init"}
				onClick={() => void action.run((ctx) => edit.init({ confirm: initConfirm }, ctx))}
				pending={action.pending}
			>
				{t("initRepository")}
			</Button>
			<ErrorLine text={action.error} />
		</Stack>
	);
}
