import { Button, Field, Input, SegmentedControl, Stack, Text } from "@earendil-works/elanor-react";
import { type Context, type Static, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	AddThing,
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
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type EndpointId, EndpointKind } from "./contract.ts";
import {
	ContainerMachine,
	MachineDiscovery,
	MachineDraft,
	type MachineMakeInput,
	type MachineReview,
	SandboxDraft,
	SandboxPreparation,
	type SandboxReview,
	type StockImageCheck,
} from "./machine-contract.ts";
import { messages } from "./messages.ts";
import { PortainerSandboxTemplatesPreference, stockTemplate } from "./sandbox-templates.ts";

type InputValue = Static<typeof MachineMakeInput>;
const EMPTY_READ = [] as const;
const CURRENT = ["current"] as const;
const TEMPLATE_PARAMS = { key: PortainerSandboxTemplatesPreference.name };
type Mode = "enrol" | "sandbox";
type Preset = "small" | "medium" | "large";
type Network = "none" | "egress";
type Storage = "tmpfs" | "layer";

export type MachineStart = { workspace: WorkspaceId; source: EndpointId; environment: number; container?: string };
const MachineStartContext = createContext<MachineStart | undefined>(undefined);
const ADD_MACHINE = { kind: ContainerMachine.name } as const;

// AddThing starts on the kind, not on caller-supplied Make input. This suggestion only
// exists inside this sheet, even when its native frame uses a portal. Review is still required.
export function PortainerMachineAdd({ start, onClose }: { start: MachineStart; onClose: () => void }) {
	return (
		<MachineStartContext.Provider value={start}>
			<AddThing
				kind={ContainerMachine}
				start={ADD_MACHINE}
				workspace={start.workspace}
				onClose={onClose}
				onAdded={onClose}
			/>
		</MachineStartContext.Provider>
	);
}

function useInventory<T>(read: ((ctx: Context) => Promise<T>) | null) {
	const { overlap } = useAction();
	const [attempt, setAttempt] = useState(0);
	const [reply, setReply] = useState<{ read: typeof read; attempt: number; value?: T; error?: string }>();
	useEffect(() => {
		if (!read) return;
		const request = new AbortController();
		void overlap((ctx) => read(withAbortSignal(request.signal, ctx))).then((result) => {
			if (!request.signal.aborted)
				setReply({
					read,
					attempt,
					...(result.kind === "done" ? { value: result.value } : { error: result.error }),
				});
		});
		return () => request.abort();
	}, [read, attempt, overlap]);
	const current = reply?.read === read && reply.attempt === attempt ? reply : undefined;
	return {
		value: current?.value,
		error: current?.error,
		loading: read !== null && !current,
		retry: () => setAttempt((n) => n + 1),
	};
}

export function ContainerMachineMake(props: MakeProps<InputValue>) {
	const suggestion = useContext(MachineStartContext);
	return (
		<ReviewForm
			key={props.workspace}
			{...props}
			start={suggestion?.workspace === props.workspace ? suggestion : undefined}
		/>
	);
}

