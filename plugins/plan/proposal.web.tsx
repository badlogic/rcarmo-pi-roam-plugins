import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { PageConnection, useHeld, useMe, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { SessionParts, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { SessionPlan, type StructuredSessionPlan } from "./contract.ts";
import { PlanPane } from "./contract.web.ts";
import { proposedOrder } from "./markdown.ts";
import { messages } from "./messages.ts";
import styles from "./plan.module.css";
import { type Proposal, proposalBasis } from "./result-subject.ts";

export type Offer = {
	readonly proposal: Proposal;
	readonly plan: StructuredSessionPlan;
	readonly person: string;
};
type Target = { session: string; conversation: ConversationKey; blocked: boolean };

// A card and the single Plan tab share the host's area ref. No URL, session broadcast or cross-window state.
// Only the mounted, admitted card owns an offer. The pane owns all edits and answers.
function createSlot() {
	let snapshot: { target?: Target; offer?: Offer } = {};
	const listeners = new Set<() => void>();
	function publish(next: typeof snapshot) {
		snapshot = next;
		for (const listener of listeners) listener();
	}
	return {
		get: () => snapshot,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		register(target: Target) {
			publish({ ...snapshot, target });
			return () => {
				if (snapshot.target === target) publish(snapshot.offer ? { offer: snapshot.offer } : {});
			};
		},
		open(offer: Offer, target: Target | undefined) {
			if (snapshot.offer || snapshot.target !== target || target?.blocked) return false;
			publish({ ...snapshot, offer });
			return true;
		},
		close(offer: Offer) {
			if (snapshot.offer === offer) publish(snapshot.target ? { target: snapshot.target } : {});
		},
	};
}

const slots = new WeakMap<object, ReturnType<typeof createSlot>>();
function useSlot() {
	const area = useSessionTabs()?.area;
	const slot = useMemo(() => {
		if (!area) return createSlot();
		let entry = slots.get(area);
		if (!entry) {
			entry = createSlot();
			slots.set(area, entry);
		}
		return entry;
	}, [area]);
	return { area, slot, ...useSyncExternalStore(slot.subscribe, slot.get) };
}

function usePerson() {
	const me = useMe();
	const connection = useRegistry(PageConnection);
	return me?.kind === "person" && (connection === undefined || connection === "connected") ? me.person : undefined;
}

export function usePlanOffer(plan: StructuredSessionPlan, conversation: ConversationKey, blocked: boolean) {
	const { slot, area, offer } = useSlot();
	const person = usePerson();
	const { session } = plan;
	useLayoutEffect(() => {
		if (area) return slot.register({ session, conversation, blocked });
	}, [slot, area, session, conversation, blocked]);
	const current =
		offer &&
		person === offer.person &&
		offer.proposal.conversation === conversation &&
		plan.adopted &&
		offer.plan.session === session &&
		offer.plan.revision === plan.revision &&
		offer.plan.markdown === plan.markdown;
	useLayoutEffect(() => {
		if (offer && !current) slot.close(offer);
	}, [slot, offer, current]);
	useLayoutEffect(
		() => () => {
			const pending = slot.get().offer;
			if (pending) slot.close(pending);
		},
		[slot],
	);
	return { offer: current ? offer : undefined, slot };
}

export function ProposalCard({ proposal: subject, session }: { proposal: Proposal; session: SessionId }) {
	// Transcript refreshes can reconstruct a settled call. Keep the checked operation independent of its object identity.
	const { basis, conversation, revision } = subject;
	const indices = subject.order.join(",");
	const proposal = useMemo(
		() => ({
			basis,
			conversation,
			revision,
			order: indices.split(",").map(Number),
		}),
		[basis, conversation, revision, indices],
	);
	const { t } = useMessages(messages);
	const { area, slot, target, offer } = useSlot();
	const person = usePerson();
	const side = useSessionSide();
	const tabs = useSessionTabs();
	const parts = useRegistry(SessionParts);
	const enabled = parts?.some((part) => part.slot === "side" && part.part === PlanPane.part && part.opens === "menu");
	const hold = useHeld(SessionPlan, { session }, ["plan"] as const);
	const origin = useHeld(AgentConversation, { session, conversation: proposal.conversation }, []);
	const live = hold.kind === "ready" && hold.held.can.read && hold.held.can.send ? hold.held.data.plan : undefined;
	const plan =
		enabled &&
		person &&
		side &&
		area &&
		origin.kind === "ready" &&
		origin.held.can.read &&
		live?.adopted &&
		live.session === session &&
		live.revision === proposal.revision
			? live
			: undefined;
	const [verified, setVerified] = useState<Offer>();
	// A failed or interrupted open must not arm a future unrelated tab.
	useLayoutEffect(() => {
		if (!offer || offer !== verified || target) return;
		const timeout = window.setTimeout(() => slot.close(offer), 5000);
		return () => window.clearTimeout(timeout);
	}, [slot, target, offer, verified]);
	// Never rely on the revision alone: replacements, stale cards and copied subjects must not retarget a move.
	useLayoutEffect(() => {
		if (!plan || !person || !crypto.subtle || !proposedOrder(plan.markdown, proposal.order)) return;
		let disposed = false;
		const candidate = { proposal, plan, person };
		void proposalBasis(plan, conversation, proposal.order).then(
			(actual) => {
				if (!disposed && actual === basis) setVerified(candidate);
			},
			() => {},
		);
		return () => {
			disposed = true;
			slot.close(candidate);
			setVerified(undefined);
		};
	}, [plan, person, proposal, basis, conversation, slot]);

	if (!verified || verified.plan !== plan || verified.person !== person || verified.proposal !== proposal || !side)
		return null;
	const paneId = `side:${PlanPane.part}`;
	const existing = tabs?.views.some(({ pane }) => pane === paneId || pane.startsWith(`${paneId}/`));
	const blocked =
		!!offer ||
		(target ? target.blocked || target.session !== session || target.conversation !== conversation : existing);
	return (
		<div className={styles.proposal} data-plan-proposal="">
			<Button
				density="compact"
				hierarchy="secondary"
				disabled={blocked}
				onClick={() => {
					if (blocked || !slot.open(verified, target)) return;
					// Never pass a new route to an existing tab, even for an apparently clean editor.
					side.open(PlanPane, target ? undefined : conversation);
				}}
			>
				{t("reviewInPlan")}
			</Button>
			<span>
				{blocked && !offer
					? t("reviewUnavailable")
					: t("proposalSummary", proposal.revision, proposal.order.join(" → "))}
			</span>
		</div>
	);
}
