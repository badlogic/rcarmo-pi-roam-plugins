// Inbox forms. A pending-offer reminder reviews the live request with the pane's own editor
// and marks itself handled once saved. Dismissing a reminder changes nothing in Syncthing.

import { Button, Stack } from "@earendil-works/elanor-react";
import type { FacetSelf, Static } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type RequestFormProps,
	RowNote,
	requestForm,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { AccessReview, ChangeReview, DaemonAlert, OfferNotice } from "./agents-contract.ts";
import { type Change, type Snapshot, SyncService } from "./contract.ts";
import { type Edit, Editor } from "./forms.tsx";
import { SyncthingIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { DaemonControls, WithOwner } from "./owner-controls.tsx";
import styles from "./pane.module.css";
import { newFolder } from "./pane.tsx";

type OfferInput = Static<typeof OfferNotice.input>;
type Handled = Static<typeof OfferNotice.answer>;
const READ = [] as const;

function Answers({ props, done }: { props: RequestFormProps<unknown, Handled>; done: boolean }) {
	const { t } = useMessages(messages);
	const busy = !props.canAnswer || props.pending;
	return (
		<div className={styles.bar}>
			{done && (
				<Button disabled={busy} onClick={() => void props.answer({ handled: true })}>
					{t("markHandled")}
				</Button>
			)}
			<Button hierarchy="tertiary" disabled={busy} onClick={() => void props.decline()}>
				{t("dismissReminder")}
			</Button>
		</div>
	);
}

export function OfferReview(props: RequestFormProps<OfferInput, Handled>) {
	const { t } = useMessages(messages);
	const hold = useHeld(SyncService, {}, READ);
	const [snapshot, set] = useState<Snapshot>();
	const [edit, start] = useState<Edit>();
	const read = useAction();
	const write = useAction();
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const refresh = useCallback(async () => {
		if (!client) return;
		const result = await read.overlap((ctx) => client.status({}, ctx));
		if (result.kind === "done") set(result.value);
	}, [client, read.overlap]);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const { input } = props;
	if (props.compact)
		return (
			<Button disabled={!props.canAnswer} onClick={props.openSheet}>
				{t("reviewRequest")}
			</Button>
		);
	if (props.status !== "open") return <RowNote>{t("reminderClosed")}</RowNote>;
	if (hold.kind === "unavailable") return <RowNote>{t("owner")}</RowNote>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (!client || !snapshot)
		return read.error ? (
			<Stack gap="small">
				<ErrorLine text={read.error} />
				<Answers props={props} done={false} />
			</Stack>
		) : (
			<LoadingStatus label={t("loading")} />
		);
	const offer =
		input.kind === "folder"
			? snapshot.offers.find((o) => o.id === input.folder && o.device === input.device)
			: undefined;
	const pending =
		input.kind === "device" ? snapshot.pending.find((d) => d.id === input.device) : offer && !offer.encrypted;
	if (!pending)
		return (
			<Stack gap="small">
				<RowNote>{t(offer?.encrypted ? "encrypted" : "noLongerPending")}</RowNote>
				<Answers props={props} done />
			</Stack>
		);
	const initial: Edit =
		input.kind === "device"
			? { kind: "peer", source: "pending", peer: { id: input.device, name: input.name } }
			: newFolder(snapshot, offer);
	if (edit)
		return (
			<Editor
				client={client}
				initial={edit}
				snapshot={snapshot}
				busy={write.pending}
				failure={write.error}
				unavailable={false}
				stale={false}
				cancel={() => start(undefined)}
				save={async (change: Change) => {
					const result = await write.run((ctx) => client.apply({ revision: snapshot.revision, change }, ctx));
					if (result.kind !== "done") {
						await refresh();
						return false;
					}
					await props.answer({ handled: true });
					return true;
				}}
			/>
		);
	return (
		<Stack gap="small">
			{input.kind === "device" ? (
				<>
					<RowNote>{t("verify")}</RowNote>
					<code dir="ltr" data-selectable="" className={styles.code}>
						{input.device}
					</code>
				</>
			) : (
				<RowNote>{t("offerReview", input.label || input.folder || "")}</RowNote>
			)}
			<div className={styles.bar}>
				<Button disabled={!props.canAnswer} onClick={() => start(initial)}>
					{t(input.kind === "device" ? "reviewDevice" : "reviewFolder")}
				</Button>
			</div>
			<Answers props={props} done={false} />
		</Stack>
	);
}

export function OutageForm(props: RequestFormProps<Static<typeof DaemonAlert.input>, Handled>) {
	const { t } = useMessages(messages);
	if (props.compact)
		return (
			<Button disabled={!props.canAnswer} onClick={props.openSheet}>
				{t("reviewRequest")}
			</Button>
		);
	if (props.status !== "open") return <RowNote>{t("reminderClosed")}</RowNote>;
	return (
		<Stack gap="small">
			<RowNote>{t("outageNote", new Date(props.input.since).toLocaleString())}</RowNote>
			<WithOwner>{(owner) => <DaemonControls owner={owner} />}</WithOwner>
			<Answers props={props} done />
		</Stack>
	);
}

export function registerInboxForms(self: FacetSelf) {
	// Agent reviews use the native Allow and Decline form.
	requestForm(self, AccessReview, undefined, { icon: SyncthingIcon });
	requestForm(self, ChangeReview, undefined, { icon: SyncthingIcon });
	requestForm(self, OfferNotice, OfferReview, { icon: SyncthingIcon });
	requestForm(self, DaemonAlert, OutageForm, { icon: SyncthingIcon });
}
