// Inbox reminders for the owner (#400): a new pairing request or folder offer, and a daemon
// that stays unavailable. A stable key per request makes repeated checks, more panes and
// restarts answer the same Inbox item instead of raising another.

import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type PluginName, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { raiseAsServer, type ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { DaemonAlert, OfferNotice } from "./agents-contract.ts";
import type { Daemon } from "./daemon.ts";
import type { Manager, PendingItem } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";

export const CHECK_MS = 30_000;
export const OUTAGE_MS = 5 * 60_000;
const REMEMBERED = 1000;

export function offerKey(item: PendingItem): string {
	const subject = item.kind === "device" ? ["device", item.device] : ["folder", item.device, item.folder];
	return createHash("sha256")
		.update(JSON.stringify([...subject, item.time]))
		.digest("hex")
		.slice(0, 40);
}

export type Raise = (
	type: typeof OfferNotice | typeof DaemonAlert,
	input: Record<string, unknown>,
	why: string,
	key: string,
) => Promise<void>;

/** Raise as the plugin, at Pi's root, to the owner only. */
export function raiser(runtime: () => ServerRuntime, signal: AbortSignal): Raise {
	return (type, input, why, key) =>
		runtime().host.root(
			async (ctx) => {
				const things = await ctx.get(Things, {});
				const [workspace, owner] = await Promise.all([things.pi({}, ctx), things.owner({}, ctx)]);
				await raiseAsServer(
					things,
					type as typeof OfferNotice,
					{
						workspace,
						input: input as never,
						why,
						by: { kind: "plugin", plugin: syncthingPlugin.name as PluginName },
						to: [owner],
						key,
					},
					ctx,
				);
			},
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		);
}

/** One check: remember what was raised, so a failed raise is retried and a raised one is not. */
export class Reminders {
	private readonly raised = new Set<string>();
	private alerted: number | undefined;
	private readonly raise: Raise;
	constructor(raise: Raise) {
		this.raise = raise;
	}
	async check(daemon: Daemon, manager: Manager, now = Date.now()): Promise<void> {
		const state = daemon.state();
		if (state.phase === "running") {
			this.alerted = undefined;
			for (const item of await manager.pendingItems()) {
				const key = `offer:${offerKey(item)}`;
				if (this.raised.has(key)) continue;
				await this.raise(
					OfferNotice,
					item.kind === "device"
						? { kind: "device", device: item.device, name: item.name, encrypted: false }
						: {
								kind: "folder",
								device: item.device,
								name: "",
								folder: item.folder,
								label: item.label,
								encrypted: item.encrypted,
							},
					item.kind === "device"
						? "Review this device in Syncthing before pairing. Pairing shares no folders."
						: "Review the destination before accepting. Nothing is shared until you accept.",
					key,
				);
				this.raised.add(key);
				if (this.raised.size > REMEMBERED) this.raised.delete(this.raised.values().next().value as string);
			}
			return;
		}
		// An explicit stop is not an outage. Alert once per continuous outage.
		if (state.phase === "unavailable" && now - state.since >= OUTAGE_MS && this.alerted !== state.since) {
			await this.raise(
				DaemonAlert,
				{ since: state.since },
				"Synchronisation stopped. Check the Syncthing binary, profile permissions and free space.",
				`outage:${state.since}`,
			);
			this.alerted = state.since;
		}
	}
}

export async function watch(
	daemon: Daemon,
	manager: () => Manager,
	reminders: Reminders,
	signal: AbortSignal,
	everyMs = CHECK_MS,
): Promise<void> {
	while (!signal.aborted) {
		try {
			await reminders.check(daemon, manager());
		} catch {
			/* Retry on the next check. A reminder never blocks synchronisation. */
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, everyMs);
			signal.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
		});
	}
}
