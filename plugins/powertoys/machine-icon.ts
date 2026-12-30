import type { SessionId } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	CloudIcon,
	ComputerIcon,
	DescriptionIcon,
	TerminalIcon,
	useKindIcon,
	useLocate,
} from "@earendil-works/pi-roam/v1/web";

/** Resolve only a readable machine, at the session where the person sees it. */
export function useMachineIcon(session: SessionId, machine: MachineId | undefined) {
	const located = useLocate(machine ? { kind: "thing", workspace: session, thing: machine } : undefined);
	const iconOf = useKindIcon();
	const kind =
		located.kind === "ready" &&
		"thing" in located.row &&
		located.row.letIn &&
		!located.row.hidden &&
		located.row.thing === machine
			? located.row.kind
			: undefined;
	const registered = kind && kind !== ThisDevice.name ? iconOf(kind) : undefined;
	// Pi 1.12 registers Computer for SSH and Radius, and returns Description for an unknown kind.
	// Prefer a distinctive registered icon, otherwise use the same cues in the composer and sidebar.
	const Icon =
		registered && registered !== DescriptionIcon && registered !== ComputerIcon
			? registered
			: kind === "pi.ssh.host"
				? TerminalIcon
				: kind === "pi.radius.machine"
					? CloudIcon
					: ComputerIcon;
	return { kind, Icon };
}
