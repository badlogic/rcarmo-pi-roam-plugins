import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Files } from "@earendil-works/pi-roam/v1/files";
import { MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { type ClusterId, ClusterKind, ProxmoxDraft } from "../contract.ts";
import { GuestMachine, GuestMachineDraft, type GuestMachineId } from "../guest-machine-contract.ts";

it(
	"enrols a pinned fixture, admits native Work and Files, and retires them after a saved source edit",
	{ timeout: 110_000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "proxmox-guest-machine-test-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		const keyPath = join(root, "key.pem");
		const certPath = join(root, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1",
				"-keyout",
				keyPath,
				"-out",
				certPath,
			],
			{ stdio: "ignore" },
		);
		const key = await readFile(keyPath);
		const cert = await readFile(certPath);
		const trusted = getCACertificates("default");
		setDefaultCACertificates([...trusted, cert]);
		t.after(() => setDefaultCACertificates(trusted));
		const guest = { type: "qemu", vmid: 117, name: "Fixture guest", node: "pve1" } as const;
		const tokenId = "fixture@pve!standin";
		const secret = "fake-not-a-real-credential-00000000";
		const home = "/home/fixture";
		let registration = 1_800_000_000_001;
		let serial = 100;
		let starts = 0;
		const replies = new Map<number, unknown>();
		const calls: string[] = [];
		const pve = createServer({ key, cert }, async (request, response) => {
			const answer = (value: unknown) => response.end(JSON.stringify({ data: value }));
			const url = new URL(request.url!, "https://fixture.invalid");
			calls.push(`${request.method} ${url.pathname}`);
			if (request.headers.authorization !== `PVEAPIToken=${tokenId}=${secret}`) {
				response.writeHead(403);
				response.end();
				return;
			}
			switch (url.pathname.slice("/api2/json".length)) {
				case "/cluster/resources":
					return answer([{ ...guest, status: "running", uid: "abcdefghijklmnopqrst", rtime: registration }]);
				case "/nodes/pve1/qemu/117/config":
					return answer({ agent: "1,type=virtio" });
				case "/nodes/pve1/qemu/117/status/current":
					return answer({ status: "running", qmpstatus: "running", pid: 4321 });
				case "/nodes/pve1/qemu/117/agent/exec": {
					let data = "";
					for await (const chunk of request) data += String(chunk);
					const call = JSON.parse(data) as { command: string[]; "input-data": string };
					const mode = call.command[5];
					const pid = ++serial;
					starts++;
					let output: string;
					if (mode === "probe")
						output = `${call.command.at(-1)}\nrunuser\nfixture\n1001\n1002\n12345678-9abc-4def-8123-456789abcdef\n${home}\n`;
					else {
						const body = Buffer.from(call["input-data"], "base64").toString();
						const runId = call.command.at(-2);
						const result = body.includes("realpath -ez")
							? `${home}\0`
							: body.includes("stat -c")
								? "d:0:1\n"
								: "fixture work";
						output = `pi-qga:${runId}:0\n${Buffer.from(result).toString("base64")}\n\n`;
					}
					replies.set(pid, { exited: 1, exitcode: 0, "out-data": output });
					return answer({ pid });
				}
				case "/nodes/pve1/qemu/117/agent/exec-status": {
					const pid = Number(url.searchParams.get("pid"));
					const read = replies.get(pid);
					replies.delete(pid);
					return answer(read);
				}
				default:
					response.writeHead(404);
					response.end();
			}
		});
		pve.listen(0, "127.0.0.1");
		await once(pve, "listening");
		t.after(() => new Promise<void>((resolve) => pve.close(() => resolve())));
		const addr = pve.address();
		assert.ok(addr && typeof addr !== "string");
		const staged = join(root, "stage");
		const plugin = await stagePlugin(staged, "proxmox", ["@xterm/xterm", "@xterm/addon-fit"]);
		const server = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const delegate = await person(server, { name: "Fixture delegate", role: "admin", in: [h.workspace] }, ctx);
				const ownerStore = await thingsStore(server.host, ctx);
				await ownerStore.setOwner({ person: delegate.person, owner: true }, ctx);
				const viewer = await person(server, { name: "Fixture viewer", role: "viewer", in: [h.workspace] }, ctx);
				const run = <T>(principal: PiRoamPrincipal, fn: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(fn, ctx, { principal });
				const source = await run(by, async (c) => {
					const draft = await c.get(ProxmoxDraft, {});
					const token = await draft.stageToken({ tokenId, secret }, c);
					const workspace = await c.get(Workspace, { workspace: h.workspace });
					const made = await workspace.makeThing!(
						{
							kind: ClusterKind.name,
							name: "Fixture source",
							input: {
								baseUrl: `https://127.0.0.1:${addr.port}`,
								tokenId: token.tokenId,
								tokenHandle: token.tokenHandle,
								readOnly: false,
								allowDestructive: true,
							},
						},
						c,
					);
					return made.thing as ClusterId;
				});
				const review = (principal: PiRoamPrincipal) =>
					run(principal, async (c) =>
						(await c.get(GuestMachineDraft, { workspace: h.workspace })).review(
							{ source, guest, account: "fixture", standingDelegation: true },
							c,
						),
					);
				await assert.rejects(review(viewer));
				await assert.rejects(review({ kind: "worker", session: h.session }));
				assert.equal(starts, 0);
				const make = (id: string) =>
					run(delegate, async (c) => {
						const workspace = await c.get(Workspace, { workspace: h.workspace });
						return (
							await workspace.makeThing!(
								{ kind: GuestMachine.name, name: "Fixture VM", input: { review: id } },
								c,
							)
						).thing as GuestMachineId;
					});
				const obsolete = await review(delegate);
				assert.equal(obsolete.uid, 1001);
				registration++;
				await assert.rejects(make(obsolete.review));
				const admitted = await review(delegate);
				const machine = await make(admitted.review);
				await assert.rejects(make(admitted.review));
				const bound = withAbortSignal(AbortSignal.timeout(10_000), ctx);
				const hosts = (await server.host.registry(MachineHosts, bound)).value.get(GuestMachine.name);
				assert.ok(hosts);
				const native = await hosts.connect(machine, ctx);
				try {
					assert.equal(native.host.home, home);
					assert.equal(native.host.terminals, undefined);
					await run(by, async (c) => {
						const ref = await c.get(Files, { workspace: h.workspace, machine });
						assert.equal((await ref.info({ path: home }, c)).kind, "directory");
					});
					const envs = (await h.host.registry(MachineEnvs, bound)).value.get(GuestMachine.name);
					assert.ok(envs);
					const worker = await envs.env(machine, h.workspace, { machine, folder: native.host.home }, ctx);
					let output = "";
					assert.ok(
						(
							await worker.exec(
								["fixture-command"],
								{
									onOutput: (piece) => {
										output += piece;
									},
								},
								ctx,
							)
						).ok,
					);
					assert.equal(output, "fixture work");
					const access = await thingsStore(server.host, ctx);
					await access.setRole(
						{
							workspace: h.workspace,
							thing: source,
							party: { kind: "agent", session: h.session },
							role: "none",
							source: { kind: "manual" },
							by: { kind: "person", person: by.person },
						},
						ctx,
					);
					const beforeDenied = starts;
					assert.equal((await worker.exec(["fixture-command"], undefined, ctx)).ok, false);
					assert.equal(starts, beforeDenied);
					assert.equal(
						(await native.host.env.fileInfo(home, ctx)).ok,
						true,
						"standing Files does not borrow the worker's denied tick",
					);
					await ownerStore.setOwner({ person: delegate.person, owner: false }, ctx);
					const beforeOwnerLoss = starts;
					assert.equal((await native.host.env.fileInfo(home, ctx)).ok, false);
					assert.equal(starts, beforeOwnerLoss, "shared Files cannot borrow a revoked owner's source");
					await ownerStore.setOwner({ person: delegate.person, owner: true }, ctx);
					await run(by, async (c) => {
						const link = await c.get(ClusterKind.contract, { workspace: h.workspace, thing: source });
						await link.setSafety!({ allowDestructive: false }, c);
						await link.setSafety!({ allowDestructive: true }, c);
					});
					assert.equal((await native.host.env.fileInfo(home, ctx)).ok, false);
					await assert.rejects(hosts.connect(machine, ctx));
				} finally {
					native.close();
				}
				assert.ok(calls.every((call) => !/file-(?:read|write)|termproxy/.test(call)));
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);
