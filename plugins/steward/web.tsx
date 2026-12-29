// Steward Settings: upstream picker, PowerToys-identical whitelist
// dual-list, Auto routing with the shared model-order component and a simple
// router-model picker, masking summary and last routing decision.
import { Button, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import type { ModelInfo, ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import {
	CheckRow,
	ErrorLine,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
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
import { normalizeStewardConfig, supportedUpstreamKind } from "./model.ts";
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
	self.contribute(Translations, messages.translations);
});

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
	const [candidates, setCandidates] = useState<
		{ rows: ProviderRows[]; kinds: { provider: string; kind: string }[] } | undefined
	>(undefined);
	useEffect(() => {
		if (!configure?.candidates) return;
		let alive = true;
		void action.run(async (ctx) => {
			const result = await configure.candidates({}, ctx);
			if (alive) setCandidates(result as never);
		});
		return () => {
			alive = false;
		};
	}, [configure?.candidates, action.run]);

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
		suggestedRouterModel(tiers) ?? cheapestOfferedModel(offered);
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
	const upstreamOptions = [
		{ value: "", label: t("upstreamNone") },
		...(candidates?.rows ?? [])
			.filter((row) => supportedUpstreamKind(candidates?.kinds.find((k) => k.provider === row.provider)?.kind ?? ""))
			.map((row) => ({ value: row.provider as string, label: `${row.name} (${row.providerName})` })),
	];
	const routerOptions = [
		{ value: "", label: t("routerModelNone") },
		...offered.map((m) => ({
			value: m.model as string,
			label: `${m.name}${priceHintFor(m.cost) ? ` · ${priceHintFor(m.cost)}` : ""}`,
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
					onPick={(next) =>
						configure?.setUpstream && void action.run((ctx) => configure.setUpstream({ upstream: next }, ctx))
					}
					options={upstreamOptions}
					pending={action.pending}
					presentation="dropdown"
					value={config.upstream}
				/>
				<ValueRow label={t("maskingHeading")} value={t("maskedCount", status.masked, status.exposed)} />
			</RowList>
			<RowNote>{t("hideNote")}</RowNote>

			<RowHeading>{t("whitelistHeading")}</RowHeading>
			<RowNote>{t("whitelistNote")}</RowNote>
			<TransferPicker<ListedModel>
				available={{
					...transferSide(partition.availableRows),
					title: t("availableTitle"),
					badge: String(partition.totalAvailable),
					search: t("availableSearch"),
					empty: t("availableEmpty"),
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
				pending={action.pending}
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
					onPick={(next) => saveRouter({ routerModel: next })}
					options={routerOptions}
					pending={action.pending}
					presentation="dropdown"
					value={config.routerModel}
				/>
				{suggested ? (
					<ValueRow
						label={t("routerSuggested", suggested.name)}
						value={
							<Button
								pending={action.pending}
								onClick={() => saveRouter({ routerModel: suggested.model as string })}
							>
								{t("chooseUpstream")}
							</Button>
						}
					/>
				) : null}
				<PickRow<string>
					label={t("fallbackLabel")}
					onPick={(next) => saveRouter({ fallbackModel: next })}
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
						badge: infoFor ? undefined : "Unavailable",
						tierLabel: tier.tier,
						...(config.routerModel === tier.model ? { badge: "Router" } : {}),
					};
				})}
				onChange={(ids) => saveRouter({ order: ids })}
				labels={{
					listLabel: t("orderHeading"),
					leastPowerful: "Least powerful",
					fallback: config.fallbackModel ? undefined : "Fallback",
					mostPowerful: "Most powerful",
					empty: t("allowedEmpty"),
					dragHandle: (label) => `Drag ${label} to reorder`,
					dragInstructions: "Use arrow keys to move, Home and End for the ends.",
					moveUp: (label) => `Move ${label} towards least powerful`,
					moveDown: (label) => `Move ${label} towards most powerful`,
					moved: (label, position, total) => `${label} is now ${position} of ${total}, least to most powerful.`,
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