function ReviewForm({ workspace, onState, blocked, start }: MakeProps<InputValue> & { start?: MachineStart }) {
	const { t } = useMessages(messages);
	const hold = useHeld(MachineDraft, { workspace }, EMPTY_READ);
	const sandboxHold = useHeld(SandboxDraft, { workspace }, EMPTY_READ);
	const discoveryHold = useHeld(MachineDiscovery, { workspace }, EMPTY_READ);
	const discovery = discoveryHold.kind === "ready" ? discoveryHold.held.plain : undefined;
	const action = useAction();
	const preparationAction = useAction();
	const candidates = useThings(workspace, { kind: EndpointKind });
	const choices =
		candidates.kind === "ready"
			? candidates.rows
					.filter((row) => row.available && !row.hidden && row.ticks.includes("edit"))
					.map((row) => ({ value: row.thing as EndpointId, label: row.name }))
			: [];
	const [mode, setMode] = useState<Mode>(start?.container ? "enrol" : "sandbox");
	const [manual, setManual] = useState(false);
	const templateHold = useHeld(MyPreferences, mode === "sandbox" && !manual ? TEMPLATE_PARAMS : undefined, CURRENT);
	const currentTemplates = templateHold.kind === "ready" ? templateHold.held.data.current : undefined;
	const templates =
		currentTemplates?.version === PortainerSandboxTemplatesPreference.version
			? readPreferenceValue(PortainerSandboxTemplatesPreference, currentTemplates)
			: [];
	const templateOptions = new Map(
		templates.map((template) => [JSON.stringify([template.name, template.image]), template]),
	);
	const [templateChoice, setTemplateChoice] = useState<string>();
	const [prepared, setPrepared] = useState<{ imageId: string; pin: string }>();
	const [imageCheck, setImageCheck] = useState<Static<typeof StockImageCheck>>();
	const [preparationError, setPreparationError] = useState<string>();
	const [preparationFailed, setPreparationFailed] = useState(false);
	const [expiredCheck, setExpiredCheck] = useState(false);
	const [preparingImage, setPreparingImage] = useState(false);
	const prepLife = useRef<AbortController>(undefined);
	const preparationButton = useRef<HTMLButtonElement>(null);
	const preparedStatus = useRef<HTMLDivElement>(null);
	const reviewButton = useRef<HTMLButtonElement>(null);
	const stagedTemplate = templateChoice === undefined ? undefined : templateOptions.get(templateChoice);
	const [source, setSource] = useState<EndpointId | null>(start?.source ?? null);
	const [environment, setEnvironment] = useState(start ? String(start.environment) : "");
	const [selectedHostChoice, setHostChoice] = useState<string>();
	const [engines, setEngines] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [autoHost, setAutoHost] = useState(!start);
	const [container, setContainer] = useState(start?.container ?? "");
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
	const soleSource = choices.length === 1 ? choices[0]?.value : undefined;
	const hostRead = useMemo(
		() =>
			discovery && from !== undefined && !manual ? (ctx: Context) => discovery.hosts({ source: from }, ctx) : null,
		[discovery, from, manual],
	);
	const hosts = useInventory(hostRead);
	const eligibleHosts = hosts.value?.items.filter((entry) => entry.choice !== undefined && !entry.issue) ?? [];
	const soleHost = eligibleHosts.length === 1 && !hosts.value?.limited ? eligibleHosts[0] : undefined;
	const candidateHost = eligibleHosts.find((entry) => String(entry.id) === environment);
	const hostChoice =
		selectedHostChoice === undefined || candidateHost?.choice === selectedHostChoice
			? candidateHost?.choice
			: undefined;
	const canonicalEnvironment = /^[1-9][0-9]{0,9}$/.test(environment) && Number.isInteger(host) && host <= 2147483647;
	const hostValid = manual ? canonicalEnvironment : hostChoice !== undefined;
	const enginePin = hostChoice === undefined ? undefined : engines.get(hostChoice);
	// Keep the first Engine for each host choice in this listing, even across modes or a
	// move to another host and back. Refreshing hosts deliberately starts a new listing.
	const engineRead = useMemo(
		() =>
			discovery && from !== undefined && !manual && hostChoice !== undefined && enginePin === undefined
				? (ctx: Context) => discovery.bind({ source: from, environment: host, choice: hostChoice }, ctx)
				: null,
		[discovery, from, hostChoice, host, manual, enginePin],
	);
	const engine = useInventory(engineRead);
	useLayoutEffect(() => {
		const result = engine.value;
		if (hostChoice !== undefined && result && enginePin === undefined)
			setEngines((previous) =>
				previous.has(hostChoice) ? previous : new Map(previous).set(hostChoice, result.pin),
			);
	}, [hostChoice, engine.value, enginePin]);
	const targetRead = useMemo(
		() =>
			discovery && from !== undefined && !manual && hostChoice !== undefined && enginePin !== undefined
				? (ctx: Context) =>
						discovery.targets({ source: from, environment: host, mode, choice: hostChoice, enginePin }, ctx)
				: null,
		[discovery, from, hostChoice, host, manual, mode, enginePin],
	);
	const targets = useInventory(targetRead);
	const preparedValid = !manual && mode === "sandbox" && prepared?.imageId === image && prepared.pin === enginePin;
	const targetItems = targets.value?.items ?? [];
	const availableTargets =
		preparedValid && !targetItems.some((entry) => entry.id === prepared.imageId)
			? [...targetItems, { id: prepared.imageId, name: t("sandboxPreparedImageName") }]
			: targetItems;
	const chosen = availableTargets.find((entry) => entry.id === (mode === "sandbox" ? image : container));
	const discoveryPin = manual ? undefined : preparedValid ? prepared.pin : targets.value?.pin;
	const targetValid = manual || preparedValid || (chosen !== undefined && discoveryPin !== undefined);
	const canPrepare =
		mode === "sandbox" &&
		!manual &&
		stagedTemplate !== undefined &&
		stockTemplate(stagedTemplate.image) !== undefined;
	const preparationHold = useHeld(SandboxPreparation, canPrepare ? { workspace } : undefined, EMPTY_READ);
	const prepRemote = preparationHold.kind === "ready" ? preparationHold.held.plain : undefined;
	const preparationScope =
		canPrepare && verifiedHttp1 && from && hostChoice && enginePin
			? JSON.stringify([from, host, hostChoice, enginePin, templateChoice])
			: undefined;
	useLayoutEffect(() => {
		if (preparationScope && prepRemote) {
			const request = new AbortController();
			prepLife.current = request;
			return () => {
				request.abort();
				prepLife.current = undefined;
				setImageCheck(undefined);
				setPreparationError(undefined);
				setPreparationFailed(false);
				setExpiredCheck(false);
				setPreparingImage(false);
			};
		}
	}, [preparationScope, prepRemote]);
	useEffect(() => {
		if (!imageCheck || preparingImage) return;
		const timer = setTimeout(
			() => {
				setImageCheck(undefined);
				setExpiredCheck(true);
			},
			Math.max(0, imageCheck.expiresAt - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [imageCheck, preparingImage]);
	const ttlHours = Number(ttl);
	const enrolValid = verifiedHttp1 && from !== undefined && hostValid && targetValid && /^[a-f0-9]{64}$/.test(id);
	const sandboxValid =
		verifiedHttp1 &&
		from !== undefined &&
		hostValid &&
		targetValid &&
		templateChoice === undefined &&
		/^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/.test(image.trim()) &&
		Number.isFinite(ttlHours) &&
		ttlHours >= 0.25 &&
		ttlHours <= 168 &&
		/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(user.trim()) &&
		(!docker || dockerConfirm);
	const valid = mode === "enrol" ? enrolValid : sandboxValid;
	const busy = blocked || action.pending || preparationAction.pending;
	useLayoutEffect(() => {
		if (preparedValid) {
			if (reviewButton.current && !reviewButton.current.disabled) reviewButton.current.focus();
			else preparedStatus.current?.focus();
		}
	}, [preparedValid]);
	useLayoutEffect(() => {
		if (preparationError || expiredCheck) preparationButton.current?.focus();
	}, [preparationError, expiredCheck]);
	const activeHold = mode === "enrol" ? hold : sandboxHold;
	const name =
		mode === "enrol"
			? enrolValid
				? t("machineName", id.slice(0, 12))
				: ""
			: sandboxValid
				? t("sandboxName", preset, chosen?.name || (manual ? image.trim() : image.slice(0, 19)))
				: "";
	const invalidateReview = useCallback((targetChanged = false) => {
		latest.current++;
		setReview(undefined);
		setSandboxReview(undefined);
		if (targetChanged) {
			confirmHttp1(false);
			setDockerConfirm(false);
		}
	}, []);
	const changed =
		<T,>(next: (value: T) => void, targetChanged = false) =>
		(value: T) => {
			invalidateReview(targetChanged);
			next(value);
		};
	const clearTarget = () => {
		setContainer("");
		setImage("");
		setPrepared(undefined);
		setTemplateChoice(undefined);
	};
	const changeHost = (next: string) => {
		const choice = manual ? undefined : eligibleHosts.find((entry) => String(entry.id) === next)?.choice;
		if (next === environment && choice === selectedHostChoice) return;
		changed(setEnvironment, true)(next);
		setHostChoice(choice);
		clearTarget();
	};
	const changeSource = (next: EndpointId) => {
		if (next === source) return;
		changed(setSource, true)(next);
		setAutoHost(true);
		setHostChoice(undefined);
		setEngines(new Map());
		setEnvironment("");
		clearTarget();
	};
	const changeManual = (next: boolean) => {
		changed(setManual, true)(next);
		setTemplateChoice(undefined);
		if (!next && environment && !canonicalEnvironment) {
			setEnvironment("");
			setHostChoice(undefined);
			setEngines(new Map());
			setAutoHost(false);
			clearTarget();
		}
	};
	const changeImage = (value: string) => {
		if (value !== image) setDockerConfirm(false);
		setTemplateChoice(undefined);
		setPrepared(undefined);
		changed(setImage)(value);
	};
	const chooseTemplate = (key: string) => {
		if (!templateOptions.has(key)) return;
		// A template is a reference for later preparation, never a prepared image selection.
		changeImage("");
		setDockerConfirm(false);
		setTemplateChoice(key);
	};
	const refreshHosts = () => {
		invalidateReview(true);
		setEnvironment("");
		setHostChoice(undefined);
		setEngines(new Map());
		setAutoHost(false);
		clearTarget();
		hosts.retry();
	};
	useLayoutEffect(() => {
		if (source === null && soleSource !== undefined) setSource(soleSource);
	}, [source, soleSource]);
	const autoHostId = soleHost?.id;
	const autoHostChoice = soleHost?.choice;
	useLayoutEffect(() => {
		if (manual || !autoHost || environment || autoHostId === undefined || autoHostChoice === undefined) return;
		invalidateReview(true);
		setEnvironment(String(autoHostId));
		setHostChoice(autoHostChoice);
	}, [manual, autoHost, environment, autoHostId, autoHostChoice, invalidateReview]);
	useLayoutEffect(() => {
		// Bind a prefilled or manual canonical ID only on its first guided listing.
		if (!manual && hostChoice !== undefined && selectedHostChoice === undefined) setHostChoice(hostChoice);
	}, [manual, hostChoice, selectedHostChoice]);
	useLayoutEffect(() => {
		// A refused or replaced inventory cannot leave a reviewed guided selection ready.
		if (manual || (hostChoice !== undefined && (chosen || preparedValid))) return;
		invalidateReview();
		setDockerConfirm(false);
	}, [manual, hostChoice, chosen, preparedValid, invalidateReview]);
	// Returning to Edit after a refused or retiring hold is a fresh review, including for a reply in flight.
	useLayoutEffect(() => {
		if (source === null || (from !== undefined && activeHold.kind === "ready")) return;
		invalidateReview(true);
	}, [source, from, activeHold.kind, invalidateReview]);
	useEffect(() => {
		if (!review && !sandboxReview) return;
		const expires = setTimeout(() => {
			setReview(undefined);
			setSandboxReview(undefined);
		}, 120000);
		return () => clearTimeout(expires);
	}, [review, sandboxReview]);

	useMakeState(onState, (): MakeState<InputValue> => {
		if (activeHold.kind === "loading" || candidates.kind === "loading" || action.pending || preparationAction.pending)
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
		preparationAction.pending,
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
					{
						source: from,
						environment: host,
						container: id,
						verifiedHttp1: true,
						...(discoveryPin ? { discovery: discoveryPin } : {}),
					},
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
						...(discoveryPin ? { discovery: discoveryPin } : {}),
					},
					ctx,
				);
				if (request === latest.current) setSandboxReview(checked);
			}
		});
	};

	const checkImage = () => {
		const scope = prepLife.current;
		if (busy || !scope || !prepRemote || !stagedTemplate || !from || !enginePin || !preparationScope) return;
		setImageCheck(undefined);
		setPreparationError(undefined);
		setExpiredCheck(false);
		void preparationAction
			.run((ctx) =>
				prepRemote.check(
					{
						source: from,
						environment: host,
						reference: stagedTemplate.image,
						hostPin: enginePin,
						verifiedHttp1: true,
					},
					withAbortSignal(scope.signal, ctx),
				),
			)
			.then((result) => {
				if (scope.signal.aborted) return;
				if (result.kind === "done") setImageCheck(result.value);
				if (result.kind === "failed") setPreparationError(result.error);
			});
	};

	const prepareImage = () => {
		const scope = prepLife.current;
		if (busy || !scope || !prepRemote || !preparationScope || !enginePin || !imageCheck) return;
		if (imageCheck.expiresAt <= Date.now()) {
			setImageCheck(undefined);
			setExpiredCheck(true);
			return;
		}
		setPreparingImage(true);
		void preparationAction
			.run((ctx) =>
				prepRemote.prepare({ confirmation: imageCheck.confirmation }, withAbortSignal(scope.signal, ctx)),
			)
			.then((result) => {
				if (scope.signal.aborted) return;
				setPreparingImage(false);
				if (result.kind === "busy") return;
				setImageCheck(undefined);
				if (result.kind === "failed") {
					setPreparationError(result.error);
					setPreparationFailed(true);
				}
				if (result.kind === "done") {
					changeImage(result.value.imageId);
					setPrepared({ imageId: result.value.imageId, pin: enginePin });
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
					if (next && next !== mode) {
						changed(setMode, true)(next);
						if (!manual) clearTarget();
					}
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
						onChange={changeSource}
						value={from ?? null}
					/>
				</fieldset>
			)}
			<CheckRow checked={manual} disabled={busy} label={t("machineManual")} onChange={changeManual} />
			{manual ? (
				<>
					<Field.Root disabled={busy}>
						<Field.Label>{t("machineEnvironment")}</Field.Label>
						<Input inputMode="numeric" value={environment} onValueChange={changeHost} />
					</Field.Root>
					{mode === "enrol" ? (
						<Field.Root disabled={busy}>
							<Field.Label>{t("machineContainer")}</Field.Label>
							<Input autoComplete="off" value={container} onValueChange={changed(setContainer)} />
						</Field.Root>
					) : (
						<Field.Root disabled={busy}>
							<Field.Label>{t("sandboxImage")}</Field.Label>
							<Input autoComplete="off" value={image} onValueChange={changeImage} />
						</Field.Root>
					)}
				</>
			) : from !== undefined ? (
				<Stack gap="small">
					{discoveryHold.kind === "loading" || hosts.loading ? (
						<LoadingStatus label={t("machineHostsLoading")} />
					) : null}
					{!discovery && discoveryHold.kind !== "loading" ? (
						<RowNote>{t("machineDiscoveryUnavailable")}</RowNote>
					) : null}
					{hosts.error && (
						<>
							<ErrorLine text={hosts.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={refreshHosts}>
								{t("machineRetryHosts")}
							</Button>
						</>
					)}
					{hosts.value && (
						<>
							<TargetPicker
								items={eligibleHosts.map((entry) => ({
									value: String(entry.id),
									label: t("machineHostName", entry.name, entry.id),
								}))}
								label={t("machineHostPicker")}
								placeholder={t("machineHostPicker")}
								value={hostChoice === undefined ? null : environment}
								onChange={changeHost}
								disabled={busy || !eligibleHosts.length}
							/>
							{!eligibleHosts.length && <RowNote>{t("machineHostsEmpty")}</RowNote>}
							{environment && hostChoice === undefined && (
								<RowNote>{t("machineHostMissing", environment)}</RowNote>
							)}
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={refreshHosts}>
								{t("machineRefreshHosts")}
							</Button>
							{hosts.value.limited && <RowNote>{t("machineInventoryLimited")}</RowNote>}
							{hosts.value.items.some((entry) => entry.issue) && (
								<details>
									<summary>{t("machineHostsUnavailable")}</summary>
									{hosts.value.items.map(
										(entry) =>
											entry.issue && (
												<RowNote key={entry.id}>
													{t("machineHostIssue", entry.name, entry.id, entry.issue)}
												</RowNote>
											),
									)}
								</details>
							)}
						</>
					)}
					{engine.loading && <LoadingStatus label={t("machineCheckingHost")} />}
					{engine.error && (
						<>
							<ErrorLine text={engine.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={engine.retry}>
								{t("machineRetryHostCheck")}
							</Button>
						</>
					)}
					{targets.loading && (
						<LoadingStatus label={t(mode === "sandbox" ? "machineImagesLoading" : "machineContainersLoading")} />
					)}
					{targets.error && (
						<>
							<ErrorLine text={targets.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={targets.retry}>
								{t("machineRetryTargets")}
							</Button>
						</>
					)}
					{(targets.value || preparedValid) && (
						<>
							<TargetPicker
								items={availableTargets.map((entry) => ({
									value: entry.id,
									label: t(
										"machineTargetName",
										entry.name || t(mode === "sandbox" ? "machineUntaggedImage" : "machineUnnamedContainer"),
										entry.id.replace(/^sha256:/, "").slice(0, 12),
									),
								}))}
								label={t(mode === "sandbox" ? "machineImagePicker" : "machineContainerPicker")}
								placeholder={t(mode === "sandbox" ? "machineImagePicker" : "machineContainerPicker")}
								value={chosen?.id ?? null}
								onChange={mode === "sandbox" ? changeImage : changed(setContainer)}
								disabled={busy || !availableTargets.length}
							/>
							{!availableTargets.length && (
								<RowNote>{t(mode === "sandbox" ? "machineImagesEmpty" : "machineContainersEmpty")}</RowNote>
							)}
							{(mode === "sandbox" ? image : container) && !chosen && !preparedValid && (
								<RowNote>{t("machineTargetMissing")}</RowNote>
							)}
							{targets.value?.limited && <RowNote>{t("machineInventoryLimited")}</RowNote>}
						</>
					)}
				</Stack>
			) : null}
			{mode === "sandbox" && !manual && templateOptions.size > 0 && (
				<Stack gap="small">
					<TargetPicker
						items={Array.from(templateOptions, ([value, { name, image }]) => ({
							value,
							label: t("sandboxTemplateOption", name, image),
						}))}
						label={t("sandboxTemplatePicker")}
						placeholder={t("sandboxTemplatePicker")}
						value={stagedTemplate ? (templateChoice ?? null) : null}
						onChange={chooseTemplate}
						disabled={busy}
					/>
					{stagedTemplate && (
						<>
							<Text style={{ overflowWrap: "anywhere" }}>
								<code>{stagedTemplate.image}</code>
							</Text>
							<RowNote>{t("sandboxTemplateStaged")}</RowNote>
						</>
					)}
				</Stack>
			)}
			{stagedTemplate && !canPrepare && <RowNote>{t("sandboxTemplateUnsupported")}</RowNote>}
			{canPrepare && stagedTemplate && (
				<Stack gap="small">
					<RowNote>{t("sandboxTemplateCheckLead")}</RowNote>
					{preparationHold.kind === "failed" && <RowNote>{t("sandboxTemplatePrepareUnavailable")}</RowNote>}
					<Button
						type="button"
						disabled={busy || !prepRemote || !preparationScope}
						pending={preparationAction.pending && !preparingImage}
						ref={preparationButton}
						onClick={checkImage}
					>
						{t("sandboxTemplateRegistryCheck")}
					</Button>
					{expiredCheck && <RowNote>{t("sandboxTemplatePrepareExpired")}</RowNote>}
					{imageCheck && preparationScope && (
						<Stack gap="small" style={{ overflowWrap: "anywhere" }}>
							<Text>
								<code>{imageCheck.reference}</code>
							</Text>
							<RowNote>{t("sandboxTemplatePrepareRegistry", imageCheck.registry)}</RowNote>
							<Text>
								{t("sandboxTemplatePrepareDigest")} <code>{imageCheck.manifestDigest}</code>
							</Text>
							<RowNote>
								{t(
									"sandboxTemplatePrepareTarget",
									t("machineHostName", candidateHost?.name ?? "", imageCheck.environment),
									imageCheck.engine,
									imageCheck.architecture,
								)}
							</RowNote>
							<RowNote>{t("sandboxTemplatePrepareRecipe", imageCheck.recipe)}</RowNote>
							<Text>
								{t("sandboxTemplatePrepareDaemon")} <code>{imageCheck.daemonDigest}</code>
							</Text>
							<RowNote>
								{t("sandboxTemplatePrepareImpact", Math.ceil(imageCheck.downloadBytes / 1024 ** 2))}
							</RowNote>
							<RowNote>{t("sandboxTemplatePrepareCompat")}</RowNote>
						</Stack>
					)}
					{(imageCheck || preparingImage) && (
						<Button
							type="button"
							disabled={busy || !preparationScope}
							pending={preparingImage}
							onClick={prepareImage}
						>
							{t("sandboxTemplatePrepare")}
						</Button>
					)}
					<ErrorLine text={preparationError} />
					{preparationFailed && <RowNote>{t("sandboxTemplatePrepareFailed")}</RowNote>}
				</Stack>
			)}
			{preparedValid && (
				<Stack ref={preparedStatus} tabIndex={-1} gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<RowNote>{t("sandboxTemplatePrepared")}</RowNote>
					<Text>
						<code>{prepared.imageId}</code>
					</Text>
				</Stack>
			)}

			{mode === "sandbox" && (
				<>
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
				ref={reviewButton}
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
