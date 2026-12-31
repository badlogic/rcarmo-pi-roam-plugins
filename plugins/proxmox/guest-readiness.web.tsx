import { Button, Stack } from "@earendil-works/elanor-react";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Access,
	ErrorLine,
	RowList,
	RowNote,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import { type ClusterKind, type GuestMachineSelection, type GuestReadiness, messages } from "./contract.ts";

export function GuestReadinessReview({
	access,
	busy,
	guest,
	sourceRevision,
}: {
	access: Access<typeof ClusterKind.contract, "edit">;
	busy: boolean;
	guest: GuestMachineSelection;
	sourceRevision: string | null;
}) {
	const { t } = useMessages(messages);
	const action = useAction(access);
	const [review, setReview] = useState<GuestReadiness>();
	const panel = useRef<AbortController | null>(null);
	const button = useRef<HTMLButtonElement>(null);
	const restoreFocus = useRef(false);
	useLayoutEffect(() => {
		const controller = new AbortController();
		panel.current = controller;
		return () => {
			controller.abort();
			panel.current = null;
		};
	}, []);
	useLayoutEffect(() => {
		if (action.pending || !restoreFocus.current) return;
		restoreFocus.current = false;
		if (document.activeElement === document.body) button.current?.focus();
	}, [action.pending]);

	return (
		<Stack gap="small" data-proxmox-guest-readiness="">
			<RowNote>{t("guestReadinessLead")}</RowNote>
			<RowNote>{t("guestReadinessRoute")}</RowNote>
			<div>
				<Button
					ref={button}
					density="compact"
					hierarchy="secondary"
					disabled={busy || action.pending}
					pending={action.pending}
					onClick={() => {
						const current = panel.current;
						if (!current || busy || action.pending) return;
						restoreFocus.current = document.activeElement === button.current;
						setReview(undefined);
						void action.run(async (ctx) => {
							const checked = await access.reviewGuestReadiness(
								{ guest, sourceRevision },
								withAbortSignal(current.signal, ctx),
							);
							if (!current.signal.aborted) setReview(checked);
						});
					}}
				>
					{t("guestReadinessReview")}
				</Button>
			</div>
			<ErrorLine text={action.error} />
			<RowNote>
				<output>{review && t("guestReadinessVerified")}</output>
			</RowNote>
			{review && (
				<RowList>
					<ValueRow label={t("guestReadinessCluster")} value={review.clusterName || review.cluster} />
					<ValueRow label={t("guestReadinessClusterThing")} value={review.cluster} />
					<ValueRow label={t("guestReadinessGuest")} value={review.guest.name} />
					<ValueRow
						label={t("guestReadinessType")}
						value={t(review.guest.type === "qemu" ? "guestReadinessQemu" : "guestReadinessLxc")}
					/>
					<ValueRow label={t("guestReadinessNode")} value={review.guest.node} />
					<ValueRow label={t("guestReadinessVmid")} value={String(review.guest.vmid)} />
					<ValueRow label={t("guestReadinessUid")} value={review.uid} />
					<ValueRow label={t("guestReadinessRegistration")} value={String(review.registration)} />
				</RowList>
			)}
		</Stack>
	);
}
