import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { outboundLifetime } from "../../shared/outbound-http/lifetime.server.ts";
import type { qgaTransport } from "./qga-transport.server.ts";

type Transport = ReturnType<typeof qgaTransport>;
type Switcher = "sudo" | "runuser" | "su";
export type GuestAccountPin = {
	readonly account: string;
	readonly uid: number;
	readonly gid: number;
	readonly boot: string;
	readonly home: string;
	readonly switcher: Switcher;
};

const invalidAccount = () => new Error("The approved Linux guest account could not be verified.");
const accountName = /^[a-z_][a-z0-9_-]{0,30}$/;
const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Fixed argv only. A guest command or pathname never enters the privileged command line. Select
// one installed switcher before starting and never fall back after any invocation has begun.
const SWITCH_ACCOUNT = `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
account=$1
method=$2
program=$3
shift 3
switch_account() {
  candidate=$1
  shift
  case "$candidate" in
    sudo) exec /usr/bin/sudo -n -H -u "$account" -- /bin/sh -c "$program" pi-proxmox "$candidate" "$account" "$@" ;;
    runuser) exec /usr/sbin/runuser -u "$account" -- /bin/sh -c "$program" pi-proxmox "$candidate" "$account" "$@" ;;
    su) exec /bin/su -s /bin/sh -c 'exec "$@"' -- "$account" pi-proxmox /bin/sh -c "$program" pi-proxmox "$candidate" "$account" "$@" ;;
    *) exit 126 ;;
  esac
}
if [ "$method" = probe ]; then
  # Only this fixed, side-effect-free identity probe tries another switcher when one refuses.
  for candidate in sudo runuser su; do
    if proof=$(switch_account "$candidate" "$@" 2>/dev/null); then
      printf '%s\\n' "$proof"
      exit 0
    fi
  done
  exit 126
fi
switch_account "$method" "$@"`;

// Check the actual execution identity after switching, including real IDs and effective IDs.
// A second method is never invoked after an uncertain QGA reply.
const READ_IDENTITY = `set -eu
export PATH=/usr/bin:/bin
umask 077
method=$1
account=$2
shift 2
uid=$(id -u)
gid=$(id -g)
[ "$uid" != 0 ] && [ "$gid" != 0 ]
[ "$(id -ru)" = "$uid" ] && [ "$(id -rg)" = "$gid" ] && [ "$(id -un)" = "$account" ]
case " $(id -G) " in *' 0 '*) exit 126;; esac
passwd=$(getent passwd "$account")
old=$IFS
IFS=:
set -f
read_home() { [ "$#" = 7 ] && [ "$1" = "$account" ] && [ "$3" = "$uid" ] && [ "$4" = "$gid" ] && printf '%s' "$6"; }
home=$(read_home $passwd)
IFS=$old
boot=$(cat /proc/sys/kernel/random/boot_id)
case "$home" in /*) [ -d "$home" ] && [ -w "$home" ];; *) exit 126;; esac
`;

const PROBE = `${READ_IDENTITY}
printf '%s\\n' "$1" "$method" "$account" "$uid" "$gid" "$boot" "$home"`;

const RUN_AS_PINNED = `${READ_IDENTITY}
[ "$uid" = "$1" ] && [ "$gid" = "$2" ] && [ "$boot" = "$3" ] && [ "$home" = "$4" ]
shift 4
cd -- "$home"
export HOME="$home" USER="$account" LOGNAME="$account"
program=$1
shift
exec /bin/sh -c "$program" pi-proxmox "$@"`;

function positiveId(value: string) {
	if (!/^[1-9][0-9]{0,9}$/.test(value)) throw invalidAccount();
	const id = Number(value);
	if (id > 2_147_483_647) throw invalidAccount();
	return id;
}

export function parseGuestAccount(proof: string, nonce: string, account: string): GuestAccountPin {
	const lines = proof.split("\n");
	const [echo, method, proved, realUid, realGid, boot, home] = lines;
	if (
		lines.length !== 8 ||
		lines[7] !== "" ||
		echo !== nonce ||
		proved !== account ||
		!accountName.test(account) ||
		(method !== "sudo" && method !== "runuser" && method !== "su") ||
		!boot ||
		!bootId.test(boot) ||
		!home ||
		home.length > 1024 ||
		home === "/" ||
		!home.startsWith("/") ||
		/[\p{Cc}]/u.test(home) ||
		!realUid ||
		!realGid
	)
		throw invalidAccount();
	return { account, uid: positiveId(realUid), gid: positiveId(realGid), boot, home, switcher: method };
}

export async function inspectGuestAccount(transport: Transport, account: string, signal: AbortSignal) {
	if (!accountName.test(account) || account === "root") throw invalidAccount();
	const request = outboundLifetime(signal, { ms: 12_000, message: "Guest account verification took too long." });
	const nonce = randomUUID();
	try {
		const pid = await transport.start(
			["/bin/sh", "-c", SWITCH_ACCOUNT, "pi-proxmox", account, "probe", PROBE, nonce],
			"",
			request.signal,
			() => {},
		);
		while (true) {
			request.check();
			const checked = await transport.status(pid, request.signal);
			if (checked.exited) {
				if (checked.exitCode !== 0) throw invalidAccount();
				return parseGuestAccount(checked.stdout, nonce, account);
			}
			await delay(200, undefined, { signal: request.signal });
		}
	} finally {
		request.close();
	}
}

/** Fixed guest-side program with validated identity; caller payload is always passed on stdin separately. */
export function pinnedGuestCommand(pin: GuestAccountPin, program: string, fixedArguments: readonly string[]) {
	return [
		"/bin/sh",
		"-c",
		SWITCH_ACCOUNT,
		"pi-proxmox",
		pin.account,
		pin.switcher,
		RUN_AS_PINNED,
		String(pin.uid),
		String(pin.gid),
		pin.boot,
		pin.home,
		program,
		...fixedArguments,
	];
}
