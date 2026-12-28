import { Meter } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import type { MachineRow } from "@earendil-works/pi-roam/v1/environments";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { ActiveAgentContext, matchingContext } from "./active-agent-context.ts";
import styles from "./active-agents.module.css";
import type { ActiveAgent } from "./active-agents.ts";
import { messages } from "./messages.ts";

const SAMPLE = ["sample"] as const;

/** Mounted only inside an open Popover. The page's held store shares matching samples across readers. */
export function ActiveAgentDetails({
	row,
	machines,
}: {
	readonly row: ActiveAgent & { readonly contextAfter: number };
	readonly machines: readonly Static<typeof MachineRow>[];
}) {
	const { t } = useMessages(messages);
	const location = row.location;
	const machine = machines.find((entry) => entry.machine === location?.machine && entry.access !== "none");
	const hold = useHeld(
		ActiveAgentContext,
		row.model === null ? undefined : { session: row.session, conversation: row.conversation },
		SAMPLE,
	);
	const sample = matchingContext(
		hold.kind === "ready" ? hold.held.data.sample : undefined,
		row.model,
		row.lastActivityAt,
		row.contextAfter,
	);
	const tokenText = sample
		? t("activeAgentTokens", sample.tokens.toLocaleString(), sample.capacity.toLocaleString())
		: undefined;
	const share = sample ? sample.tokens / sample.capacity : 0;
	const semantic = share < 0.8 ? "neutral" : share < 0.95 ? "warning" : "negative";
	return (
		<div className={styles.details}>
			<div data-powertoys-agent-location="">
				{location && machine
					? t("activeAgentLocation", location.folder, machine.name)
					: t("activeAgentLocationUnavailable")}
			</div>
			{sample ? (
				<Meter.Root
					className={styles.context}
					semantic={semantic}
					min={0}
					max={sample.capacity}
					value={Math.min(sample.tokens, sample.capacity)}
					aria-valuetext={tokenText}
					title={tokenText}
				>
					<Meter.Label className={styles.contextLabel}>{t("activeAgentContext")}</Meter.Label>
					<Meter.Track className={styles.contextTrack} data-powertoys-context-track="">
						<Meter.Indicator className={semantic === "neutral" ? styles.contextNeutral : undefined} />
					</Meter.Track>
				</Meter.Root>
			) : (
				<div>{t("activeAgentContextUnavailable")}</div>
			)}
		</div>
	);
}
