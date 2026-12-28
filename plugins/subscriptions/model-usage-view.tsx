import { BACKGROUND_CONTEXT, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { PaneReadCache } from "../../shared/pane-read-cache/cache.ts";
import { sparklinePath } from "../../shared/sparkline/path.ts";
import { Sparkline } from "../../shared/sparkline/sparkline.tsx";
import { messages } from "./messages.ts";
import { type ModelUsageStretch, SubscriptionsModelUsage } from "./model-usage.ts";

export type ActiveModel = { session: SessionId; conversation: ConversationKey; choice: ModelChoice };
const READ = ["revision"] as const;
const queries = new PaneReadCache<ModelUsageStretch | null>(8);
const numbers = new Intl.NumberFormat();
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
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

export function TokenSparkline({ stretch, miniature = false }: { stretch: ModelUsageStretch; miniature?: boolean }) {
	const width = miniature ? 22 : 120;
	const height = miniature ? 13 : 26;
	const { points } = stretch;
	return (
		<Sparkline
			width={width}
			height={height}
			tone="neutral"
			strokePath={sparklinePath(
				points.map((p) => p.tokens),
				width,
				height,
				{
					min: 0,
					...(points.length > 1 ? { times: points.map((p) => p.at) } : {}),
				},
			)}
		/>
	);
}

export function useModelUsageLabel(usage: ModelUsage | undefined): string | undefined {
	const { t } = useMessages(messages);
	if (!usage) return undefined;
	if (usage.kind === "loading") return t("modelUsageLoading");
	if (usage.kind === "unavailable") return t("modelUsageUnavailable");
	if (usage.kind === "ready") {
		const last = usage.stretch.points.at(-1);
		return last ? t("modelUsageTotal", numbers.format(last.tokens), usage.model) : t("modelUsageEmpty");
	}
	return undefined;
}

export function ModelUsageChart({ usage }: { usage: ModelUsage }) {
	const { t } = useMessages(messages);
	const label = useModelUsageLabel(usage);
	const points = usage.kind === "ready" ? usage.stretch.points : [];
	const first = points[0];
	const last = points.at(-1);
	const fmt =
		first && last && new Date(first.at).toDateString() === new Date(last.at).toDateString() ? time : dateTime;
	return (
		<figure className="subscriptions-model-usage" data-subscriptions-model-usage={usage.kind}>
			<figcaption>
				<b>{t("modelUsageTitle")}</b>
				<span title={usage.model}>{usage.model}</span>
			</figcaption>
			{usage.kind === "ready" && first && last ? (
				<>
					<TokenSparkline stretch={usage.stretch} />
					<div className="subscriptions-model-times">
						<time dateTime={new Date(first.at).toISOString()}>{fmt.format(first.at)}</time>
						{last.at !== first.at ? (
							<time dateTime={new Date(last.at).toISOString()}>{fmt.format(last.at)}</time>
						) : null}
					</div>
					<small>
						{t("modelUsageRecorded", numbers.format(last.tokens))}
						{usage.stretch.partial ? ` · ${t("modelUsagePartial")}` : ""}
					</small>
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
