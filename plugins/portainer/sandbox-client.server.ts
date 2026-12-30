// Docker operations for provisioned sandboxes, through the same verified Portainer route as
// container Machine enrolment. Every route and body is spelled here; the API key stays on the
// server and upstream response bodies never surface in errors, state or logs.

import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest } from "./machine-client.server.ts";
import {
	endpointProblems,
	field,
	fullId,
	inspectContainer,
	inspectEngine,
	portainerInstance,
	refused,
} from "./machine-policy.ts";
import { dockerRoute } from "./machine-wire.server.ts";
import {
	imageProblems,
	mayDeleteSandbox,
	piEnvProbeArgs,
	SANDBOX_LABEL,
	SANDBOX_OWNER_LABEL,
	type SandboxPlan,
	sandboxCreateBody,
	storageWarnings,
} from "./sandbox-policy.ts";

export interface SandboxPreflight {
	instance: string;
	engine: string;
	imageId: string;
	problems: string[];
	warnings: string[];
}

const OP_MS = 20000;

/** Read-only checks before anything is created: deployment, engine and image, with fixes. */
export async function preflightSandbox(
	auth: PortainerAuthConfig,
	environment: number,
	image: string,
	storage: "tmpfs" | "layer",
	signal: AbortSignal,
): Promise<SandboxPreflight> {
	const route = dockerRoute(environment);
	const problems: string[] = [];
	const warnings: string[] = [];
	let instance = "";
	let engine = "";
	let imageId = "";

	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200)
		problems.push("Portainer did not answer its status check. Check the saved connection and API key.");
	else {
		try {
			instance = portainerInstance(status.value);
		} catch {
			problems.push("Portainer did not identify itself. Check the saved connection points at Portainer's API.");
		}
	}

	const endpoint = await dockerRequest(auth, signal, `/endpoints/${environment}`);
	if (endpoint.status !== 200)
		problems.push(
			`Portainer has no environment ${environment} visible to this API key. Check the environment ID in Portainer and the key's access.`,
		);
	else problems.push(...endpointProblems(endpoint.value, environment));

	const info = await dockerRequest(auth, signal, `${route}/info`);
	let architecture: unknown;
	if (info.status !== 200)
		problems.push("The Docker host did not answer through Portainer. Check the environment is online.");
	else {
		try {
			engine = inspectEngine(info.value);
		} catch {
			problems.push("The Docker host is not a Linux Docker Engine.");
		}
		const record = field(info.value);
		architecture = record.Architecture;
		warnings.push(...storageWarnings(record.Driver, storage));
		if (typeof record.NCPU === "number" && record.NCPU < 1) problems.push("The Docker host reports no CPUs.");
	}

	const inspected = await dockerRequest(auth, signal, `${route}/images/${image}/json`);
	if (inspected.status === 404)
		problems.push(
			`Image ${image} is not on this Docker host. Pi Roam never pulls images for a sandbox: pull or build the owner-reviewed image in Portainer first, then review again. The image must contain pi-env at /usr/local/libexec/pi-env and a sleep command.`,
		);
	else if (inspected.status !== 200)
		problems.push("Portainer could not inspect the image. Check the reference and the API key's access.");
	else {
		problems.push(...imageProblems(inspected.value, architecture));
		const id = field(inspected.value).Id;
		if (typeof id === "string") imageId = id;
	}

	return { instance, engine, imageId, problems, warnings };
}

