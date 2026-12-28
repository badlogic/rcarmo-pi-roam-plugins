// Replacement for `pi.transcript`'s `ComposerFooterView` token (`replaces: true`): when
// `RemoteLocationPreference` is on and the session works on a machine other than This device,
// the built-in location icon gets a visible remote badge naming that machine, so a remote
// context is obvious below the compose box. The host's location element itself is rendered
// untouched inside the wrapper, preserving its press-to-move behaviour, tooltip, read-only
// form and accessibility label. Off, local, or still loading: the built-in footer as-is.
//
// `ComposerFooterView` props carry no session id, so the wrapper reads the enclosing
// `[data-coding-session]` frame (the same marker the title follower uses) once mounted, then
// a probe resolves that session's conversation location against This device.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { SettingsEthernetIcon, useHeld, useMessages, useThings } from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { RemoteLocationPreference } from "./contract.ts";
import { messages } from "./messages.ts";
import { remoteLocationOf } from "./remote-location.ts";

const CURRENT = ["current"] as const;

export function PowertoysComposerFooter(props: ComposerFooterViewProps) {
	const prefHold = useHeld(MyPreferences, { key: RemoteLocationPreference.name }, CURRENT);
	const enabled =
		prefHold.kind === "ready"
			? readPreferenceValue(RemoteLocationPreference, prefHold.held.data.current)
			: RemoteLocationPreference.default;
	const { BuiltIn, location } = props;
	if (!enabled || location === null || location === undefined) return <BuiltIn {...props} />;
	return <BuiltIn {...props} location={<RemoteLocationWrap>{location}</RemoteLocationWrap>} />;
}

function RemoteLocationWrap({ children }: { readonly children: ReactNode }) {
	const ref = useRef<HTMLSpanElement>(null);
	const [session, setSession] = useState<SessionId | undefined>(undefined);
	useLayoutEffect(() => {
		const id = ref.current?.closest<HTMLElement>("[data-coding-session]")?.dataset.codingSession?.trim();
		setSession(id ? (id as SessionId) : undefined);
	}, []);
	return (
		<span className="powertoys-remote-location" ref={ref}>
			{children}
			{session === undefined ? null : <RemoteBadge session={session} />}
		</span>
	);
}

function RemoteBadge({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const where = useConversationLocation(session, undefined);
	const devices = useThings(session, { kind: ThisDevice });
	const machines = useMachines(session);
	const chosen = where.kind === "ready" ? where.chosen?.machine : undefined;
	const thisDevice = devices.kind === "ready" ? (devices.rows[0]?.thing as string | undefined) : undefined;
	const rows = machines.kind === "ready" ? machines.rows : undefined;
	const remote = remoteLocationOf(chosen, thisDevice, rows);
	if (remote.kind !== "remote") return null;
	const label = remote.name === undefined ? t("remoteLocationBadge") : t("remoteLocationNamed", remote.name);
	return (
		<span className="powertoys-remote-badge" data-powertoys-remote-location={remote.machine}>
			<SettingsEthernetIcon aria-hidden="true" />
			<span>{label}</span>
		</span>
	);
}
