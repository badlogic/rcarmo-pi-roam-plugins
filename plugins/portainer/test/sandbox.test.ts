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
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";
import { type EndpointId, EndpointKind, PortainerDraft } from "../contract.ts";
import {
	ContainerMachine,
	type ContainerMachineId,
	MachineDiscovery,
	SandboxDraft,
	SandboxPreparation,
} from "../machine-contract.ts";
import { endpointProblems, inspectContainer, WORKLOAD_LABEL } from "../machine-policy.ts";
import { inspectBuildHost, prepareStockImage } from "../sandbox-build.server.ts";
import { teardownSandbox } from "../sandbox-client.server.ts";
import {
	checkSandboxQuota,
	DOCKER_CONFIRM,
	imageProblems,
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
import { baseImage, builtImage, CHILD, RECIPE_FIXTURE, RESOLVED, STOCK } from "./fixtures/stock-image.ts";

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

type CreateBody = {
	User: string;
	Env: string[];
	Cmd: string[];
	Labels: Record<string, string>;
	HostConfig: Record<string, unknown>;
};

// Docker's --tmpfs mounts are represented in HostConfig.Tmpfs only. Privileged Docker
// returns null masked/read-only paths and can report unconfined AppArmor/SELinux labels.
function dockerInspect(body: CreateBody, id: string, running: boolean) {
	const host = structuredClone(body.HostConfig);
	const privileged = host.Privileged === true;
	return {
		Id: id,
		Image: IMAGE_ID,
		Platform: "linux",
		Created: WHEN,
		Mounts: [] as Array<Record<string, unknown>>,
		AppArmorProfile: privileged ? "unconfined" : "docker-default",
		ProcessLabel: privileged ? "system_u:system_r:spc_t:s0" : "",
		State: {
			Status: running ? "running" : "exited",
			Running: running,
			Paused: false,
			Restarting: false,
			Dead: false,
			StartedAt: WHEN,
		},
		Config: { User: body.User, Labels: { ...body.Labels }, Env: body.Env, Cmd: body.Cmd },
		HostConfig: {
			Binds: null,
			VolumesFrom: null,
			Devices: [],
			DeviceRequests: null,
			DeviceCgroupRules: null,
			GroupAdd: null,
			Links: null,
			SecurityOpt: privileged ? ["label=disable"] : null,
			CapAdd: null,
			CapDrop: null,
			CgroupParent: "",
			MaskedPaths: privileged ? null : ["/proc/kcore", "/proc/keys"],
			ReadonlyPaths: privileged ? null : ["/proc/sys", "/proc/sysrq-trigger"],
			...host,
		} as Record<string, unknown>,
		NetworkSettings: { Ports: {}, Networks: { [host.NetworkMode as string]: {} } },
	};
}

const inspected = (p: ReturnType<typeof plan>, id = "a".repeat(64)) =>
	dockerInspect(sandboxCreateBody(p, IMAGE_ID) as CreateBody, id, true);

it("normalises Docker and OCI architecture names without accepting mismatches", () => {
	assert.deepEqual(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "amd64" }, "x86_64"), []);
	assert.deepEqual(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "arm64" }, "aarch64"), []);
	assert.match(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "arm64" }, "x86_64").join(), /Pull or build/);
});

it("refuses image volumes that would create unreviewed anonymous mounts", () => {
	const image = { Id: IMAGE_ID, Os: "linux", Architecture: "amd64", Config: { Volumes: { "/var/lib/docker": {} } } };
	const docker = { docker: true, dockerConfirm: DOCKER_CONFIRM } as const;
	assert.deepEqual(imageProblems(image, "x86_64", plan(docker).profile.tmpfs), []);
	assert.match(
		imageProblems(image, "x86_64", plan({ ...docker, storage: "layer" }).profile.tmpfs).join(),
		/Docker VOLUME/,
	);
	assert.match(imageProblems(image, "x86_64", plan().profile.tmpfs).join(), /Docker VOLUME/);
	assert.match(
		imageProblems({ ...image, Config: { Volumes: { "/outside": {} } } }, "x86_64", plan(docker).profile.tmpfs).join(),
		/Docker VOLUME/,
	);
});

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

it("accepts only Docker's generated SELinux option for an explicitly privileged sandbox", () => {
	const id = "a".repeat(64);
	for (const storage of ["tmpfs", "layer"] as const) {
		const p = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM, storage });
		const inspectedContainer = inspected(p, id);
		assert.deepEqual(inspectedContainer.HostConfig.SecurityOpt, ["label=disable"]);
		assert.equal(inspectContainer(inspectedContainer, id, p.profile).user, p.request.user);
		for (const opts of [["label=disable", "seccomp=unconfined"], ["seccomp=unconfined"]]) {
			inspectedContainer.HostConfig.SecurityOpt = opts;
			assert.throws(
				() => inspectContainer(inspectedContainer, id, p.profile),
				/outside the isolated execution profile/,
			);
		}
	}
	const p = plan();
	const sandbox = inspected(p, id);
	sandbox.HostConfig.SecurityOpt = ["label=disable"];
	assert.throws(() => inspectContainer(sandbox, id, p.profile), /outside the isolated execution profile/);
});