async function probePiEnv(
	auth: PortainerAuthConfig,
	environment: number,
	container: string,
	user: string,
	signal: AbortSignal,
): Promise<void> {
	const route = dockerRoute(environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${container}/exec`,
		"POST",
		piEnvProbeArgs(user),
		OP_MS,
	);
	if (created.status !== 201) throw refused("the sandbox image could not run pi-env");
	const exec = fullId(field(created.value).Id);
	const started = await dockerRequest(
		auth,
		signal,
		`${route}/exec/${exec}/start`,
		"POST",
		{ Detach: true, Tty: false },
		OP_MS,
	);
	if (started.status !== 200 && started.status !== 204) throw refused("the sandbox image could not run pi-env");
	for (let attempt = 0; attempt < 20; attempt++) {
		const inspected = await dockerRequest(auth, signal, `${route}/exec/${exec}/json`);
		if (inspected.status !== 200) throw refused("the sandbox image could not run pi-env");
		const result = field(inspected.value);
		if (result.Running === false) {
			if (result.ExitCode === 0 && result.ContainerID === container) return;
			throw refused(
				"the sandbox image does not provide a working pi-env at /usr/local/libexec/pi-env for the sandbox account. Build the image with the upstream Linux pi-env binary there, root-owned and executable by the sandbox user.",
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
		signal.throwIfAborted();
	}
	throw refused("pi-env in the sandbox image did not answer");
}

/**
 * Creates, starts and verifies the sandbox container. Any failure after create removes the
 * container again (identity-bound), so a refused sandbox leaves nothing running or stored.
 */
export async function provisionSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	imageId: string,
	signal: AbortSignal,
): Promise<{ container: string; started: string; created: string }> {
	const route = dockerRoute(plan.request.environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/create?name=${encodeURIComponent(plan.name)}`,
		"POST",
		sandboxCreateBody(plan, imageId),
		OP_MS,
	);
	if (created.status === 409)
		throw refused(
			`a container named ${plan.name} already exists on this Docker host. Pi Roam never adopts or deletes a container it did not create; remove it in Portainer if it is yours, then review again.`,
		);
	if (created.status !== 201) {
		if (plan.request.storage === "layer" && (created.status === 400 || created.status === 500))
			throw refused(
				"Docker refused the sandbox, most likely because this host cannot cap the writable layer with storage_opt (overlay2 needs xfs with pquota). Nothing was created. Choose tmpfs storage, or set up quota support on the Docker host.",
			);
		throw refused(`Docker refused to create the sandbox (HTTP ${created.status}). Nothing was created.`);
	}
	const container = fullId(field(created.value).Id);
	try {
		const started = await dockerRequest(
			auth,
			signal,
			`${route}/containers/${container}/start`,
			"POST",
			undefined,
			OP_MS,
		);
		if (started.status !== 204 && started.status !== 304)
			throw refused(
				"the sandbox container did not start. Check the image provides a sleep command and, for Docker support, an entrypoint that starts the inner Docker daemon.",
			);
		const inspected = await dockerRequest(auth, signal, `${route}/containers/${container}/json`);
		if (inspected.status !== 200) throw refused("the sandbox container could not be inspected after starting");
		// Verify desired against applied: identity, labels, network, privileges, storage and
		// every resource limit must match the reviewed plan exactly, or the sandbox is removed.
		const verified = inspectContainer(inspected.value, container, plan.profile);
		if (verified.workload !== plan.workload || verified.image !== imageId || verified.user !== plan.request.user)
			throw refused("the created sandbox does not match the reviewed plan");
		await probePiEnv(auth, plan.request.environment, container, plan.request.user, signal);
		const again = await dockerRequest(auth, signal, `${route}/containers/${container}/json`);
		if (again.status !== 200) throw refused("the sandbox container stopped during setup");
		const settled = inspectContainer(again.value, container, plan.profile);
		return { container, started: settled.started, created: settled.created };
	} catch (error) {
		await teardownSandbox(
			auth,
			plan.request.environment,
			{ container, workload: plan.workload, ownerHash: plan.ownerHash },
			AbortSignal.timeout(OP_MS),
		).catch(() => undefined);
		throw error;
	}
}

/**
 * Stops and deletes one sandbox container, only when the inspected container is exactly the
 * recorded one (immutable ID plus workload and owner labels). A foreign container, even with
 * copied labels or the same name, is refused and left alone.
 */
export async function teardownSandbox(
	auth: PortainerAuthConfig,
	environment: number,
	record: { container: string; workload: string; ownerHash: string },
	signal: AbortSignal,
): Promise<"removed" | "gone"> {
	const route = dockerRoute(environment);
	const id = fullId(record.container);
	const inspected = await dockerRequest(auth, signal, `${route}/containers/${id}/json`);
	if (inspected.status === 404) return "gone";
	if (inspected.status !== 200)
		throw refused(`the sandbox container could not be inspected (HTTP ${inspected.status})`);
	if (!mayDeleteSandbox(inspected.value, record))
		throw refused(
			"the container with the recorded ID is not the sandbox Pi Roam created (workload or owner label mismatch), so it was left alone. Remove it in Portainer if it is yours.",
		);
	const stopped = await dockerRequest(auth, signal, `${route}/containers/${id}/stop?t=5`, "POST", undefined, OP_MS);
	if (stopped.status !== 204 && stopped.status !== 304 && stopped.status !== 404)
		throw refused(`the sandbox container could not be stopped (HTTP ${stopped.status})`);
	const removed = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${id}?force=1&v=1`,
		"DELETE",
		undefined,
		OP_MS,
	);
	if (removed.status === 404) return "gone";
	if (removed.status !== 204) throw refused(`the sandbox container could not be deleted (HTTP ${removed.status})`);
	return "removed";
}

/** Labelled sandbox containers on one environment, for orphan reporting. Never deletes. */
export async function listSandboxContainers(
	auth: PortainerAuthConfig,
	environment: number,
	ownerHash: string,
	signal: AbortSignal,
): Promise<Array<{ id: string; workload: string; expires: string }>> {
	const route = dockerRoute(environment);
	const filters = encodeURIComponent(
		JSON.stringify({ label: [`${SANDBOX_LABEL}=1`, `${SANDBOX_OWNER_LABEL}=${ownerHash}`] }),
	);
	const listed = await dockerRequest(auth, signal, `${route}/containers/json?all=1&filters=${filters}`);
	if (listed.status !== 200 || !Array.isArray(listed.value)) return [];
	return listed.value.flatMap((entry) => {
		if (entry === null || typeof entry !== "object") return [];
		const record = entry as Record<string, unknown>;
		const labels = (record.Labels ?? {}) as Record<string, unknown>;
		return typeof record.Id === "string"
			? [
					{
						id: record.Id,
						workload: typeof labels["dev.pi-roam.workload"] === "string" ? labels["dev.pi-roam.workload"] : "",
						expires:
							typeof labels["dev.pi-roam.sandbox.expires"] === "string"
								? labels["dev.pi-roam.sandbox.expires"]
								: "",
					},
				]
			: [];
	});
}
