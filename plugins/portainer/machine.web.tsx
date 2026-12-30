import { Button, Field, Input, SegmentedControl, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	type MakeState,
	RowNote,
	useAction,
	useHeld,
	useMakeState,
	useMessages,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type EndpointId, EndpointKind } from "./contract.ts";
import {
	MachineDraft,
	type MachineMakeInput,
	type MachineReview,
	SandboxDraft,
	type SandboxReview,
} from "./machine-contract.ts";
import { messages } from "./messages.ts";

type InputValue = Static<typeof MachineMakeInput>;
const EMPTY_READ = [] as const;
type Mode = "enrol" | "sandbox";
type Preset = "small" | "medium" | "large";
type Network = "none" | "egress";
type Storage = "tmpfs" | "layer";

export function ContainerMachineMake(props: MakeProps<InputValue>) {
	return <ReviewForm key={props.workspace} {...props} />;
}

function ReviewForm({ workspace, onState, blocked }: MakeProps<InputValue>) {
	const { t } = useMessages(messages);
	const hold = useHeld(MachineDraft, { workspace }, EMPTY_READ);
	const sandboxHold = useHeld(SandboxDraft, { workspace }, EMPTY_READ);
	const action = useAction();
	const candidates = useThings(workspace, { kind: EndpointKind });
	const choices =
		candidates.kind === "ready"
			? candidates.rows
					.filter((row) => !row.hidden && row.ticks.includes("edit"))
					.map((row) => ({ value: row.thing as EndpointId, label: row.name }))
			: [];
	const [mode, setMode] = useState<Mode>("sandbox");
	const [source, setSource] = useState<EndpointId | null>(null);
	const [environment, setEnvironment] = useState("");
	const [container, setContainer] = useState("");
	const [image, setImage] = useState("");
	const [preset, setPreset] = useState<Preset>("medium");
	const [ttl, setTtl] = useState("24");
	const [network, setNetwork] = useState<Network>("none");
	const [storage, setStorage] = useState<Storage>("tmpfs");
	const [user, setUser] = useState("1000:1000");
	const [docker, setDocker] = useState(false);
	const [dockerConfirm, setDockerConfirm] = useState(false);
	const [verifiedHttp1, confirmHttp1] = useState(false);
	const [review, setReview] = useState<Static<typeof MachineReview>>();
	const [sandboxReview, setSandboxReview] = useState<Static<typeof SandboxReview>>();
	const [cleaned, setCleaned] = useState("");
	const latest = useRef(0);
	const id = container.trim();
	const from = choices.find((row) => row.value === source)?.value;
	const host = Number(environment);
	const hostValid = /^[1-9][0-9]{0,9}$/.test(environment) && Number.isInteger(host) && host <= 2147483647;
	const ttlHours = Number(ttl);
	const enrolValid = verifiedHttp1 && from !== undefined && hostValid && /^[a-f0-9]{64}$/.test(id);
	const sandboxValid =
		verifiedHttp1 &&
		from !== undefined &&
		hostValid &&
		/^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/.test(image.trim()) &&
		Number.isFinite(ttlHours) &&
		ttlHours >= 0.25 &&
		ttlHours <= 168 &&
		/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(user.trim()) &&
		(!docker || dockerConfirm);
	const valid = mode === "enrol" ? enrolValid : sandboxValid;
	const busy = blocked || action.pending;
	const activeHold = mode === "enrol" ? hold : sandboxHold;
	const name =
		mode === "enrol"
			? enrolValid
				? t("machineName", id.slice(0, 12))
				: ""
			: sandboxValid
				? t("sandboxName", preset, image.trim())
				: "";
	const changed =
		<T,>(next: (value: T) => void, backendChanged = false) =>
		(value: T) => {
			latest.current++;
			setReview(undefined);
			setSandboxReview(undefined);
			if (backendChanged) confirmHttp1(false);
			next(value);
		};
	// Returning to Edit after a refused or retiring hold is a fresh review, including for a reply in flight.
	useLayoutEffect(() => {
		if (source === null || (from !== undefined && activeHold.kind === "ready")) return;
		latest.current++;
		confirmHttp1(false);
		setReview(undefined);
		setSandboxReview(undefined);
	}, [source, from, activeHold.kind]);
	useEffect(() => {
		if (!review && !sandboxReview) return;
		const expires = setTimeout(() => {
			setReview(undefined);
			setSandboxReview(undefined);
		}, 120000);
		return () => clearTimeout(expires);
	}, [review, sandboxReview]);

	useMakeState(onState, (): MakeState<InputValue> => {
		if (activeHold.kind === "loading" || candidates.kind === "loading" || action.pending)
			return { kind: "waiting", name };
		if (!choices.length) return { kind: "missing", name, line: t("machineSourceMissing") };
		if (mode === "enrol") {
			if (!review || !valid || hold.kind !== "ready")
				return { kind: "missing", name, line: t("machineReviewFirst") };
			return { kind: "ready", name, input: { review: review.review } };
		}
		if (!sandboxReview?.review || !valid || sandboxHold.kind !== "ready")
			return { kind: "missing", name, line: t("sandboxReviewFirst") };
		return { kind: "ready", name, input: { review: sandboxReview.review } };
	}, [
		activeHold.kind,
		hold.kind,
		sandboxHold.kind,
		candidates.kind,
		choices.length,
		action.pending,
		name,
		review,
		sandboxReview,
		valid,
		mode,
		t,
	]);

	const requestReview = () => {
		if (busy || !valid || !from || activeHold.kind !== "ready") return;
		const request = ++latest.current;
		setReview(undefined);
		setSandboxReview(undefined);
		void action.run(async (ctx) => {
			if (mode === "enrol" && hold.kind === "ready") {
				const checked = await hold.held.plain.review(
					{ source: from, environment: host, container: id, verifiedHttp1: true },
					ctx,
				);
				if (request === latest.current) setReview(checked);
			} else if (mode === "sandbox" && sandboxHold.kind === "ready") {
				const checked = await sandboxHold.held.plain.review(
					{
						source: from,
						environment: host,
						image: image.trim(),
						preset,
						ttlHours,
						network,
						storage,
						docker,
						...(docker ? { dockerConfirm: "enable-privileged-docker" } : {}),
						user: user.trim(),
						verifiedHttp1: true,
					},
					ctx,
				);
				if (request === latest.current) setSandboxReview(checked);
			}
		});
	};

	const requestCleanup = () => {
		if (busy || sandboxHold.kind !== "ready") return;
		setCleaned("");
		void action.run(async (ctx) => {
			const result = await sandboxHold.held.plain.cleanup({}, ctx);
			setCleaned(
				result.busy
					? t("sandboxCleanupBusy")
					: t("sandboxCleaned", result.removed, result.kept, result.blocked, result.manual),
			);
		});
	};

	const requestReconcile = () => {
		if (busy || !from || !hostValid || sandboxHold.kind !== "ready") return;
		setCleaned("");
		void action.run(async (ctx) => {
			const result = await sandboxHold.held.plain.reconcile({ source: from, environment: host }, ctx);
			setCleaned(result.busy ? t("sandboxCleanupBusy") : t("sandboxReconciled", result.removed, result.blocked));
		});
	};

	return (
		<Stack gap="medium">
			<SegmentedControl.Root<Mode>
				value={[mode]}
				onValueChange={([next]) => {
					if (next) changed(setMode)(next);
				}}
				aria-label={t("machineTitle")}
			>
				<SegmentedControl.Item value="sandbox">{t("sandboxModeCreate")}</SegmentedControl.Item>
				<SegmentedControl.Item value="enrol">{t("sandboxModeEnrol")}</SegmentedControl.Item>
			</SegmentedControl.Root>
			<RowNote>{mode === "sandbox" ? t("sandboxLead") : t("machineMakeLead")}</RowNote>
			<RowNote>{t("machineTransportLead")}</RowNote>
			{choices.length > 0 && (
				<fieldset disabled={busy} style={{ border: 0, margin: 0, minInlineSize: 0, padding: 0 }}>
					<TargetPicker
						items={choices}
						label={t("machineSource")}
						placeholder={t("machineSource")}
						onChange={changed(setSource, true)}
						value={from ?? null}
					/>
				</fieldset>
			)}
			<Field.Root disabled={busy}>
				<Field.Label>{t("machineEnvironment")}</Field.Label>
				<Input inputMode="numeric" value={environment} onValueChange={changed(setEnvironment, true)} />
			</Field.Root>
			{mode === "enrol" ? (
				<Field.Root disabled={busy}>
					<Field.Label>{t("machineContainer")}</Field.Label>
					<Input autoComplete="off" value={container} onValueChange={changed(setContainer)} />
				</Field.Root>
			) : (
				<>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxImage")}</Field.Label>
						<Input autoComplete="off" value={image} onValueChange={changed(setImage)} />
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxPreset")}</Field.Label>
						<SegmentedControl.Root<Preset>
							value={[preset]}
							onValueChange={([next]) => {
								if (next) changed(setPreset)(next);
							}}
							aria-label={t("sandboxPreset")}
						>
							<SegmentedControl.Item value="small">{t("sandboxPresetSmall")}</SegmentedControl.Item>
							<SegmentedControl.Item value="medium">{t("sandboxPresetMedium")}</SegmentedControl.Item>
							<SegmentedControl.Item value="large">{t("sandboxPresetLarge")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxTtl")}</Field.Label>
						<Input inputMode="decimal" value={ttl} onValueChange={changed(setTtl)} />
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxNetwork")}</Field.Label>
						<SegmentedControl.Root<Network>
							value={[network]}
							onValueChange={([next]) => {
								if (next) changed(setNetwork)(next);
							}}
							aria-label={t("sandboxNetwork")}
						>
							<SegmentedControl.Item value="none">{t("sandboxNetworkNone")}</SegmentedControl.Item>
							<SegmentedControl.Item value="egress">{t("sandboxNetworkEgress")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxStorage")}</Field.Label>
						<SegmentedControl.Root<Storage>
							value={[storage]}
							onValueChange={([next]) => {
								if (next) changed(setStorage)(next);
							}}
							aria-label={t("sandboxStorage")}
						>
							<SegmentedControl.Item value="tmpfs">{t("sandboxStorageTmpfs")}</SegmentedControl.Item>
							<SegmentedControl.Item value="layer">{t("sandboxStorageLayer")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxUser")}</Field.Label>
						<Input autoComplete="off" value={user} onValueChange={changed(setUser)} />
					</Field.Root>
					<CheckRow
						checked={docker}
						disabled={busy}
						label={t("sandboxDocker")}
						onChange={changed((value: boolean) => {
							setDocker(value);
							if (!value) setDockerConfirm(false);
						})}
					/>
					{docker && (
						<>
							<RowNote>{t("sandboxDockerWarning")}</RowNote>
							<CheckRow
								checked={dockerConfirm}
								disabled={busy}
								label={t("sandboxDockerConfirm")}
								onChange={changed(setDockerConfirm)}
							/>
						</>
					)}
				</>
			)}
			<CheckRow
				checked={verifiedHttp1}
				disabled={busy}
				label={t("machineConfirmHttp1")}
				onChange={changed(confirmHttp1)}
			/>
			<Button
				type="button"
				disabled={busy || !valid || activeHold.kind !== "ready"}
				pending={action.pending}
				onClick={requestReview}
			>
				{mode === "sandbox" ? t("sandboxReview") : t("machineReview")}
			</Button>
			{mode === "sandbox" && (
				<Stack gap="small">
					<Button type="button" disabled={busy || sandboxHold.kind !== "ready"} onClick={requestCleanup}>
						{t("sandboxCleanup")}
					</Button>
					<RowNote>{t("sandboxReconcileLead")}</RowNote>
					<Button
						type="button"
						disabled={busy || !from || !hostValid || sandboxHold.kind !== "ready"}
						onClick={requestReconcile}
					>
						{t("sandboxReconcile")}
					</Button>
				</Stack>
			)}
			{cleaned && <RowNote>{cleaned}</RowNote>}
			<ErrorLine text={action.error ?? (activeHold.kind === "failed" ? activeHold.error : undefined)} />
			{mode === "enrol" && review && valid && (
				<Stack gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<Text>{t("machineReviewed", review.user, review.workload)}</Text>
					<Text>{t("machineReviewedEngine", review.instance, review.engine)}</Text>
					<Text>{t("machineReviewedImage", review.image)}</Text>
					<RowNote>{t("machineReviewedWarning")}</RowNote>
				</Stack>
			)}
			{mode === "sandbox" && sandboxReview && valid && (
				<Stack gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<Text>{sandboxReview.summary}</Text>
					<Text>{t("machineReviewedEngine", sandboxReview.instance, sandboxReview.engine)}</Text>
					<Text>{t("machineReviewedImage", sandboxReview.imageId || sandboxReview.image)}</Text>
					{sandboxReview.problems.length > 0 && (
						<>
							<Text>{t("sandboxProblems")}</Text>
							{sandboxReview.problems.map((problem) => (
								<RowNote key={problem}>{problem}</RowNote>
							))}
						</>
					)}
					{sandboxReview.warnings.map((warning) => (
						<RowNote key={warning}>{warning}</RowNote>
					))}
					<RowNote>{t("machineReviewedWarning")}</RowNote>
					<details>
						<summary>{t("sandboxCompose")}</summary>
						<pre style={{ overflowX: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
							{sandboxReview.compose}
						</pre>
					</details>
				</Stack>
			)}
		</Stack>
	);
}