it("verifies Docker tmpfs caps and flags exactly and uses the same options in Compose", () => {
	const id = "a".repeat(64);
	for (const p of [plan({ user: "1200:1300" }), plan({ docker: true, dockerConfirm: DOCKER_CONFIRM })]) {
		const inspect = inspected(p, id);
		assert.equal(inspectContainer(inspect, id, p.profile).user, p.request.user);
		const opts = inspect.HostConfig.Tmpfs as Record<string, string>;
		for (const [path, value] of Object.entries(opts))
			assert.ok(sandboxCompose(p, IMAGE_ID).includes(`- ${path}:${value}\n`));
		assert.match(opts["/home/sandbox"]!, /rw,exec,nosuid,nodev,size=1073741824,uid=\d+,gid=\d+,mode=700/);
		assert.match(opts["/tmp"]!, /rw,noexec,nosuid,nodev,size=536870912/);
		for (const [from, to] of [
			["size=1073741824", "size=2147483648"],
			["exec", "noexec"],
			["nosuid", "suid"],
			["nodev", "dev"],
			["uid=", "gid="],
			["mode=700", "mode=777"],
		]) {
			const drift = inspected(p, id);
			const changed = drift.HostConfig.Tmpfs as Record<string, string>;
			changed["/home/sandbox"] = changed["/home/sandbox"]!.replace(from!, to!);
			assert.throws(() => inspectContainer(drift, id, p.profile), /outside the isolated execution profile/);
		}
	}
	const p = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM });
	const docker = inspected(p, id);
	delete docker.HostConfig.MaskedPaths;
	delete docker.HostConfig.ReadonlyPaths;
	assert.equal(inspectContainer(docker, id, p.profile).user, p.request.user);
	docker.HostConfig.Binds = ["/:/host"];
	assert.throws(() => inspectContainer(docker, id, p.profile), /outside the isolated execution profile/);
	const unprivileged = inspected(plan(), id);
	unprivileged.HostConfig.MaskedPaths = null;
	unprivileged.HostConfig.ReadonlyPaths = [];
	assert.throws(() => inspectContainer(unprivileged, id, plan().profile), /outside the isolated execution profile/);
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
		host: { engine: "engine-1" },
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
	const candidate = {
		source: "s1",
		environment: ENV,
		workspace: "w1",
		createdBy: "person-1",
		docker: false,
		engine: "engine-1",
	};
	checkSandboxQuota([base], candidate);
	assert.throws(
		() => checkSandboxQuota([base, { ...base, machine: "m2", state: "teardown-failed" }], candidate),
		/you already have 2 sandboxes/,
	);
	assert.throws(
		() =>
			checkSandboxQuota([{ ...base, state: "teardown-failed", docker: true, createdBy: "other", workspace: "w2" }], {
				...candidate,
				docker: true,
			}),
		/already has a privileged Docker sandbox/,
	);
	const replacementScope = {
		...candidate,
		source: "replacement",
		environment: ENV + 20,
		workspace: "new",
		createdBy: "new",
	};
	const unresolved = { ...base, state: "teardown-failed", docker: true } as const;
	assert.throws(
		() => checkSandboxQuota([unresolved], { ...replacementScope, docker: true }),
		/already has a privileged Docker sandbox/,
	);
	assert.throws(() => checkSandboxQuota([unresolved, base, base], replacementScope), /quota of 4 sandboxes/);
	checkSandboxQuota([unresolved, base, base], { ...replacementScope, engine: "another-engine", docker: true });
	checkSandboxQuota([{ ...unresolved, state: "gone" }], { ...replacementScope, docker: true });

	checkSandboxQuota([base, { ...base, machine: "m2", state: "gone" }], candidate);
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
	const containers = new Map<string, { name: string; body: CreateBody; running: boolean }>();
	const execs = new Map<string, { container: string; exit: number }>();
	const record = {
		containers,
		creates: 0,
		deletes: 0,
		requests: 0,
		endpointType: 1,
		instance: "fixture-portainer",
		engine: "fixture-engine",
		backend: "tcp://engine.invalid:2376",
		containerInspects: 0,
		containerInspectIssue: null as null | "proxy-404" | "unavailable",
		role: 1,
		beforeAdmin: undefined as (() => Promise<void>) | undefined,
		beforeCreate: undefined as (() => Promise<void>) | undefined,
		stopCalls: 0,
		deleteCalls: 0,
		listReads: 0,
		listStatus: 200,
		volumes: {} as Record<string, object>,
		listMalformed: false,
		createLosesId: false,
		stopFails: false,
		deleteFails: false,
		deleteProxy404: false,
		imageMissing: false,
		architecture: "x86_64",
		stock: {
			pulls: [] as URL[],
			builds: [] as Array<{ url: URL; bytes: Buffer; type: string | undefined; length: string | undefined }>,
			base: baseImage() as object,
			built: builtImage() as object,
			pullResponse: '{"status":"Status: Downloaded newer image for alpine@fixture"}\n',
			buildResponse: `${JSON.stringify({ aux: { ID: CHILD } })}\n`,
			interrupt: false,
			afterPull: undefined as (() => void) | undefined,
		},
		afterDiscoveryRead: undefined as (() => void) | undefined,
		imageRows: [] as unknown[],
		imageReads: 0,
		containerRows: [] as unknown[],
		containerDiscoveryReads: 0,
		startFails: false,
		probeFails: false,
		driftMemory: false,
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
		const bytes = Buffer.concat(chunks);
		if (request.method === "POST" && path === `${ROUTE}/build`) {
			record.stock.builds.push({
				url,
				bytes,
				type: request.headers["content-type"],
				length: request.headers["content-length"],
			});
			res.writeHead(200, { "Content-Type": "application/json" });
			if (record.stock.interrupt) {
				res.write(record.stock.buildResponse);
				return setImmediate(() => res.destroy());
			}
			return void res.end(record.stock.buildResponse);
		}
		if (request.method === "POST" && path === `${ROUTE}/images/create`) {
			if (request.headers["x-registry-auth"] || bytes.length) return void send({}, 400);
			record.stock.pulls.push(url);
			record.stock.afterPull?.();
			return void res.writeHead(200, { "Content-Type": "application/json" }).end(record.stock.pullResponse);
		}
		if (request.method === "GET" && path === `${ROUTE}/images/${RESOLVED.pinned}/json`)
			return void send(record.stock.base);
		if (request.method === "GET" && path === `${ROUTE}/images/${CHILD}/json`) return void send(record.stock.built);
		const body = bytes.length ? JSON.parse(bytes.toString()) : undefined;
		if (request.method === "GET" && path === "/prefix/api/users/me") {
			await record.beforeAdmin?.();
			return void send({ Id: 1, Role: record.role });
		}
		if (request.method === "GET" && path === "/prefix/api/status") return void send({ InstanceID: record.instance });
		const endpoint = {
			Id: ENV,
			Name: "Fixture Docker",
			Type: record.endpointType,
			Status: 1,
			ContainerEngine: "docker",
			URL: record.backend,
			TLSConfig: { TLS: true, TLSSkipVerify: false, TLSCACert: "ca", TLSCert: "cert", TLSKey: "key" },
		};
		if (request.method === "GET" && path === `/prefix/api/endpoints/${ENV}`) return void send(endpoint);
		if (request.method === "GET" && path === "/prefix/api/endpoints") {
			if (url.searchParams.get("excludeSnapshots") !== "true" || url.searchParams.get("limit") !== "61")
				return void send({}, 400);
			return void send([
				endpoint,
				{ ...endpoint, Id: 13, Name: "Remote agent", Type: 2, URL: "tcp://secret.invalid:9001" },
			]);
		}
		if (request.method === "GET" && path === `${ROUTE}/info`)
			return void send({
				OSType: "linux",
				ID: record.engine,
				Architecture: record.architecture,
				Driver: "overlay2",
				NCPU: 8,
			});
		if (
			request.method === "GET" &&
			(path === `${ROUTE}/images/${IMAGE}/json` || path === `${ROUTE}/images/${IMAGE_ID}/json`)
		) {
			if (record.imageMissing) return void send({ message: "no such image" }, 404);
			return void send({
				Id: IMAGE_ID,
				Os: "linux",
				Architecture: "amd64",
				Config: { User: "1000:1000", Volumes: record.volumes },
			});
		}
		if (request.method === "GET" && path === `${ROUTE}/images/json`) {
			record.imageReads++;
			record.afterDiscoveryRead?.();
			return void send(record.imageRows);
		}
		if (request.method === "GET" && path === `${ROUTE}/containers/json` && url.searchParams.get("all") === "0") {
			record.containerDiscoveryReads++;
			return void send(record.containerRows);
		}

		if (request.method === "POST" && path === `${ROUTE}/containers/create`) {
			await record.beforeCreate?.();
			const name = url.searchParams.get("name") ?? "";
			if ([...containers.values()].some((entry) => entry.name === name))
				return void send({ message: "name in use" }, 409);
			const id = createHash("sha256").update(`${name}:${record.creates}`).digest("hex");
			record.creates++;
			containers.set(id, { name, body, running: false });
			return void send(record.createLosesId ? {} : { Id: id }, 201);
		}
		const containerMatch = path.match(new RegExp(`^${ROUTE}/containers/([a-f0-9]{64})/(json|start|stop|exec)$`));
		if (containerMatch) {
			const [, id, action] = containerMatch as unknown as [string, string, string];
			if (request.method === "GET" && action === "json") {
				record.containerInspects++;
				if (record.containerInspectIssue === "proxy-404")
					return void send({ message: "environment not found" }, 404);
				if (record.containerInspectIssue === "unavailable") return void send({}, 503);
			}
			if (request.method === "POST" && action === "stop") record.stopCalls++;
			const entry = containers.get(id);
			if (!entry || record.engine !== "fixture-engine")
				return void send({ message: `No such container: ${id}` }, 404);
			if (request.method === "GET" && action === "json") {
				const inspected = dockerInspect(entry.body, id, entry.running);
				if (record.driftMemory) inspected.HostConfig.Memory = (inspected.HostConfig.Memory as number) / 2;
				return void send(inspected);
			}
			if (request.method === "POST" && action === "start") {
				if (record.startFails) return void send({ message: "cannot start" }, 500);
				containers.get(id)!.running = true;
				return void res.writeHead(204).end();
			}
			if (request.method === "POST" && action === "stop") {
				if (record.stopFails) return void send({ message: "cannot stop" }, 500);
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
			record.deleteCalls++;
			if (record.deleteFails) return void send({ message: "cannot delete" }, 500);
			if (record.deleteProxy404) return void send({ message: "proxy route not found" }, 404);
			const id = path.slice(`${ROUTE}/containers/`.length);
			if (!containers.delete(id)) return void send({ message: "no such container" }, 404);
			record.deletes++;
			return void res.writeHead(204).end();
		}
		if (request.method === "GET" && path === `${ROUTE}/containers/json`) {
			record.listReads++;
			if (record.role !== 1) return void send([]); // Portainer may hide otherwise matching containers.
			if (record.listStatus !== 200) return void send({}, record.listStatus);
			if (record.listMalformed) return void send([{}]);
			const { label } = JSON.parse(url.searchParams.get("filters") ?? "{}");
			const matches = [...containers.entries()]
				.map(([Id, entry]) => ({ Id, Labels: entry.body.Labels }))
				.filter(({ Labels }) =>
					(label as string[]).every((filter) => {
						const [key, value] = filter.split("=");
						return Labels[key!] === value;
					}),
				);
			return void send(matches);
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

it("requires administrator authority to confirm a recorded sandbox was removed outside Pi Roam", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-absence-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const p = plan();
	const record = {
		container: "a".repeat(64),
		workload: p.workload,
		ownerHash: p.ownerHash,
		host: { instance: fixture.record.instance, engine: fixture.record.engine, backend: fixture.record.backend },
	};
	const auth = { baseUrl: fixture.url, apiKey: KEY, allowInsecureTls: false, readOnly: false, allowDestructive: true };
	// The recorded ID is already absent. The loopback Engine replies with a Docker-style 404.
	const verifyGone = () => teardownSandbox(auth, ENV, record, AbortSignal.timeout(10_000));
	fixture.record.role = 2;
	await assert.rejects(verifyGone(), /requires a Portainer administrator API key/);
	fixture.record.role = 1;
	assert.equal(await verifyGone(), "gone");
	assert.equal(fixture.record.stopCalls, 0);
	assert.equal(fixture.record.deleteCalls, 0);
});

it("pulls only the reviewed pin and sends an exact bounded tar through verified Portainer HTTPS", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-stock-build-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const record = fixture.record;
	const auth = { baseUrl: fixture.url, apiKey: KEY, allowInsecureTls: false, readOnly: false, allowDestructive: true };
	const signal = AbortSignal.timeout(10_000);
	const host = await inspectBuildHost(auth, ENV, signal);
	const prepare = (beforeSend = async () => {}) =>
		prepareStockImage(auth, ENV, host, STOCK, RESOLVED, RECIPE_FIXTURE, signal, beforeSend);
	assert.equal(record.stock.pulls.length, 0);
	assert.equal(record.stock.builds.length, 0);
	await assert.rejects(
		prepare(async () => {
			throw new Error("revoked");
		}),
		/pull was refused/,
	);
	assert.equal(record.stock.pulls.length, 0);
	assert.equal(await prepare(), CHILD);
	assert.equal(record.stock.pulls.length, 1);
	assert.deepEqual(Object.fromEntries(record.stock.pulls[0]!.searchParams), {
		fromImage: RESOLVED.pinned,
		platform: "linux/amd64",
	});
	assert.equal(record.stock.builds.length, 1);
	const [build] = record.stock.builds;
	assert.equal(build!.type, "application/x-tar");
	assert.equal(build!.length, String(RECIPE_FIXTURE.tar.length));
	assert.deepEqual(build!.bytes, RECIPE_FIXTURE.tar);
	assert.deepEqual(Object.fromEntries(build!.url.searchParams), {
		version: "1",
		dockerfile: "Dockerfile",
		platform: "linux/amd64",
		networkmode: "none",
		pull: "0",
		rm: "1",
		forcerm: "1",
		nocache: "1",
	});
	assert.equal(record.creates, 0);
	assert.equal(record.deleteCalls, 0);

	let writes = 0;
	await assert.rejects(
		prepare(async () => {
			if (++writes === 2) throw new Error("source Edit revoked");
		}),
		/build was refused/,
	);
	assert.equal(record.stock.builds.length, 1);
	for (const Config of [{ OnBuild: ["RUN invalid"] }, { Volumes: { "/unsafe": {} } }]) {
		record.stock.base = { ...baseImage(), Config };
		await assert.rejects(prepare(), /ONBUILD instructions or volumes/);
		assert.equal(record.stock.builds.length, 1);
	}
	record.stock.base = baseImage();
	record.stock.afterPull = () => {
		record.architecture = "aarch64";
	};
	await assert.rejects(prepare(), /architecture changed/);
	assert.equal(record.stock.builds.length, 1);
	record.architecture = "x86_64";
	record.stock.afterPull = undefined;
	record.stock.buildResponse += '{"errorDetail":{"message":"never surface upstream diagnostics"}}\n';
	await assert.rejects(prepare(), /build was refused/);
	assert.equal(record.stock.builds.length, 2);
	record.stock.buildResponse = `${JSON.stringify({ aux: { ID: CHILD } })}\n`;
	record.stock.interrupt = true;
	await assert.rejects(prepare(), /build was refused or interrupted/);
	assert.equal(record.stock.builds.length, 3, "interrupted POST is not retried");
	record.stock.interrupt = false;
	record.stock.built = { ...builtImage(), Id: RESOLVED.baseId };
	await assert.rejects(prepare(), /expected fixed-recipe image/);
	assert.equal(record.stock.builds.length, 4);
	assert.equal(record.creates, 0);
});

it("refuses pull or build when permissions or confirmation expire while the saved-source dispatch waits", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-stock-dispatch-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const auth = { baseUrl: fixture.url, apiKey: KEY, allowInsecureTls: false, readOnly: false, allowDestructive: true };
	const host = await inspectBuildHost(auth, ENV, AbortSignal.timeout(10_000));
	for (const test of [
		{ label: "Edit revoked before pull", dispatch: 4, invalidate: "edit", pulls: 0 },
		{ label: "first write expired before pull", dispatch: 4, invalidate: "time", pulls: 0 },
		{ label: "Make revoked before build", dispatch: 12, invalidate: "make", pulls: 1 },
		{ label: "source parent changed before build", dispatch: 12, invalidate: "parent", pulls: 1 },
	]) {
		const gate = createSavedConnectionGate<string, string>(
			(a, b) => a === b,
			() => new Error("changed source"),
		);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let delayed: Promise<void> | undefined;
		let dispatches = 0;
		let writes = 0;
		let live = true;
		let expired = false;
		const pulls = fixture.record.stock.pulls.length;
		const builds = fixture.record.stock.builds.length;
		const prepared = gate.run(
			"source",
			AbortSignal.timeout(10_000),
			async () => "saved",
			async () => "saved",
			(_saved, guard) =>
				prepareStockImage(
					{
						...auth,
						dispatch: (start, beforeStart) => {
							if (++dispatches !== test.dispatch) return guard.dispatch(start, beforeStart);
							delayed = gate.edit("source", guard.signal, () => resume.promise);
							const waiting = guard.dispatch(start, beforeStart);
							entered.resolve();
							return waiting;
						},
					},
					ENV,
					host,
					STOCK,
					RESOLVED,
					RECIPE_FIXTURE,
					guard.signal,
					async () => {
						if (!live || (writes === 0 && expired)) throw new Error(test.label);
						writes++;
					},
				),
		);
		const rejection = assert.rejects(prepared, /Docker (pull|build) was refused/);
		await Promise.race([entered.promise, prepared]);
		assert.equal(fixture.record.stock.pulls.length - pulls, test.pulls);
		assert.equal(fixture.record.stock.builds.length - builds, 0);
		if (test.invalidate === "time") expired = true;
		else live = false;
		resume.resolve();
		await delayed;
		await rejection;
		assert.equal(fixture.record.stock.pulls.length - pulls, test.pulls, test.label);
		assert.equal(fixture.record.stock.builds.length - builds, 0, test.label);
		assert.equal(writes, test.pulls, test.label);
	}
});

