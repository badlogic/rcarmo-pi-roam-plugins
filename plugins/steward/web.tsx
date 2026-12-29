// Steward Settings: upstream picker, PowerToys-identical whitelist
// dual-list, Auto routing with the shared model-order component and a simple
// router-model picker, masking summary and last routing decision.
import { Button, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import type { ModelInfo, ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { AgentConversation, ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import {
	CheckRow,
	type ConversationView,
	ErrorLine,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useComponent,
	useHeld,
	useMessages,
	useTargetNames,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import {
	type ComposerButtonProps,
	composerPart,
	type EntryRendererProps,
	entryRenderer,
	TranscriptEntryLink,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo, useState } from "react";
import {
	groupedModels,
	type ListedModel,
	listedProviders,
	MAX_MODEL_ALLOWLIST_ITEMS,
	partitionAllowlistProviderRows,
	rankedModels,
} from "../../shared/model-allowlist/model-allowlist.ts";
import { ModelOrder } from "../../shared/model-order/model-order.tsx";
import { TransferPicker } from "../../shared/transfer-picker/transfer-picker.tsx";
import { StewardModels } from "./contract.ts";
import { StewardIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { normalizeStewardConfig } from "./model.ts";
import { lastRoutedBackend } from "./route-hint.ts";
import styles from "./route-tag.module.css";
import { RouteTag, type RouteTagData } from "./route-tag.ts";
import {
	capabilityHintFor,
	cheapestOfferedModel,
	priceHintFor,
	suggestedRouterModel,
	tierOrderingForConfig,
} from "./router.ts";

const READ = ["config", "status", "lastDecision", "info", "models", "modelsRefreshedAt"] as const;
const EMPTY_RECENT = new Map<never, number>();

export default defineFacet((_host, self) => {
	thingPage(self, StewardModels, {
		title: messages.message("kindTitle"),
		icon: StewardIcon,
		views: [],
		configuration: true,
		status: { component: Status, read: ["status", "config"] },
		settings: { component: Settings, read: READ },
	});
	entryRenderer(self, RouteTag, RoutedResponse);
	composerPart(self, { slot: "footer", part: "rcarmo.steward.router-backend", component: RouterBackendHint });
	self.contribute(Translations, messages.translations);
});

const READ_CHOICE = ["model"] as const;
const READ_VIEW = ["view"] as const;
function RouterBackendHint({ where }: ComposerButtonProps) {
	const { t } = useMessages(messages);
	const { workspace, session, conversation } = where;
	const params = session !== undefined && conversation !== undefined ? { session, conversation } : undefined;
	const choice = useHeld(ConversationChoice, params, READ_CHOICE);
	const selected = choice.kind === "ready" ? choice.held.data.model : null;
	const provider = selected?.model === "auto" ? selected.provider : undefined;
	const { things } = useTargetNames({ things: provider === undefined ? [] : [provider], at: workspace });
	const steward = provider !== undefined && things.get(provider)?.kind === StewardModels.name;
	const feed = useHeld(AgentConversation, steward ? params : undefined, READ_VIEW);
	const backend =
		steward && conversation !== undefined && feed.kind === "ready"
			? lastRoutedBackend(feed.held.data.view as ConversationView | null, conversation)
			: undefined;
	return backend === undefined ? null : <span className={styles.hint}>{t("lastRouted", backend)}</span>;
}

function RoutedResponse({ entry, committed, session, conversation }: EntryRendererProps<RouteTagData>) {
	const { t } = useMessages(messages);
	const EntryLink = useComponent(TranscriptEntryLink);
	const data = entry.data;
	if (committed === undefined || committed.model !== undefined || typeof data?.backend !== "string") return null;
	const label = t("lastRouted", data.backend);
	return (
		<Text className={styles.caption}>
			{data.separated && EntryLink !== undefined ? (
				<EntryLink session={session} conversation={conversation} entry={data.answer}>
					{(href) => (
						<a href={href} aria-label={t("viewRoutedResponse", label)} data-pi-roam-reactivate="">
							{label}
						</a>
					)}
				</EntryLink>
			) : (
				label
			)}
		</Text>
	);
}

function Status({ held }: ThingSettingsProps<typeof StewardModels, readonly ["status", "config"]>) {
	const { t } = useMessages(messages);
	const { status, config } = held.data;
	const said =
		status.state === "ready"
			? t("statusReady", status.exposed, config.upstreamName || config.providerType)
			: status.state === "empty"
				? t("statusEmpty")
				: status.state === "upstreamMissing"
					? t("statusMissing")
					: status.state === "unsupported"
						? t("statusUnsupported")
						: t("statusUnconfigured");
	return <Text data-steward-status={status.state}>{said}</Text>;
}

function transferSide(rows: readonly ProviderRows[]) {
	const groups = groupedModels(listedProviders(rows), EMPTY_RECENT, undefined);
	return {
		groups: groups.map((group) => ({ key: group.provider, label: group.providerLabel, items: group.models })),
		rank: (query: string) => rankedModels(groups, query),
	};
}

function Settings({ held, readOnly }: ThingSettingsProps<typeof StewardModels, typeof READ>) {
	const { t } = useMessages(messages);
	const config = useMemo(() => normalizeStewardConfig(held.data.config), [held.data.config]);
	const configure = readOnly ? undefined : held.can.configure;
	const action = useAction(configure);
	const { overlap: loadCandidates, error: candidatesError } = useAction(configure);
	const [candidates, setCandidates] = useState<
		{ rows: ProviderRows[]; kinds: { provider: string; kind: string }[] } | undefined
	>(undefined);
	useEffect(() => {
		if (!configure?.candidates) return;
		let alive = true;
		void loadCandidates((ctx) => configure.candidates({}, ctx)).then((result) => {
			if (alive && result.kind === "done") setCandidates(result.value as never);
		});
		return () => {
			alive = false;
		};
	}, [configure?.candidates, loadCandidates]);
	const candidatesReady = candidates !== undefined;

	const upstreamRow = candidates?.rows.find((row) => row.provider === config.upstream);
	const offered: readonly ModelInfo[] = upstreamRow?.models ?? [];
	const allowlist = useMemo(
		() => ({
			enabled: true,
			models: config.whitelist.map((item) => ({
				provider: config.upstream,
				model: item.model,
				...(item.modelName ? { modelName: item.modelName } : {}),
				providerLabel: config.upstreamName,
			})),
		}),
		[config],
	);
	const partition = useMemo(
		() => partitionAllowlistProviderRows(upstreamRow ? [upstreamRow] : [], allowlist.models as never),
		[upstreamRow, allowlist],
	);
	const tiers = useMemo(() => tierOrderingForConfig(config, offered), [config, offered]);
	const suggested: { model: string; name: string } | undefined =
		cheapestOfferedModel(offered) ?? suggestedRouterModel(tiers);
	const saveWhitelist = async (models: readonly ListedModel[], add: boolean) => {
		if (!configure?.setWhitelist) return false;
		const ids = new Set(models.map((m) => m.info.model as string));
		const next = add
			? [
					...config.whitelist,
					...models
						.filter((m) => !config.whitelist.some((w) => w.model === m.info.model))
						.map((m) => ({ model: m.info.model, modelName: m.info.name })),
				]
			: config.whitelist.filter((w) => !ids.has(w.model));
		const result = await action.run((ctx) =>
			configure.setWhitelist({ whitelist: next.slice(0, MAX_MODEL_ALLOWLIST_ITEMS) }, ctx),
		);
		return result.kind === "done";
	};
	const saveRouter = (
		patch: Partial<{ routerEnabled: boolean; order: string[]; routerModel: string; fallbackModel: string }>,
	) => {
		if (!configure?.setRouter) return;
		void action.run((ctx) =>
			configure.setRouter(
				{
					routerEnabled: patch.routerEnabled ?? config.routerEnabled,
					order: (patch.order ?? config.order) as never,
					routerModel: patch.routerModel ?? config.routerModel,
					fallbackModel: patch.fallbackModel ?? config.fallbackModel,
				},
				ctx,
			),
		);
	};
	const upstreamMissingFromCandidates =
		Boolean(config.upstream) && candidatesReady && !candidates?.rows.some((row) => row.provider === config.upstream);
	const upstreamOptions = [
		{ value: "", label: t("upstreamNone") },
		...(upstreamMissingFromCandidates
			? [
					{
						value: config.upstream as string,
						label: `${config.upstreamName || config.upstream} (${t("unavailableBadge")})`,
					},
				]
			: []),
		...(candidates?.rows ?? []).map((row) => ({
			value: row.provider as string,
			label: `${row.name} (${row.providerName})`,
		})),
	];
	const routerOptions = [
		{ value: "", label: t("routerModelNone") },
		...(config.routerModel && !offered.some((m) => m.model === config.routerModel)
			? [{ value: config.routerModel, label: `${config.routerModel} (${t("unavailableBadge")})` }]
			: []),
		...offered
			.filter((m) => m.model !== "auto")
			.map((m) => ({
				value: m.model as string,
				label: `${m.name} (${m.model})${priceHintFor(m.cost) ? ` · ${priceHintFor(m.cost)}` : ""}`,
			})),
	];
	const fallbackOptions = [
		{ value: "", label: t("fallbackLeast") },
		...tiers.map((tier) => ({ value: tier.model as string, label: tier.name })),
	];
	const { status, lastDecision, info, models, modelsRefreshedAt } = held.data;
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;

	return (
		<Stack gap="small" align="stretch">
			<RowHeading>{t("upstreamHeading")}</RowHeading>
			<RowNote>{t("upstreamNote")}</RowNote>
			<RowList>
				<PickRow<string>
					label={t("upstreamLabel")}
					onPick={
						configure?.setUpstream
							? (next) => void action.run((ctx) => configure.setUpstream({ upstream: next }, ctx))
							: undefined
					}
					options={upstreamOptions}
					pending={action.pending}
					presentation="dropdown"
					value={config.upstream}
				/>
				<ValueRow label={t("maskingHeading")} value={t("maskedCount", status.masked, status.exposed)} />
			</RowList>
			<RowNote>{t("hideNote")}</RowNote>
			{configure && config.upstream && candidatesReady && !upstreamMissingFromCandidates ? (
				<RowNote>
					{t("approvalHelp")}{" "}
					<Button
						pending={action.pending}
						onClick={() => void action.run((ctx) => configure.setUpstream({ upstream: config.upstream }, ctx))}
					>
						{t("approveAgain")}
					</Button>
				</RowNote>
			) : null}
			<RowNote>{t("upstreamSwitchNote")}</RowNote>
			{upstreamMissingFromCandidates ? <RowNote>{t("upstreamHiddenNote")}</RowNote> : null}
			{configure && !candidatesReady ? (
				<RowNote>
					{candidatesError ? t("candidatesFailed") : t("candidatesLoading")}{" "}
					{candidatesError ? (
						<Button
							onClick={() =>
								void loadCandidates((ctx) => configure.candidates({}, ctx)).then((result) => {
									if (result.kind === "done") setCandidates(result.value as never);
								})
							}
						>
							{t("candidatesRetry")}
						</Button>
					) : null}
				</RowNote>
			) : null}

			<RowHeading>{t("whitelistHeading")}</RowHeading>
			<RowNote>{t("whitelistNote")}</RowNote>
			<TransferPicker<ListedModel>
				available={{
					...transferSide(partition.availableRows),
					title: t("availableTitle"),
					badge: String(partition.totalAvailable),
					search: t("availableSearch"),
					empty: !config.upstream
						? t("availableUnconfigured")
						: !candidatesReady
							? candidatesError
								? t("candidatesFailed")
								: t("candidatesLoading")
							: partition.totalAvailable === 0 && partition.totalAllowed > 0
								? t("availableAllWhitelisted")
								: t("availableEmpty"),
				}}
				allowed={{
					...transferSide(partition.allowedRows),
					title: t("allowedTitle"),
					badge: String(partition.totalAllowed),
					search: t("allowedSearch"),
					empty: t("allowedEmpty"),
				}}
				labels={{
					selectVisible: t("selectVisible"),
					clearSelection: t("clearSelection"),
					noMatches: t("noMatches"),
					add: t("addSelected"),
					remove: t("removeSelected"),
					limit: t("limitReached", MAX_MODEL_ALLOWLIST_ITEMS),
				}}
				pending={action.pending || !configure}
				remaining={MAX_MODEL_ALLOWLIST_ITEMS - partition.totalAllowed}
				itemKey={(m) => m.key}
				itemLabel={(m) => m.info.name}
				onAdd={(items) => saveWhitelist(items, true)}
				onRemove={(items) => saveWhitelist(items, false)}
			/>

			<RowHeading>{t("routerHeading")}</RowHeading>
			<RowNote>{t("routerNote")}</RowNote>
			<RowList>
				<CheckRow
					checked={config.routerEnabled}
					description={t("orderNote")}
					disabled={action.pending || !configure}
					label={t("routerEnable")}
					onChange={(next) => saveRouter({ routerEnabled: next })}
				/>
				<PickRow<string>
					label={t("routerModelLabel")}
					onPick={configure ? (next) => saveRouter({ routerModel: next }) : undefined}
					options={routerOptions}
					pending={action.pending}
					presentation="dropdown"
					value={config.routerModel}
				/>
				{suggested && configure && suggested.model !== config.routerModel ? (
					<ValueRow
						label={t("routerSuggested", suggested.name)}
						value={
							<Button
								pending={action.pending}
								onClick={() => saveRouter({ routerModel: suggested.model as string })}
							>
								{t("useSuggested")}
							</Button>
						}
					/>
				) : null}
				<PickRow<string>
					label={t("fallbackLabel")}
					onPick={configure ? (next) => saveRouter({ fallbackModel: next }) : undefined}
					options={fallbackOptions}
					pending={action.pending}
					presentation="dropdown"
					value={config.fallbackModel}
				/>
			</RowList>
			<ModelOrder
				items={tiers.map((tier) => {
					const infoFor = offered.find((m) => m.model === tier.model);
					return {
						id: tier.model,
						label: tier.name,
						provider: config.upstreamName,
						priceHint: priceHintFor(tier.cost),
						capabilityHint: capabilityHintFor(infoFor),
						badge:
							[
								config.routerEnabled && config.routerModel === tier.model ? t("routerBadge") : undefined,
								config.fallbackModel === tier.model ? t("fallbackChip") : undefined,
								candidatesReady && !infoFor ? t("unavailableBadge") : undefined,
							]
								.filter(Boolean)
								.join(" · ") || undefined,
					};
				})}
				onChange={(ids) => saveRouter({ order: ids })}
				labels={{
					listLabel: t("orderHeading"),
					leastPowerful: t("leastPowerful"),
					fallback: config.fallbackModel ? undefined : t("fallbackChip"),
					mostPowerful: t("mostPowerful"),
					empty: t("allowedEmpty"),
					dragHandle: (label) => t("dragHandle", label),
					dragInstructions: t("dragInstructions"),
					moveUp: (label) => t("moveUp", label),
					moveDown: (label) => t("moveDown", label),
					moved: (label, position, total) => t("moved", label, position, total),
				}}
				disabled={action.pending}
				readOnly={!configure}
			/>
			<RowList>
				<ValueRow
					label={t("lastDecision")}
					value={
						lastDecision.chosen
							? `${lastDecision.chosen} · ${lastDecision.tier}${lastDecision.fallback ? " · fallback" : ""} · ${lastDecision.reason}`
							: t("noDecision")
					}
				/>
			</RowList>

			<RowHeading>{t("detailsHeading")}</RowHeading>
			<RowList>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={refresh && { run: () => void action.run((ctx) => refresh({}, ctx)), pending: action.pending }}
				/>
			</RowList>
			<ErrorLine text={action.error} />
		</Stack>
	);
}
