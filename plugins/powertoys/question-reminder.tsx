import type { EntryId } from "@earendil-works/pi-durable";
import {
	BACKGROUND_CONTEXT,
	Question,
	type RequestId,
	RequestInbox,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { PageConnection, useComponent, useHeld, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type ComposerButtonProps,
	type ComposerPart,
	TranscriptEntryLink,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { QuestionReminderPreference } from "./contract.ts";
import { messages } from "./messages.ts";
import {
	gatherQuestions,
	isCanonicalId,
	NO_REMINDERS,
	PAGE_LIMIT,
	type ReminderSnapshot,
	waitingIn,
} from "./question-reminder.ts";

/**
 * What the one page controller publishes to the composers of this page. One store per page facet: nothing is shared across
 * pages, and nothing outlives the controller.
 */
export function createReminderStore() {
	let snapshot: ReminderSnapshot = NO_REMINDERS;
	const listeners = new Set<() => void>();
	const set = (next: ReminderSnapshot) => {
		if (next === snapshot) return;
		snapshot = next;
		for (const listener of [...listeners]) listener();
	};
	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		get: () => snapshot,
		set,
		/** Fail closed: no hold, no connection, a new revision or a lost Read leaves nothing to show. */
		clear: () => set(NO_REMINDERS),
	};
}
export type ReminderStore = ReturnType<typeof createReminderStore>;

const REVISION = ["revision"] as const;

/** One per signed-in page, mounted only while the preference is on: it is the only Inbox read this feature makes. */
export function QuestionReminderController({ store }: { readonly store: ReminderStore }) {
	const [enabled] = usePreference(QuestionReminderPreference);
	return enabled ? <ReminderFeed store={store} /> : null;
}

function ReminderFeed({ store }: { readonly store: ReminderStore }) {
	const connection = useRegistry(PageConnection);
	const hold = useHeld(RequestInbox, {}, REVISION);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const revision = hold.kind === "ready" ? hold.held.data.revision : undefined;
	// Every change of the Inbox's revision (rows, types or access) reads again. There is no timer. A layout effect clears
	// before paint, so a lost admission, a disconnect or a new revision never leaves a stale link on screen, and the
	// in-flight read is aborted with the effect.
	useLayoutEffect(() => {
		// An absent connection state follows the hold: the Inbox itself is the signal that the page is admitted.
		if (client === undefined || revision === undefined || (connection !== undefined && connection !== "connected")) {
			store.clear();
			return;
		}
		const abort = new AbortController();
		const context = withAbortSignal(abort.signal, BACKGROUND_CONTEXT);
		store.clear();
		gatherQuestions<RequestId>(
			(after) => client.actionablePage({ ...(after === undefined ? {} : { after }), limit: PAGE_LIMIT }, context),
			Question.name,
			() => !abort.signal.aborted,
		).then(
			(snapshot) => {
				if (!abort.signal.aborted && snapshot !== undefined) store.set(snapshot);
			},
			() => {
				if (!abort.signal.aborted) store.clear();
			},
		);
		return () => {
			abort.abort();
			store.clear();
		};
	}, [client, revision, connection, store]);
	return null;
}

/** The composer's `below` part: a note and a link to the native card. It holds nothing and mounts no form. */
export function questionReminderPart(store: ReminderStore): ComposerPart {
	return {
		slot: "below",
		part: "powertoys-question-reminder",
		component: (props: ComposerButtonProps) => <QuestionReminder store={store} where={props.where} />,
	};
}

function QuestionReminder({
	store,
	where: { session, conversation },
}: {
	readonly store: ReminderStore;
	readonly where: ComposerButtonProps["where"];
}) {
	const { t } = useMessages(messages);
	const Link = useComponent(TranscriptEntryLink);
	const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
	if (session === undefined || conversation === undefined) return null;
	const { rows, count, exact } = waitingIn(snapshot, session, conversation);
	if (count === 0) return null;
	// Only a committed entry the reader can see, linked by the host's own provider; with none there is no link.
	const target = rows.find((row) => isCanonicalId(row.entry));
	const text = !exact
		? t("questionReminderAtLeast", count)
		: count === 1
			? t("questionReminderOne")
			: t("questionReminderCount", count);
	return (
		<section
			aria-label={t("questionReminderRegion")}
			data-powertoys-question-reminder=""
			data-complete={exact ? "" : undefined}
		>
			<output>{text}</output>
			{Link === undefined || target?.entry === undefined ? null : (
				<Link conversation={conversation} entry={Number(target.entry) as unknown as EntryId} session={session}>
					{(href) => (
						<a href={href}>{count === 1 ? t("questionReminderShow") : t("questionReminderShowNewest")}</a>
					)}
				</Link>
			)}
		</section>
	);
}
