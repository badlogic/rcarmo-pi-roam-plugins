import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { it, mock, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { BACKGROUND_CONTEXT as ctx, type PiRoamPrincipal, Workspace } from "@earendil-works/pi-roam/v1";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { type EndpointId, EndpointKind, PortainerDraft } from "../contract.ts";
import { ContainerMachine, type ContainerMachineId, SandboxDraft } from "../machine-contract.ts";
import { endpointProblems, inspectContainer, WORKLOAD_LABEL } from "../machine-policy.ts";
import {
	checkSandboxQuota,
	DOCKER_CONFIRM,
	mayDeleteSandbox,
	planSandbox,
	planSweep,
	SANDBOX_LABEL,
	SANDBOX_OWNER_LABEL,
	SANDBOX_PRESETS,
	type SandboxRecordLike,
	type SandboxRequest,
	sandboxCompose,
	sandboxCreateBody,
	sandboxOwnerHash,
	validateSandboxRequest,
} from "../sandbox-policy.ts";

const KEY = "ptr_only_for_this_loopback_fixture_98441273";
const ENV = 12;
const IMAGE = "sandbox:test";
const IMAGE_ID = `sha256:${"c".repeat(64)}`;
const WHEN = "2026-12-01T04:30:08.001Z";
const ROUTE = `/prefix/api/endpoints/${ENV}/docker`;

const request = (patch: Partial<SandboxRequest> = {}): SandboxRequest => ({
	environment: ENV,
	image: IMAGE,
	preset: "medium",
	ttlHours: 24,
	network: "none",
	storage: "tmpfs",
	docker: false,
	user: "1000:1000",
	...patch,
});
const plan = (patch: Partial<SandboxRequest> = {}) =>
	planSandbox(request(patch), {
		workload: "01234567-abcd-ffff-0000-0123456789ab",
		ownerHash: sandboxOwnerHash("source-thing", "workspace-thing"),
		createdAt: Date.parse(WHEN),
	});

/** The inspect document Docker would return for a container created from this plan. */
function inspected(
	p: ReturnType<typeof plan>,
	id = "a".repeat(64),
): {
	Id: string;
	Mounts: Array<Record<string, unknown>>;
	Config: { User: string; Labels: Record<string, string>; Env: string[]; Cmd: string[] };
	HostConfig: Record<string, unknown>;
	[key: string]: unknown;
} {
	const body = sandboxCreateBody(p, IMAGE_ID) as {
		User: string;
		Env: string[];
		Cmd: string[];
		Labels: Record<string, string>;
		HostConfig: Record<string, unknown>;
	};
	const host = { ...body.HostConfig };
	return {
		Id: id,
		Image: IMAGE_ID,
		Platform: "linux",
		Created: WHEN,
		Name: `/${p.name}`,
		Mounts: Object.keys((host.Tmpfs as Record<string, string>) ?? {}).map((Destination) => ({
			Type: "tmpfs",
			Source: "",
			Destination,
			RW: true,
		})),
		AppArmorProfile: "",
		ProcessLabel: "",
		State: { Status: "running", Running: true, Paused: false, Restarting: false, Dead: false, StartedAt: WHEN },
		Config: { User: body.User, Labels: body.Labels, Env: body.Env, Cmd: body.Cmd },
		HostConfig: {
			Binds: null as unknown,
			VolumesFrom: null,
			Devices: [],
			DeviceRequests: null,
			DeviceCgroupRules: null,
			GroupAdd: null,
			Links: null,
			SecurityOpt: null,
			CapAdd: null,
			CapDrop: null,
			CgroupParent: "",
			MaskedPaths: ["/proc/kcore"],
			ReadonlyPaths: ["/proc/sys"],
			...host,
		},
		NetworkSettings: {
			Ports: {},
			Networks: { [p.request.network === "egress" ? "bridge" : "none"]: {} },
		},
	};
}

it("plans safe defaults: non-root, no network, capped CPU/RAM/PIDs/storage/logs, no socket or mounts", () => {
	const p = plan();
	const body = sandboxCreateBody(p, IMAGE_ID) as {
		User: string;
		Env: string[];
		Labels: Record<string, string>;
		HostConfig: Record<string, unknown>;
	};
	const host = body.HostConfig;
	assert.equal(body.User, "1000:1000");
	assert.equal(host.NetworkMode, "none");
	assert.equal(host.Privileged, false);
	assert.deepEqual(host.CapDrop, ["ALL"]);
	assert.deepEqual(host.SecurityOpt, ["no-new-privileges"]);
	assert.equal(host.ReadonlyRootfs, true);
	assert.equal(host.Memory, SANDBOX_PRESETS.medium.memory);
	assert.equal(host.MemorySwap, SANDBOX_PRESETS.medium.memory, "swap capped at RAM, no extra swap");
	assert.equal(host.NanoCpus, 2e9);
	assert.equal(host.PidsLimit, SANDBOX_PRESETS.medium.pids);
	assert.deepEqual(host.LogConfig, { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
	assert.equal(host.Binds, undefined);
	assert.equal(host.Devices, undefined);
	assert.equal(host.PortBindings && Object.keys(host.PortBindings as object).length, 0);
	const tmpfs = host.Tmpfs as Record<string, string>;
	assert.match(tmpfs["/home/sandbox"]!, /size=1073741824/);
	assert.match(tmpfs["/tmp"]!, /noexec/);
	assert.equal(body.Labels[SANDBOX_LABEL], "1");
	assert.equal(body.Labels[WORKLOAD_LABEL], p.workload);
	assert.ok(!JSON.stringify(body).includes("docker.sock"));
	assert.ok(!JSON.stringify(body).includes(KEY));
	assert.deepEqual(body.Env, ["HOME=/home/sandbox", "PI_ROAM_SANDBOX=1"]);
	// Desired verifies against applied.
	assert.equal(inspectContainer(inspected(p), "a".repeat(64), p.profile).workload, p.workload);
	const compose = sandboxCompose(p, IMAGE_ID);
	assert.match(compose, /network_mode: none/);
	assert.match(compose, /memory: 4294967296/);
	assert.match(compose, /pids: 1024/);
	assert.ok(!compose.includes("privileged"));
	assert.ok(!compose.includes(KEY));
});

it("refuses root, bad lifetimes, unconfirmed Docker support and silent egress/storage choices", () => {
	assert.throws(() => validateSandboxRequest(request({ user: "0:0" })), /non-root/);
	assert.throws(() => validateSandboxRequest(request({ user: "root" })), /non-root/);
	assert.throws(() => validateSandboxRequest(request({ ttlHours: 0 })), /lifetime/);
	assert.throws(() => validateSandboxRequest(request({ ttlHours: 1000 })), /lifetime/);
	assert.throws(() => validateSandboxRequest(request({ docker: true })), /privileged/);
	assert.throws(() => validateSandboxRequest(request({ docker: true, dockerConfirm: "yes" })), /privileged/);
	assert.throws(() => validateSandboxRequest(request({ dockerConfirm: DOCKER_CONFIRM })), /Docker support is off/);
	assert.throws(() => validateSandboxRequest(request({ image: "bad image; rm -rf" })), /image reference/);
	const docker = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM, network: "egress", storage: "layer" });
	const body = sandboxCreateBody(docker, IMAGE_ID) as { HostConfig: Record<string, unknown> };
	assert.equal(body.HostConfig.Privileged, true);
	assert.equal(body.HostConfig.NetworkMode, "bridge");
	assert.deepEqual(body.HostConfig.StorageOpt, { size: `${SANDBOX_PRESETS.medium.diskBytes}` });
	assert.ok(docker.warnings.some((warning) => warning.includes("negates container isolation")));
	assert.ok(docker.warnings.some((warning) => warning.includes("Egress is on")));
	assert.equal(inspectContainer(inspected(docker), "a".repeat(64), docker.profile).user, "1000:1000");
	assert.match(sandboxCompose(docker, IMAGE_ID), /privileged: true/);
});

it("fails closed when the applied container drifts from the reviewed plan", () => {
	const p = plan();
	const drift = (patch: (doc: ReturnType<typeof inspected>) => void) => {
		const doc = inspected(p);
		patch(doc);
		assert.throws(() => inspectContainer(doc, "a".repeat(64), p.profile), /outside the isolated execution profile/);
	};
	drift((doc) => {
		doc.HostConfig.Memory = SANDBOX_PRESETS.medium.memory / 2;
	});
	drift((doc) => {
		doc.HostConfig.NanoCpus = 0;
	});
	drift((doc) => {
		doc.HostConfig.PidsLimit = -1;
	});
	drift((doc) => {
		doc.HostConfig.Privileged = true;
	});
	drift((doc) => {
		doc.HostConfig.NetworkMode = "bridge";
	});
	drift((doc) => {
		doc.HostConfig.Binds = ["/var/run/docker.sock:/var/run/docker.sock"];
	});
	drift((doc) => {
		doc.HostConfig.Binds = ["/:/host"];
	});
	drift((doc) => {
		doc.HostConfig.ReadonlyRootfs = false;
	});
	drift((doc) => {
		doc.Config.Labels[SANDBOX_OWNER_LABEL] = "0".repeat(16);
	});
	drift((doc) => {
		doc.Mounts = [{ Type: "bind", Source: "/etc", Destination: "/home/sandbox", RW: true }];
	});
	drift((doc) => {
		(doc.HostConfig.LogConfig as { Config: Record<string, string> }).Config["max-size"] = "1g";
	});
	// A foreign container is never deletable, even with copied labels or the same name.
	const record = { container: "a".repeat(64), workload: p.workload, ownerHash: p.ownerHash };
	assert.equal(mayDeleteSandbox(inspected(p), record), true);
	assert.equal(mayDeleteSandbox(inspected(p, "b".repeat(64)), record), false);
	const copied = inspected(p);
	copied.Config.Labels[SANDBOX_OWNER_LABEL] = "f".repeat(16);
	assert.equal(mayDeleteSandbox(copied, record), false);
});

it("enforces quotas, expiry sweep decisions and deployment preflight explanations", () => {
	const base: SandboxRecordLike = {
		machine: "m1",
		workspace: "w1",
		source: "s1",
		environment: ENV,
		container: "a".repeat(64),
		workload: "01234567-abcd-ffff-0000-0123456789ab",
		ownerHash: "0123456789abcdef",
		preset: "medium",
		docker: false,
		createdBy: "person-1",
		createdAt: 0,
		expiresAt: 3600_000,
		state: "active",
	};
	const candidate = { source: "s1", environment: ENV, workspace: "w1", createdBy: "person-1", docker: false };
	checkSandboxQuota([base], candidate);
	assert.throws(
		() => checkSandboxQuota([base, { ...base, machine: "m2" }], candidate),
		/you already have 2 sandboxes/,
	);
	assert.throws(
		() =>
			checkSandboxQuota([{ ...base, docker: true, createdBy: "other", workspace: "w2" }], {
				...candidate,
				docker: true,
			}),
		/already has a privileged Docker sandbox/,
	);
	assert.deepEqual(
		planSweep(
			[base, { ...base, machine: "m2", state: "teardown-failed" }, { ...base, machine: "m3", state: "gone" }],
			3600_000,
		).map((action) => action.kind),
		["teardown", "teardown", "keep"],
	);
	const endpoint = (patch: Record<string, unknown>) => ({
		Id: ENV,
		Type: 1,
		Status: 1,
		ContainerEngine: "docker",
		URL: "tcp://engine.invalid:2376",
		TLSConfig: { TLS: true, TLSSkipVerify: false, TLSCACert: "ca", TLSCert: "cert", TLSKey: "key" },
		...patch,
	});
	assert.deepEqual(endpointProblems(endpoint({}), ENV), []);
	assert.match(endpointProblems(endpoint({ Type: 2 }), ENV)[0]!, /Portainer Agent/);
	assert.match(endpointProblems(endpoint({ Type: 4 }), ENV)[0]!, /Edge Agent/);
	assert.match(endpointProblems(endpoint({ URL: "unix:///var/run/docker.sock" }), ENV).join(" "), /Unix-socket/);
	assert.match(
		endpointProblems(
			endpoint({ TLSConfig: { TLS: true, TLSSkipVerify: true, TLSCACert: "ca", TLSCert: "c", TLSKey: "k" } }),
			ENV,
		).join(" "),
		/skips Docker certificate verification/,
	);
});

/** Stateful fake Portainer/Docker. It does not run Docker or start a process. */
async function fakePortainer(t: TestContext, dir: string) {
	const keyPath = join(dir, "key.pem");
	const certPath = join(dir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const cert = await readFile(certPath, "utf8");
	const ca = getCACertificates("default");
	setDefaultCACertificates([...ca, cert]);
	const containers = new Map<string, { name: string; body: unknown; running: boolean }>();
	const execs = new Map<string, { container: string; exit: number }>();
	const record = {
		containers,
		creates: 0,
		deletes: 0,
		requests: 0,
		endpointType: 1,
		imageMissing: false,
		startFails: false,
		probeFails: false,
		driftMemory: false,
	};
	const inspectOf = (id: string) => {
		const entry = containers.get(id)!;
		const body = entry.body as {
			User: string;
			Env: string[];
			Cmd: string[];
			Labels: Record<string, string>;
			HostConfig: Record<string, unknown>;
		};
		const host = { ...body.HostConfig };
		if (record.driftMemory) host.Memory = (host.Memory as number) / 2;
		return {
			Id: id,
			Image: IMAGE_ID,
			Platform: "linux",
			Created: WHEN,
			Name: `/${entry.name}`,
			Mounts: Object.keys((host.Tmpfs as Record<string, string>) ?? {}).map((Destination) => ({
				Type: "tmpfs",
				Source: "",
				Destination,
				RW: true,
			})),
			AppArmorProfile: "",
			ProcessLabel: "",
			State: {
				Status: entry.running ? "running" : "exited",
				Running: entry.running,
				Paused: false,
				Restarting: false,
				Dead: false,
				StartedAt: WHEN,
			},
			Config: { User: body.User, Labels: body.Labels, Env: body.Env, Cmd: body.Cmd },
			HostConfig: {
				Binds: null,
				VolumesFrom: null,
				Devices: [],
				DeviceRequests: null,
				DeviceCgroupRules: null,
				GroupAdd: null,
				Links: null,
				SecurityOpt: null,
				CapAdd: null,
				CapDrop: null,
				CgroupParent: "",
				MaskedPaths: ["/proc/kcore"],
				ReadonlyPaths: ["/proc/sys"],
				...host,
			},
			NetworkSettings: { Ports: {}, Networks: { [host.NetworkMode as string]: {} } },
		};
	};
	const server = createServer({ cert, key: await readFile(keyPath) }, async (request, res) => {
		record.requests++;
		if (request.headers["x-api-key"] !== KEY) return void res.writeHead(401).end();
		const send = (body: unknown, status = 200) =>
			res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "https://fixture.invalid");
		const path = url.pathname;
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
		if (request.method === "GET" && path === "/prefix/api/status")
			return void send({ InstanceID: "fixture-portainer" });
		if (request.method === "GET" && path === `/prefix/api/endpoints/${ENV}`)
			return void send({
				Id: ENV,
				Type: record.endpointType,
				Status: 1,
				ContainerEngine: "docker",
				URL: "tcp://engine.invalid:2376",
				TLSConfig: { TLS: true, TLSSkipVerify: false, TLSCACert: "ca", TLSCert: "cert", TLSKey: "key" },
			});
		if (request.method === "GET" && path === `${ROUTE}/info`)
			return void send({
				OSType: "linux",
				ID: "fixture-engine",
				Architecture: "x86_64",
				Driver: "overlay2",
				NCPU: 8,
			});
		if (request.method === "GET" && path === `${ROUTE}/images/${IMAGE}/json`) {
			if (record.imageMissing) return void send({ message: "no such image" }, 404);
			return void send({ Id: IMAGE_ID, Os: "linux", Architecture: "x86_64", Config: { User: "1000:1000" } });
		}
		if (request.method === "POST" && path === `${ROUTE}/containers/create`) {
			const name = url.searchParams.get("name") ?? "";
			if ([...containers.values()].some((entry) => entry.name === name))
				return void send({ message: "name in use" }, 409);
			const id = createHash("sha256").update(`${name}:${record.creates}`).digest("hex");
			record.creates++;
			containers.set(id, { name, body, running: false });
			return void send({ Id: id }, 201);
		}
		const containerMatch = path.match(new RegExp(`^${ROUTE}/containers/([a-f0-9]{64})/(json|start|stop|exec)$`));
		if (containerMatch) {
			const [, id, action] = containerMatch as unknown as [string, string, string];
			if (!containers.has(id)) return void send({ message: "no such container" }, 404);
			if (request.method === "GET" && action === "json") return void send(inspectOf(id));
			if (request.method === "POST" && action === "start") {
				if (record.startFails) return void send({ message: "cannot start" }, 500);
				containers.get(id)!.running = true;
				return void res.writeHead(204).end();
			}
			if (request.method === "POST" && action === "stop") {
				containers.get(id)!.running = false;
				return void res.writeHead(204).end();
			}
			if (request.method === "POST" && action === "exec") {
				const exec = createHash("sha256").update(randomUUID()).digest("hex");
				const probe = (body.Cmd as string[])[1] === "paths";
				execs.set(exec, { container: id, exit: probe && record.probeFails ? 1 : 0 });
				return void send({ Id: exec }, 201);
			}
		}
		const execMatch = path.match(new RegExp(`^${ROUTE}/exec/([a-f0-9]{64})/(json|start)$`));
		if (execMatch) {
			const [, id, action] = execMatch as unknown as [string, string, string];
			const exec = execs.get(id);
			if (!exec) return void send({ message: "no such exec" }, 404);
			if (request.method === "POST" && action === "start") return void res.writeHead(200).end("{}");
			if (request.method === "GET" && action === "json")
				return void send({ ID: id, ContainerID: exec.container, Running: false, ExitCode: exec.exit });
		}
		if (request.method === "DELETE") {
			const id = path.slice(`${ROUTE}/containers/`.length);
			if (!containers.delete(id)) return void send({ message: "no such container" }, 404);
			record.deletes++;
			return void res.writeHead(204).end();
		}
		if (request.method === "GET" && path === `${ROUTE}/containers/json`) {
			return void send(
				[...containers.entries()].map(([Id, entry]) => ({
					Id,
					Labels: (entry.body as { Labels: Record<string, string> }).Labels,
				})),
			);
		}
		return void res.writeHead(404).end();
	});
	const opened = new Set<Duplex>();
	server.on("connection", (socket) => {
		opened.add(socket);
		socket.once("close", () => opened.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		for (const socket of opened) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		setDefaultCACertificates(ca);
	});
	const at = server.address();
	assert.ok(at && typeof at !== "string");
	return { url: `https://127.0.0.1:${at.port}/prefix/api`, record };
}

it("provisions, quotas, tears down and expires sandboxes through a fake Portainer", { timeout: 90000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const root = join(dir, "stage");
	const plugin = await stagePlugin(root, "portainer");
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
		try {
			const by = await owner(server, ctx);
			const things = await thingsStore(server.host, ctx);
			const viewer = await person(server, { name: "Fixture viewer", in: [h.workspace], role: "viewer" }, ctx);
			const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
				server.host.root(call, ctx, { principal });
			const source = await run(by, async (c) => {
				const stage = await c.get(PortainerDraft, {});
				const space = await c.get(Workspace, { workspace: h.workspace });
				const { keyHandle } = await stage.stageKey({ secret: KEY }, c);
				const { thing } = await space.makeThing!(
					{
						kind: EndpointKind.name,
						name: "Fixture source",
						input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
					},
					c,
				);
				return thing as EndpointId;
			});
			const review = (principal: PiRoamPrincipal, patch: Record<string, unknown> = {}) =>
				run(principal, async (c) =>
					(await c.get(SandboxDraft, { workspace: h.workspace })).review(
						{
							source,
							environment: ENV,
							image: IMAGE,
							preset: "medium",
							ttlHours: 0.25,
							network: "none",
							storage: "tmpfs",
							docker: false,
							user: "1000:1000",
							verifiedHttp1: true,
							...patch,
						} as never,
						c,
					),
				);
			const make = (principal: PiRoamPrincipal, handle: string, name: string) =>
				run(principal, async (c) => {
					const space = await c.get(Workspace, { workspace: h.workspace });
					return (await space.makeThing!({ kind: ContainerMachine.name, name, input: { review: handle } }, c))
						.thing as ContainerMachineId;
				});

			// Agents and viewers cannot create sandboxes; nothing reaches Portainer.
			await assert.rejects(review(viewer));
			await assert.rejects(review({ kind: "worker", session: h.session } as PiRoamPrincipal));
			assert.equal(fixture.record.requests, 0);

			// Preflight explains deployment and image problems without creating anything.
			fixture.record.endpointType = 2;
			const agentEnv = await review(by);
			assert.equal(agentEnv.review, "");
			assert.match(agentEnv.problems.join(" "), /Portainer Agent/);
			fixture.record.endpointType = 1;
			fixture.record.imageMissing = true;
			const missing = await review(by);
			assert.match(missing.problems.join(" "), /never pulls images/);
			fixture.record.imageMissing = false;
			assert.equal(fixture.record.containers.size, 0);
			assert.ok(!JSON.stringify(missing).includes(KEY));

			// A start failure mid-create removes the container again.
			fixture.record.startFails = true;
			const doomed = await review(by);
			await assert.rejects(make(by, doomed.review, "Doomed sandbox"));
			assert.equal(fixture.record.containers.size, 0, "failed provisioning leaves no container");
			fixture.record.startFails = false;

			// Limit drift between desired and applied fails closed and cleans up.
			fixture.record.driftMemory = true;
			const drifted = await review(by);
			await assert.rejects(make(by, drifted.review, "Drifted sandbox"));
			assert.equal(fixture.record.containers.size, 0);
			fixture.record.driftMemory = false;

			// Happy path: review shows limits and compose, make provisions and enrols.
			const checked = await review(by);
			assert.match(checked.summary, /2 CPU · 4 GiB RAM \(swap capped at RAM\) · 1024 PIDs/);
			assert.match(checked.compose, /network_mode: none/);
			assert.ok(!checked.compose.includes(KEY));
			const machine = await make(by, checked.review, "Sandbox medium");
			assert.equal(fixture.record.containers.size, 1);
			const [first] = [...fixture.record.containers.values()];
			const firstBody = first!.body as { Labels: Record<string, string>; HostConfig: Record<string, unknown> };
			assert.equal(firstBody.Labels[SANDBOX_LABEL], "1");
			assert.equal(firstBody.HostConfig.Memory, SANDBOX_PRESETS.medium.memory);
			assert.equal(firstBody.HostConfig.NetworkMode, "none");

			// Docker support needs the confirm step, then provisions privileged with egress.
			await assert.rejects(review(by, { docker: true }), /privileged/);
			const dockerChecked = await review(by, {
				docker: true,
				dockerConfirm: DOCKER_CONFIRM,
				network: "egress",
				storage: "layer",
				preset: "large",
			});
			assert.ok(dockerChecked.warnings.some((warning) => warning.includes("negates container isolation")));
			const dockerMachine = await make(by, dockerChecked.review, "Sandbox docker");
			assert.equal(fixture.record.containers.size, 2);
			const dockerBody = [...fixture.record.containers.values()][1]!.body as {
				HostConfig: Record<string, unknown>;
			};
			assert.equal(dockerBody.HostConfig.Privileged, true);
			assert.equal(dockerBody.HostConfig.NetworkMode, "bridge");

			// Per-person quota refuses a third sandbox.
			await assert.rejects(review(by), /already have 2 sandboxes/);

			// Removing the Machine destroys only its container.
			await things.remove({ thing: machine, workspace: h.workspace }, ctx);
			for (let i = 0; i < 40 && fixture.record.containers.size !== 1; i++) await delay(100);
			assert.equal(fixture.record.containers.size, 1, "teardown deleted the sandbox container");

			// Expiry: advance the clock past the TTL and clean up as the person.
			mock.timers.enable({ apis: ["Date"], now: Date.now() });
			try {
				mock.timers.tick(16 * 60_000);
				const cleaned = await run(by, async (c) =>
					(await c.get(SandboxDraft, { workspace: h.workspace })).cleanup({}, c),
				);
				assert.equal(cleaned.removed, 1, JSON.stringify({ cleaned, containers: fixture.record.containers.size }));
			} finally {
				mock.timers.reset();
			}
			assert.equal(fixture.record.containers.size, 0, "expired sandbox container deleted");
			assert.ok(dockerMachine);
		} finally {
			await h.close(ctx).catch(() => undefined);
		}
	} finally {
		await server.close(ctx).catch(() => undefined);
	}
});
