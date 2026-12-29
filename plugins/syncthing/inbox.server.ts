// Inbox reminders for the owner (#400): a new pairing request or folder offer, and a daemon
// that stays unavailable. Syncthing refreshes a request's time whenever the other device
// reconnects, so a reminder is keyed by the request's subject and a generation that advances
// only after the request has gone away. Repeated checks, more panes and restarts reuse the
// same Inbox item.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type PluginName, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { raiseAsServer, type ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { DaemonAlert, OfferNotice } from "./agents-contract.ts";
import type { Daemon } from "./daemon.ts";
import type { Manager, PendingItem } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";

export const CHECK_MS = 30_000;
export const OUTAGE_MS = 5 * 60_000;
/** Successful checks a request must be missing from before a later one counts as new. */
export const GONE_AFTER = 2;

export function subjectOf(item: PendingItem): string {
	const subject = item.kind === "device" ? ["device", item.device] : ["folder", item.device, item.folder];
	return createHash("sha256").update(JSON.stringify(subject)).digest("hex").slice(0, 40);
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

/** A generation is a fresh id, so forgetting a subject can never reuse an Inbox key. */
type Subject = { generation: string; active: boolean; missed: number };
type Saved = { version: 2; subjects: Record<string, Subject> };

/** Generations per request subject, kept on disk so a restart reuses the same reminders. */
export class ReminderState {
	private readonly file: string | undefined;
	private data: Saved | undefined;
	constructor(dataDir?: string) {
		this.file = dataDir ? join(dataDir, "rcarmo.syncthing-reminders.json") : undefined;
	}
	async load(): Promise<Saved> {
		if (this.data) return this.data;
		this.data = { version: 2, subjects: {} };
		if (!this.file) return this.data;
		try {
			const parsed = JSON.parse(await readFile(this.file, "utf8")) as Saved;
			if (parsed?.version === 2 && parsed.subjects && typeof parsed.subjects === "object") this.data = parsed;
		} catch {
			// Missing or unreadable: start over. The Inbox key still deduplicates open reminders.
		}
		return this.data;
	}
	async save(): Promise<void> {
		if (!this.file || !this.data) return;
		await mkdir(dirname(this.file), { recursive: true });
		const temp = `${this.file}.tmp`;
		try {
			await writeFile(temp, JSON.stringify(this.data), { mode: 0o600 });
			await rename(temp, this.file);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			throw error;
		}
	}
}

export class Reminders {
	/** The key raised for each active subject in this process; dropped when the subject goes away. */
	private readonly raised = new Map<string, string>();
	private alerted: number | undefined;
	private failing: number | undefined;
	private readonly raise: Raise;
	private readonly state: ReminderState;
	constructor(raise: Raise, state = new ReminderState()) {
		this.raise = raise;
		this.state = state;
	}
	async check(daemon: Daemon, manager: Manager, now = Date.now()): Promise<void> {
		const daemonState = daemon.state();
		if (daemonState.phase === "stopped") {
			// An explicit stop is not an outage.
			this.failing = undefined;
			return;
		}
		if (daemonState.phase === "running") {
			let items: PendingItem[];
			try {
				items = await manager.pendingItems();
			} catch (error) {
				// The process is up but its API keeps failing: that is an outage too.
				this.failing ??= now;
				await this.alert(this.failing, now);
				throw error;
			}
			this.failing = undefined;
			this.alerted = undefined;
			await this.remind(items);
			return;
		}
		const since = daemonState.outage;
		if (since !== undefined) await this.alert(since, now);
	}
	private async alert(since: number, now: number) {
		if (now - since < OUTAGE_MS || this.alerted === since) return;
		await this.raise(
			DaemonAlert,
			{ since },
			"Synchronisation stopped. Check the Syncthing binary, profile permissions and free space.",
			`outage:${since}`,
		);
		this.alerted = since;
	}
	private async remind(items: PendingItem[]) {
		const saved = await this.state.load();
		let changed = false;
		const seen = new Set<string>();
		for (const item of items) {
			const subject = subjectOf(item);
			seen.add(subject);
			const entry = saved.subjects[subject] ?? { generation: "", active: false, missed: 0 };
			if (!entry.active) {
				entry.generation = randomUUID();
				entry.active = true;
				changed = true;
			}
			if (entry.missed) {
				entry.missed = 0;
				changed = true;
			}
			saved.subjects[subject] = entry;
			const key = `offer:${subject}:${entry.generation}`;
			if (this.raised.get(subject) === key) continue;
			if (changed) {
				// Record the generation before raising, so a crash cannot raise it twice under different keys.
				await this.state.save();
				changed = false;
			}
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
			this.raised.set(subject, key);
		}
		for (const [subject, entry] of Object.entries(saved.subjects)) {
			if (seen.has(subject) || !entry.active) continue;
			entry.missed += 1;
			if (entry.missed >= GONE_AFTER) {
				entry.active = false;
				this.raised.delete(subject);
			}
			changed = true;
		}
		// Forget subjects long gone, keeping the file small.
		const inactive = Object.entries(saved.subjects).filter(([, entry]) => !entry.active);
		if (inactive.length > 1000) {
			for (const [subject] of inactive.slice(0, inactive.length - 1000)) delete saved.subjects[subject];
			changed = true;
		}
		if (changed) await this.state.save();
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
		await sleep(everyMs, undefined, { signal }).catch(() => undefined);
	}
}
