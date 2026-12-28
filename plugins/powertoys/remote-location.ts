// Pure decision for the remote-location badge: a session is "remote" when its chosen machine is
// known and is not This device. Unknown/loading states never badge, so the footer never claims
// remote while it is still finding out.

export type RemoteLocation =
	| { readonly kind: "local" }
	| { readonly kind: "remote"; readonly machine: string; readonly name: string | undefined }
	| { readonly kind: "unknown" };

/**
 * `chosenMachine`: the conversation's machine id (`undefined` while loading/nowhere).
 * `thisDevice`: This device's machine id (`undefined` while unknown).
 * `rows`: machine rows the person can see, for the display name.
 */
export function remoteLocationOf(
	chosenMachine: string | undefined,
	thisDevice: string | undefined,
	rows: readonly { readonly machine: string; readonly name: string }[] | undefined,
): RemoteLocation {
	if (chosenMachine === undefined || thisDevice === undefined) return { kind: "unknown" };
	if (chosenMachine === thisDevice) return { kind: "local" };
	return {
		kind: "remote",
		machine: chosenMachine,
		name: rows?.find((row) => row.machine === chosenMachine)?.name,
	};
}
