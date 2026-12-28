import { BACKGROUND_CONTEXT, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { PaneReadCache } from "../../shared/pane-read-cache/cache.ts";
import { messages } from "./messages.ts";
import { type ModelUsageHistogram, type ModelUsageStretch, SubscriptionsModelUsage } from "./model-usage.ts";

export type ActiveModel = { session: SessionId; conversation: ConversationKey; choice: ModelChoice };
const READ = ["revision"] as const;
const queries = new PaneReadCache<ModelUsageStretch | null>(8);
const numbers = new Intl.NumberFormat();
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const timeWithSeconds = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const dateTime = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
});
type ModelUsage = { model: string } & (
	| { kind: "loading" | "unavailable" }
	| { kind: "ready"; stretch: ModelUsageStretch }
);

export function useModelUsage(target?: ActiveModel): ModelUsage | undefined {
	const hold = useHeld(
		SubscriptionsModelUsage,
		target ? { session: target.session, conversation: target.conversation } : undefined,
		READ,
	);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const revision = hold.kind === "ready" ? hold.held.data.revision : undefined;
	const provider = target?.choice.provider;
	const model = target?.choice.model;
	const key = target ? JSON.stringify([target.session, target.conversation, provider, model]) : undefined;
	const [value, setValue] = useState<{
		source: NonNullable<typeof client>;
		key: string;
		stretch: ModelUsageStretch | null;
	}>();
	const previousClient = useRef(client);
	const denied = hold.kind === "unavailable" || hold.kind === "failed";
	useEffect(() => {
		if (client) previousClient.current = client;
		if (key && denied && previousClient.current) {
			queries.forget(previousClient.current);
			previousClient.current = undefined;
		}
	}, [client, denied, key]);
	useEffect(() => {
		if (!key || !provider || !model || !client || revision === undefined) return;
		const request = queries.read(
			client,
			JSON.stringify([key, revision]),
			(signal) => client.stretch({ provider, model }, withAbortSignal(signal, BACKGROUND_CONTEXT)),
			{ expiresAt: (now, result) => (result ? now + 30_000 : now) },
		);
		if (request.cached) {
			setValue({ source: client, key, stretch: request.cached.value });
			return request.release;
		}
		let active = true;
		void request.promise.then(
			(stretch) => {
				if (active) setValue({ source: client, key, stretch });
			},
			() => {
				if (active) setValue({ source: client, key, stretch: null });
			},
		);
		return () => {
			active = false;
			request.release();
		};
	}, [client, key, model, provider, revision]);
	if (!model) return undefined;
	if (hold.kind === "unavailable" || hold.kind === "failed") return { kind: "unavailable", model };
	if (!client || !value || value.key !== key || value.source !== client) return { kind: "loading", model };
	return value.stretch ? { kind: "ready", model, stretch: value.stretch } : { kind: "unavailable", model };
}

function timeFormatter({ start, end }: ModelUsageHistogram): Intl.DateTimeFormat {
	if (new Date(start).toDateString() !== new Date(end).toDateString()) return dateTime;
	return end - start < 120_000 ? timeWithSeconds : time;
}

export function TokenBars({ histogram, miniature = false }: { histogram: ModelUsageHistogram; miniature?: boolean }) {
	const { t } = useMessages(messages);
	const width = miniature ? 22 : 120;
	const height = miniature ? 13 : 34;
	const { bars, start, end } = histogram;
	const scale = (height - 1) / Math.max(...bars.map(({ total }) => total), 1);
	const step = width / bars.length;
	const bar = Math.min(step * 0.8, miniature ? 10 : 24);
	const fmt = timeFormatter(histogram);
	const binMs = (end - start) / bars.length;
	return (
		<svg
			aria-hidden={miniature || undefined}
			aria-label={miniature ? undefined : t("modelUsageBars")}
			role={miniature ? undefined : "img"}
			className="subscriptions-token-bars"
			viewBox={`0 0 ${width} ${height}`}
			preserveAspectRatio="none"
			focusable="false"
		>
			{miniature ? null : <path className="subscriptions-token-baseline" d={`M0 ${height - 0.5} H${width}`} />}
			{bars.map(({ total, cacheRead }, index) => {
				if (total === 0) return null;
				const x = step * index + (step - bar) / 2;
				const cached = cacheRead * scale;
				const other = (total - cacheRead) * scale;
				const from = fmt.format(start + index * binMs);
				const until = fmt.format(start + (index + 1) * binMs);
				return (
					<g key={x} data-token-bin="">
						{miniature ? null : (
							<title>
								{t(
									"modelUsageBarValue",
									numbers.format(total),
									numbers.format(cacheRead),
									numbers.format(total - cacheRead),
									from === until ? from : `${from}–${until}`,
								)}
							</title>
						)}
						{cached > 0 ? (
							<rect data-part="cached" x={x} y={height - 1 - cached} width={bar} height={cached} />
						) : null}
						{other > 0 ? (
							<rect data-part="other" x={x} y={height - 1 - cached - other} width={bar} height={other} />
						) : null}
					</g>
				);
			})}
		</svg>
	);
}

export function useModelUsageLabel(usage: ModelUsage | undefined): string | undefined {
	const { t } = useMessages(messages);
	if (!usage) return undefined;
	if (usage.kind === "loading") return t("modelUsageLoading");
	if (usage.kind === "unavailable") return t("modelUsageUnavailable");
	if (usage.kind === "ready") {
		const histogram = usage.stretch.histogram;
		return histogram ? t("modelUsageTotal", numbers.format(histogram.total), usage.model) : t("modelUsageEmpty");
	}
	return undefined;
}

export function ModelUsageChart({ usage }: { usage: ModelUsage }) {
	const { t } = useMessages(messages);
	const label = useModelUsageLabel(usage);
	const histogram = usage.kind === "ready" ? usage.stretch.histogram : null;
	const fmt = histogram ? timeFormatter(histogram) : time;

	return (
		<figure className="subscriptions-model-usage" data-subscriptions-model-usage={usage.kind}>
			<figcaption>
				<b>{t("modelUsageTitle")}</b>
				<span title={usage.model}>{usage.model}</span>
			</figcaption>
			{usage.kind === "ready" && histogram ? (
				<>
					<TokenBars histogram={histogram} />
					<div className="subscriptions-model-times">
						<time dateTime={new Date(histogram.start).toISOString()}>{fmt.format(histogram.start)}</time>
						{fmt.format(histogram.end) !== fmt.format(histogram.start) ? (
							<time dateTime={new Date(histogram.end).toISOString()}>{fmt.format(histogram.end)}</time>
						) : null}
					</div>
					<small className="subscriptions-model-total">
						{t("modelUsageRecorded", numbers.format(histogram.total))}
						{usage.stretch.partial ? ` · ${t("modelUsagePartial")}` : ""}
					</small>
					<div aria-hidden="true" className="subscriptions-model-legend">
						<span data-part="cached">{t("modelUsageCacheReads")}</span>
						<span data-part="other">{t("modelUsageOtherTokens")}</span>
					</div>
				</>
			) : usage.kind === "loading" ? (
				<LoadingStatus label={label} />
			) : (
				<small>
					{label}
					{usage.kind === "ready" && usage.stretch.partial ? ` · ${t("modelUsagePartial")}` : ""}
				</small>
			)}
		</figure>
	);
}
