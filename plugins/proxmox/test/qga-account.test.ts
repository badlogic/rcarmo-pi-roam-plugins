import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { inspectGuestAccount, parseGuestAccount, pinnedGuestCommand } from "../qga-account.server.ts";

const boot = "12345678-9abc-4def-8123-456789abcdef";
const prove = (
	nonce: string,
	method = "runuser",
	user = "fixture",
	uid = "1001",
	gid = "1002",
	home = "/home/fixture",
) => `${nonce}\n${method}\n${user}\n${uid}\n${gid}\n${boot}\n${home}\n`;

it("binds nonce, non-root Linux UID/GID, account, boot identity, home and switcher", () => {
	const proof = parseGuestAccount(prove("expected"), "expected", "fixture");
	assert.deepEqual(proof, {
		account: "fixture",
		uid: 1001,
		gid: 1002,
		boot,
		home: "/home/fixture",
		switcher: "runuser",
	});
	for (const unsafe of [
		prove("other"),
		prove("expected", "none"),
		prove("expected", "runuser", "other"),
		prove("expected", "runuser", "fixture", "0"),
		prove("expected", "runuser", "fixture", "1001", "0"),
		prove("expected", "runuser", "fixture", "1e4"),
		prove("expected", "runuser", "fixture", "1001", "1002", "/"),
		prove("expected").replace(boot, "unknown"),
		prove("expected").replace("/home/fixture", "/home/fi\x00xture"),
	])
		assert.throws(() => parseGuestAccount(unsafe, "expected", "fixture"), /approved Linux guest account/);
	const argv = pinnedGuestCommand(proof, "fixed program", ["literal argument"]);
	assert.deepEqual(argv.slice(4, 6), ["fixture", "runuser"]);
	assert.deepEqual(argv.slice(7), ["1001", "1002", boot, "/home/fixture", "fixed program", "literal argument"]);
	assert.match(argv[6]!, /id -ru/);
	assert.match(argv[6]!, /id -rg/);
	assert.match(argv[6]!, /\[ "\$boot" = "\$3" \]/);
});

it("never probes a root or unsafe login and refuses uncertain or nonzero probe output", async () => {
	const signal = new AbortController().signal;
	let starts = 0;
	let nonce = "";
	let exit = 126;
	const transport = {
		start: async (argv: readonly string[], input: string) => {
			starts++;
			assert.equal(input, "");
			assert.deepEqual(argv.slice(4, 6), ["fixture", "probe"]);
			nonce = argv.at(-1)!;
			return 123;
		},
		status: async (pid: number) => {
			assert.equal(pid, 123);
			return { exited: true as const, exitCode: exit, signal: null, stdout: prove(nonce), stderr: "" };
		},
	};
	for (const unsafe of ["root", "0", "../../guest", "fixture;root", "-u"])
		await assert.rejects(inspectGuestAccount(transport, unsafe, signal), /approved Linux guest account/);
	assert.equal(starts, 0);
	await assert.rejects(inspectGuestAccount(transport, "fixture", signal), /approved Linux guest account/);
	assert.equal(starts, 1, "a sent account probe is not repeated under a different switcher");
	exit = 0;
	assert.equal((await inspectGuestAccount(transport, "fixture", signal)).boot, boot);
	assert.equal(starts, 2);
});

it(
	"falls back from a noisy sudo refusal to runuser or su only during the fixed identity probe",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "qga-account-fixture-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const sudo = join(root, "sudo");
		const runuser = join(root, "runuser");
		const su = join(root, "su");
		const refusal = "#!/bin/sh\nprintf '%s\\n' 'fixture switcher denied' >&2\nexit 1\n";
		const accept = `#!/bin/sh
for nonce; do :; done
printf '%s\\n' "$nonce" "\${0##*/}" fixture 1001 1002 ${boot} /home/fixture
`;
		await writeFile(sudo, refusal, { mode: 0o700 });
		await writeFile(runuser, accept, { mode: 0o700 });
		await writeFile(su, accept, { mode: 0o700 });
		const paths = (wrapper: string) =>
			wrapper
				.replaceAll("/usr/bin/sudo ", `${sudo} `)
				.replaceAll("/usr/sbin/runuser ", `${runuser} `)
				.replaceAll("/bin/su ", `${su} `);
		const signal = AbortSignal.timeout(5_000);
		let result: SpawnSyncReturns<string>;
		const transport = {
			start: async (argv: readonly string[]) => {
				assert.equal(argv[0], "/bin/sh");
				result = spawnSync(argv[0], [argv[1]!, paths(argv[2]!), ...argv.slice(3)], {
					encoding: "utf8",
					timeout: 1_000,
				});
				return 123;
			},
			status: async () => ({
				exited: true as const,
				exitCode: result.status,
				signal: null,
				stdout: result.stdout,
				stderr: result.stderr,
			}),
		};
		const pin = await inspectGuestAccount(transport, "fixture", signal);
		assert.equal(pin.switcher, "runuser");
		await writeFile(runuser, refusal);
		assert.equal((await inspectGuestAccount(transport, "fixture", signal)).switcher, "su");
		const command = pinnedGuestCommand(pin, "exit 0", []);
		const attempted = spawnSync(command[0]!, [command[1]!, paths(command[2]!), ...command.slice(3)], {
			encoding: "utf8",
		});
		assert.equal(attempted.status, 1);
		assert.match(attempted.stderr, /fixture switcher denied/);
	},
);