it(
	"bounds guided discovery to a person's editable source and Make workspace and pins the listed host",
	{ timeout: 60_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-discover-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const options = { plugins: [plugin, builtInPlugin("environments")] };
			const h = await testHarness(server, options, ctx);
			try {
				const other = await testHarness(server, options, ctx);
				try {
					const by = await owner(server, ctx);
					const viewer = await person(server, { name: "Fixture viewer", in: [h.workspace], role: "viewer" }, ctx);
					const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
						server.host.root(call, ctx, { principal });
					const source = await run(by, async (c) => {
						const draft = await c.get(PortainerDraft, {});
						const space = await c.get(Workspace, { workspace: h.workspace });
						const { keyHandle } = await draft.stageKey({ secret: KEY }, c);
						return (
							await space.makeThing!(
								{
									kind: EndpointKind.name,
									name: "Fixture source",
									input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
								},
								c,
							)
						).thing as EndpointId;
					});
					const hosts = (principal: PiRoamPrincipal, workspace = h.workspace) =>
						run(principal, async (c) => (await c.get(MachineDiscovery, { workspace })).hosts({ source }, c));
					let choice = "a".repeat(64);
					let enginePin = "b".repeat(64);
					const bind = () =>
						run(by, async (c) =>
							(await c.get(MachineDiscovery, { workspace: h.workspace })).bind(
								{ source, environment: ENV, choice },
								c,
							),
						);
					const targets = (
						mode: "sandbox" | "enrol",
						environment = ENV,
						principal: PiRoamPrincipal = by,
						workspace = h.workspace,
					) =>
						run(principal, async (c) =>
							(await c.get(MachineDiscovery, { workspace })).targets(
								{ source, environment, mode, choice, enginePin },
								c,
							),
						);
					const worker = { kind: "worker", session: other.session } as const;
					await assert.rejects(hosts(worker));
					await assert.rejects(hosts(viewer));
					await assert.rejects(hosts(by, other.workspace));
					await assert.rejects(targets("enrol", ENV, viewer));
					await assert.rejects(targets("enrol", ENV, by, other.workspace));
					const checkStock = (principal: PiRoamPrincipal, workspace = h.workspace, reference = STOCK.reference) =>
						run(principal, async (c) =>
							(await c.get(SandboxPreparation, { workspace })).check(
								{
									source,
									environment: ENV,
									reference,
									hostPin: enginePin,
									verifiedHttp1: true,
								},
								c,
							),
						);
					await assert.rejects(checkStock(worker));
					await assert.rejects(checkStock(viewer));
					await assert.rejects(checkStock(by, other.workspace));
					await assert.rejects(checkStock(by, h.workspace, "private.invalid/base:test"), /recognised Docker Hub/);

					assert.equal(fixture.record.requests, 0);
					const listed = await hosts(by);
					const selected = listed.items[0];
					assert.ok(selected?.choice);
					assert.equal(selected.id, ENV);
					assert.equal(selected.name, "Fixture Docker");
					assert.match(selected.choice, /^[a-f0-9]{64}$/);
					choice = selected.choice;
					assert.match(listed.items[1]?.issue ?? "", /Portainer Agent/);
					assert.ok(!/secret\.invalid|engine\.invalid|TLSConfig/.test(JSON.stringify(listed)));
					await assert.rejects(targets("sandbox", ENV + 99));
					const beforeDrift = fixture.record.imageReads;
					fixture.record.backend = "tcp://replacement.invalid:2376";
					await assert.rejects(targets("sandbox"), /host changed.*Refresh Docker hosts/);
					assert.equal(fixture.record.imageReads, beforeDrift, "do not list images on a retargeted environment");
					fixture.record.backend = "tcp://engine.invalid:2376";
					await run(by, async (c) => {
						const saved = await c.get(EndpointKind.contract, { workspace: h.workspace, thing: source });
						await saved.setSafety!({ readOnly: true }, c);
						await saved.setSafety!({ readOnly: false }, c);
					});
					await assert.rejects(targets("sandbox"), /source or Docker host changed/);
					assert.equal(
						fixture.record.imageReads,
						beforeDrift,
						"an old choice cannot cross saved source revisions",
					);
					choice = (await hosts(by)).items[0]!.choice!;
					assert.notEqual(choice, selected.choice);
					enginePin = (await bind()).pin;
					fixture.record.imageRows = [
						{ Id: IMAGE_ID, RepoTags: ["fixtures/base:stable", "<none>:<none>"], Config: { Env: [KEY] } },
						{ Id: "sha256:truncated", RepoTags: ["not-selectable:latest"] },
					];
					const images = await targets("sandbox");
					assert.deepEqual(images.items, [{ id: IMAGE_ID, name: "fixtures/base:stable" }]);
					assert.match(images.pin, /^[a-f0-9]{64}$/);
					fixture.record.imageRows = Array.from({ length: 61 }, (_, n) => ({
						Id: `sha256:${n.toString(16).padStart(64, "0")}`,
						RepoTags: [`fixture:${n}`],
					}));
					const capped = await targets("sandbox");
					assert.equal(capped.items.length, 60);
					assert.equal(capped.limited, true);
					const prepared = {
						Id: "a".repeat(64),
						State: "running",
						Names: ["/prepared"],
						Labels: { [WORKLOAD_LABEL]: plan().workload, secret: KEY },
						NetworkSettings: { Networks: { none: {} } },
						Mounts: [],
					};
					fixture.record.containerRows = [
						prepared,
						{ ...prepared, Id: "b".repeat(64), State: "exited" },
						{ ...prepared, Id: "c".repeat(64), Labels: {} },
						{
							...prepared,
							Id: "d".repeat(64),
							Labels: { ...prepared.Labels, "com.docker.swarm.service.name": "worker" },
						},
						{ ...prepared, Id: "e".repeat(64), Mounts: [{ Type: "bind" }] },
					];
					assert.deepEqual((await targets("enrol")).items, [{ id: prepared.Id, name: "prepared" }]);
					const review = () =>
						run(by, async (c) =>
							(await c.get(SandboxDraft, { workspace: h.workspace })).review(
								{ ...request({ image: IMAGE_ID }), source, verifiedHttp1: true, discovery: images.pin },
								c,
							),
						);
					assert.ok((await review()).review);
					fixture.record.engine = "other-engine";
					await assert.rejects(review(), /changed/);
					const beforeReplacementInventory = fixture.record.containerDiscoveryReads;
					await assert.rejects(targets("enrol"), /Docker Engine changed.*Refresh Docker hosts/);
					assert.equal(
						fixture.record.containerDiscoveryReads,
						beforeReplacementInventory,
						"an Engine replacement at the same backend URL is refused before listing",
					);
					const refreshedChoice = (await hosts(by)).items[0]!.choice!;
					assert.equal(refreshedChoice, choice, "only the underlying Engine changed");
					enginePin = (await bind()).pin;
					assert.notEqual(enginePin, images.pin);
					assert.deepEqual((await targets("enrol")).items, [{ id: prepared.Id, name: "prepared" }]);
					fixture.record.engine = "fixture-engine";
					enginePin = (await bind()).pin;
					fixture.record.afterDiscoveryRead = () => {
						fixture.record.engine = "other-engine";
					};
					await assert.rejects(targets("sandbox"), /host changed/);
					assert.equal(fixture.record.creates + fixture.record.stopCalls + fixture.record.deleteCalls, 0);
				} finally {
					await other.close(ctx);
				}
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);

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
			const makeSource = (name: string) =>
				run(by, async (c) => {
					const stage = await c.get(PortainerDraft, {});
					const space = await c.get(Workspace, { workspace: h.workspace });
					const { keyHandle } = await stage.stageKey({ secret: KEY }, c);
					const { thing } = await space.makeThing!(
						{
							kind: EndpointKind.name,
							name,
							input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
						},
						c,
					);
					return thing as EndpointId;
				});
			const source = await makeSource("Fixture source");
			const replacement = await makeSource("Replacement source");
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

			const idle = { busy: false, removed: 0, kept: 0, blocked: 0, manual: 0 };
			const cleanup = () =>
				run(by, async (c) => (await c.get(SandboxDraft, { workspace: h.workspace })).cleanup({}, c));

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

			fixture.record.volumes = { "/var/lib/docker": {} };
			const layerVolume = await review(by, { docker: true, dockerConfirm: DOCKER_CONFIRM, storage: "layer" });
			assert.equal(layerVolume.review, "");
			assert.match(layerVolume.problems.join(" "), /Docker VOLUME/);
			const cappedVolume = await review(by, { docker: true, dockerConfirm: DOCKER_CONFIRM });
			assert.ok(cappedVolume.review, "the planned tmpfs covers this declared volume");
			fixture.record.volumes = {};

			// Portainer may retarget an environment without editing the saved Pi Roam source.
			for (const [field, other] of Object.entries({
				instance: "other-portainer",
				engine: "other-engine",
				backend: "tcp://other.invalid:2376",
			}) as Array<["instance" | "engine" | "backend", string]>) {
				const reviewed = await review(by);
				const previous = fixture.record[field];
				fixture.record[field] = other;
				await assert.rejects(make(by, reviewed.review, `Changed ${field}`), /changed/);
				fixture.record[field] = previous;
			}
			assert.equal(fixture.record.creates, 0);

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

			// A failed probe and rollback leave a running container with a recoverable ID.
			fixture.record.probeFails = true;
			fixture.record.stopFails = true;
			const failed = await review(by);
			await assert.rejects(make(by, failed.review, "Unfinished sandbox"), /cleanup is pending/);
			const [failedId, failedContainer] = [...fixture.record.containers][1]!;
			assert.ok(failedContainer.running);
			await assert.rejects(review(by), /already have 2 sandboxes/);
			fixture.record.probeFails = false;
			fixture.record.stopFails = false;
			fixture.record.deleteFails = true;
			assert.deepEqual(await cleanup(), { ...idle, kept: 1, blocked: 1 });
			assert.equal(fixture.record.containers.get(failedId)?.running, false);
			fixture.record.deleteFails = false;

			// On a different Docker Engine this ID would return 404. Do not query it there
			// or release the quota; restore the original engine and retry the recorded ID.
			fixture.record.engine = "other-engine";
			const beforeInspect = fixture.record.containerInspects;
			assert.deepEqual(await cleanup(), { ...idle, kept: 1, blocked: 1 });
			assert.equal(fixture.record.containerInspects, beforeInspect);
			fixture.record.engine = "fixture-engine";
			fixture.record.containerInspectIssue = "proxy-404";
			assert.deepEqual(
				await cleanup(),
				{ ...idle, kept: 1, blocked: 1 },
				"a proxy 404 cannot release the recorded ID",
			);
			assert.ok(fixture.record.containers.has(failedId));
			fixture.record.containerInspectIssue = null;
			fixture.record.deleteProxy404 = true;
			assert.deepEqual(
				await cleanup(),
				{ ...idle, kept: 1, blocked: 1 },
				"a DELETE 404 cannot release a still-present container",
			);
			assert.ok(fixture.record.containers.has(failedId));
			fixture.record.deleteProxy404 = false;
			const beforeRetry = fixture.record.deletes;
			assert.deepEqual(await cleanup(), { ...idle, removed: 1, kept: 1 });
			assert.equal(fixture.record.deletes, beforeRetry + 1);
			assert.equal(fixture.record.containers.has(failedId), false);

			// Docker support needs the confirm step, then provisions privileged with egress.
			await assert.rejects(review(by, { docker: true }), /privileged/);
			const dockerOptions = {
				docker: true,
				dockerConfirm: DOCKER_CONFIRM,
				network: "egress",
				storage: "tmpfs",
				preset: "large",
			};
			const dockerChecked = await review(by, dockerOptions);
			const aliasChecked = await review(by, { ...dockerOptions, source: replacement });
			assert.ok(aliasChecked.review, "a review alone does not reserve quota");
			assert.ok(dockerChecked.warnings.some((warning) => warning.includes("negates container isolation")));
			// Hold the winning Make inside Docker create, after its quota reservation but
			// before it has an immutable ID or becomes active. The alias must lose this race.
			const reachedCreate = Promise.withResolvers<void>();
			const resumeCreate = Promise.withResolvers<void>();
			fixture.record.beforeCreate = () => {
				fixture.record.beforeCreate = undefined;
				reachedCreate.resolve();
				return resumeCreate.promise;
			};
			const makingDocker = make(by, dockerChecked.review, "Sandbox docker");
			try {
				await Promise.race([
					reachedCreate.promise,
					makingDocker.then(() => assert.fail("Make did not reach create")),
				]);
				assert.equal(fixture.record.containers.size, 1, "the winning reservation has not created a container yet");
				await assert.rejects(
					make(by, aliasChecked.review, "Sandbox through alias"),
					/Docker Engine already has its quota/,
				);
			} finally {
				resumeCreate.resolve();
			}
			const dockerMachine = await makingDocker;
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

			// Expiry must stop and delete the still-running container, not just release quota.
			const [expiredId, expiredContainer] = [...fixture.record.containers][0]!;
			assert.ok(expiredContainer.running);
			const beforeExpiry = { stop: fixture.record.stopCalls, delete: fixture.record.deleteCalls };
			mock.timers.enable({ apis: ["Date"], now: Date.now() });
			try {
				mock.timers.tick(16 * 60_000);
				assert.deepEqual(await cleanup(), { ...idle, removed: 1 });
			} finally {
				mock.timers.reset();
			}
			assert.equal(fixture.record.stopCalls, beforeExpiry.stop + 1);
			assert.equal(fixture.record.deleteCalls, beforeExpiry.delete + 1);
			assert.equal(fixture.record.containers.has(expiredId), false);
			assert.ok(dockerMachine);

			// A successful create without a valid ID must never let a label match acquire
			// deletion authority. Simulate a foreign container with the exact same labels/name.
			fixture.record.createLosesId = true;
			const uncertain = await review(by);
			await assert.rejects(make(by, uncertain.review, "Lost create response"), /cleanup is pending/);
			const [lostId, sameLabels] = [...fixture.record.containers][0]!;
			assert.equal(sameLabels.running, false, "Docker did not start a container without recording its ID");
			fixture.record.containers.delete(lostId);
			const foreignId = "e".repeat(64);
			fixture.record.containers.set(foreignId, sameLabels);
			const beforeDelete = fixture.record.deletes;
			mock.timers.enable({ apis: ["Date"], now: Date.now() });
			try {
				mock.timers.tick(16 * 60_000);
				fixture.record.listStatus = 503;
				assert.deepEqual(await cleanup(), { ...idle, blocked: 1 });
				fixture.record.listStatus = 200;
				fixture.record.listMalformed = true;
				assert.deepEqual(await cleanup(), { ...idle, blocked: 1 });
				fixture.record.listMalformed = false;
				fixture.record.role = 2;
				const listsBefore = fixture.record.listReads;
				assert.deepEqual(await cleanup(), { ...idle, blocked: 1 });
				assert.equal(
					fixture.record.listReads,
					listsBefore,
					"ordinary cleanup cannot rely on permission-filtered inventory",
				);
				fixture.record.role = 1;
				assert.deepEqual(await cleanup(), { ...idle, blocked: 1, manual: 1 });
				assert.ok(fixture.record.containers.has(foreignId));
				assert.equal(fixture.record.deletes, beforeDelete);
			} finally {
				mock.timers.reset();
			}

			// Simulate the original source being deleted, including its credentials. The
			// replacement has a new Thing ID but can prove absence on the same Docker host.
			fixture.record.createLosesId = false;
			const last = await review(by);
			await make(by, last.review, "Sandbox with missing source");
			const knownId = [...fixture.record.containers.keys()].find((id) => id !== foreignId)!;
			const reconcile = (principal: PiRoamPrincipal = by, environment = ENV, chosen = replacement) =>
				run(principal, async (c) =>
					(await c.get(SandboxDraft, { workspace: h.workspace })).reconcile({ source: chosen, environment }, c),
				);
			const noRecords = idle;
			const blocked = { ...noRecords, blocked: 2 };
			const calls = fixture.record.requests;
			await assert.rejects(reconcile(viewer));
			await assert.rejects(reconcile({ kind: "worker", session: h.session } as PiRoamPrincipal));
			assert.deepEqual(await reconcile(), noRecords, "reconciliation cannot bypass a still-present original source");
			assert.equal(fixture.record.requests, calls);
			await things.remove({ thing: source, workspace: h.workspace }, ctx);
			assert.deepEqual(await reconcile(by, ENV + 1), noRecords);
			await assert.rejects(review(by, { source: replacement }), /already have 2 sandboxes/);

			const mutations = () => ({ stop: fixture.record.stopCalls, delete: fixture.record.deleteCalls });
			const beforeReconciliation = mutations();
			mock.timers.enable({ apis: ["Date"], now: Date.now() });
			try {
				mock.timers.tick(16 * 60_000);
				fixture.record.engine = "other-engine";
				const reads = { containers: fixture.record.containerInspects, lists: fixture.record.listReads };
				assert.deepEqual(await reconcile(), blocked);
				assert.equal(fixture.record.containerInspects, reads.containers);
				assert.equal(fixture.record.listReads, reads.lists);
				fixture.record.engine = "fixture-engine";

				fixture.record.role = 2;
				assert.deepEqual(await reconcile(), blocked, "non-admin API access cannot prove absence");
				assert.equal(fixture.record.containerInspects, reads.containers);
				assert.equal(fixture.record.listReads, reads.lists, "must not trust a filtered list");
				fixture.record.role = 1;

				const reachedAdmin = Promise.withResolvers<void>();
				const resumeSweep = Promise.withResolvers<void>();
				fixture.record.beforeAdmin = () => {
					fixture.record.beforeAdmin = undefined;
					reachedAdmin.resolve();
					return resumeSweep.promise;
				};
				const firstSweep = reconcile();
				try {
					await Promise.race([
						reachedAdmin.promise,
						firstSweep.then(() => assert.fail("sweep did not reach admin check")),
					]);
					assert.deepEqual(await reconcile(), { ...idle, busy: true });
				} finally {
					resumeSweep.resolve();
				}
				assert.deepEqual(await firstSweep, { ...blocked, manual: 2 });
				assert.ok(fixture.record.containers.get(knownId)?.running);
				assert.ok(fixture.record.containers.has(foreignId));
				assert.deepEqual(mutations(), beforeReconciliation);

				// Only an operator, outside this read-only action, removes these containers.
				fixture.record.containers.delete(knownId);
				fixture.record.containers.delete(foreignId);
				fixture.record.listStatus = 503;
				fixture.record.containerInspectIssue = "proxy-404";
				assert.deepEqual(await reconcile(), blocked, "a proxy 404 or failed listing cannot release quota");
				fixture.record.containerInspectIssue = "unavailable";
				assert.deepEqual(await reconcile(), blocked);
				await assert.rejects(review(by, { source: replacement }), /already have 2 sandboxes/);

				fixture.record.listStatus = 200;
				fixture.record.containerInspectIssue = null;
				assert.deepEqual(await reconcile(), { ...noRecords, removed: 2 });
				assert.deepEqual(mutations(), beforeReconciliation);
				assert.ok((await review(by, { source: replacement })).review);
			} finally {
				mock.timers.reset();
			}
		} finally {
			await h.close(ctx).catch(() => undefined);
		}
	} finally {
		await server.close(ctx).catch(() => undefined);
	}
});
