import { sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest, inspectMachineHost } from "./machine-client.server.ts";
import { field, refused } from "./machine-policy.ts";
import { dockerRoute, verifiedBase } from "./machine-wire.server.ts";
import { SANDBOX_HOME } from "./sandbox-policy.ts";
import { BUILD_USER, type stockRecipe } from "./sandbox-recipe.server.ts";
import { type DockerArch, digest, type resolveStockImage, type StockTemplate } from "./sandbox-registry.server.ts";

export const PREPARE_MS = 180_000;
const MAX_STREAM = 2 * 1024 * 1024;
const MAX_LINE = 64 * 1024;

export type BuildHost = Awaited<ReturnType<typeof inspectBuildHost>>;
export type ResolvedImage = Awaited<ReturnType<typeof resolveStockImage>>;

export function dockerArchitecture(value: unknown): DockerArch {
	if (value === "x86_64" || value === "amd64") return "amd64";
	if (value === "aarch64" || value === "arm64") return "arm64";
	throw refused("this Docker Engine does not report a supported Linux architecture");
}

export async function inspectBuildHost(auth: PortainerAuthConfig, environment: number, signal: AbortSignal) {
	const { instance, backend, engine, architecture } = await inspectMachineHost(auth, environment, signal);
	return { instance, backend, engine, architecture: dockerArchitecture(architecture) };
}

export function sameBuildHost(a: BuildHost, b: BuildHost) {
	return (
		a.instance === b.instance && a.backend === b.backend && a.engine === b.engine && a.architecture === b.architecture
	);
}

/** Never report registry errors, build logs, or untrusted progress as the result. */
export function readProgress(bytes: Buffer, kind: "pull" | "build"): string | undefined {
	const invalid = () => refused(`Docker returned incomplete or invalid ${kind} progress`);
	if (bytes.length > MAX_STREAM || bytes.at(-1) !== 10) throw invalid();
	let id: string | undefined;
	let status = false;
	for (let start = 0; start < bytes.length; ) {
		const end = bytes.indexOf(10, start);
		if (end < 0 || end - start > MAX_LINE) throw invalid();
		const line = bytes.subarray(start, end);
		start = end + 1;
		if (!line.length || (line.length === 1 && line[0] === 13)) continue;
		let record: Record<string, unknown>;
		try {
			record = field(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)));
		} catch {
			throw invalid();
		}
		if (Object.hasOwn(record, "error") || Object.hasOwn(record, "errorDetail"))
			throw refused(`Docker reported an error during ${kind}`);
		if (
			typeof record.status === "string" &&
			/^Status: (Downloaded newer image|Image is up to date) for .+/.test(record.status)
		)
			status = true;
		if (kind === "build" && Object.hasOwn(record, "aux")) {
			const next = digest(field(record.aux).ID);
			if (id !== undefined && id !== next) throw invalid();
			id = next;
		}
	}
	if ((kind === "build" && !id) || (kind === "pull" && !status)) throw invalid();
	return id;
}

async function mutation(
	auth: PortainerAuthConfig,
	path: string,
	signal: AbortSignal,
	kind: "pull" | "build",
	beforeSend: () => Promise<void>,
	body?: Uint8Array,
) {
	const url = `${verifiedBase(auth)}${path}`;
	const dispatch = () => {
		signal.throwIfAborted();
		return sendNodeHttp(
			{
				url,
				method: "POST",
				headers: {
					"X-API-Key": auth.apiKey.trim(),
					Accept: "application/json",
					...(body ? { "Content-Type": "application/x-tar" } : {}),
				},
				body,
				allowInsecureTls: false,
				timeoutMs: PREPARE_MS,
				signal,
			},
			{
				accepts: (status) => status === 200,
				maxBytes: MAX_STREAM,
				tooLarge: () => refused(`Docker ${kind} progress exceeded its limit`),
				timedOut: () => refused(`Docker ${kind} did not finish in time`),
			},
		);
	};
	try {
		// Check live permissions and confirmation freshness after waiting for the saved-source queue.
		const direct = async () => {
			await beforeSend();
			return dispatch();
		};
		const { status, bytes } = await (auth.dispatch ? auth.dispatch(dispatch, beforeSend) : direct());
		if (status !== 200) throw refused(`the verified Portainer route refused Docker ${kind} (HTTP ${status})`);
		return readProgress(bytes, kind);
	} catch {
		throw refused(
			`Docker ${kind} was refused or interrupted. Inspect this host before trying again; images or build data may remain`,
		);
	}
}

function emptyList(value: unknown) {
	return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function imageConfig(image: Record<string, unknown>) {
	const config = field(image.Config);
	if (
		!emptyList(config.OnBuild) ||
		(!emptyList(config.Volumes) && (Array.isArray(config.Volumes) || Object.keys(field(config.Volumes)).length))
	)
		throw refused("the stock image declares ONBUILD instructions or volumes; automatic preparation was stopped");
	return config;
}

function layersOf(image: Record<string, unknown>) {
	const fs = field(image.RootFS);
	if (fs.Type !== "layers" || !Array.isArray(fs.Layers) || fs.Layers.length === 0 || fs.Layers.length > 128)
		throw refused("Docker did not identify the image's root filesystem layers");
	return fs.Layers.map(digest);
}

export function reviewedBase(value: unknown, stock: StockTemplate, resolved: ResolvedImage, arch: DockerArch) {
	const image = field(value);
	const paths = new Set([
		stock.repository,
		stock.path,
		...(stock.path.startsWith("library/") ? [stock.path.slice(8)] : []),
	]);
	const expected = new Set(Array.from(paths, (path) => `${path}@${resolved.manifestDigest}`));
	if (
		image.Id !== resolved.baseId ||
		image.Os !== "linux" ||
		image.Architecture !== arch ||
		(image.Variant !== undefined && image.Variant !== "" && !(arch === "arm64" && image.Variant === "v8")) ||
		!Array.isArray(image.RepoDigests) ||
		!image.RepoDigests.some((value) => typeof value === "string" && expected.has(value))
	)
		throw refused("the pulled image did not match the reviewed Docker Hub digest, config ID and Linux platform");
	imageConfig(image);
	return layersOf(image);
}

export function verifiedPreparedImage(
	value: unknown,
	imageId: string,
	arch: DockerArch,
	baseLayers: string[],
	recipe: ReturnType<typeof stockRecipe>,
) {
	const image = field(value);
	const config = imageConfig(image);
	const label = field(config.Labels);
	const layers = layersOf(image);
	const health = field(config.Healthcheck);
	if (
		image.Id !== imageId ||
		image.Os !== "linux" ||
		image.Architecture !== arch ||
		layers.length <= baseLayers.length ||
		baseLayers.some((entry, i) => entry !== layers[i]) ||
		Object.entries(recipe.labels).some(([key, value]) => label[key] !== value) ||
		config.User !== BUILD_USER ||
		config.WorkingDir !== SANDBOX_HOME ||
		!emptyList(config.Entrypoint) ||
		!Array.isArray(health.Test) ||
		health.Test.length !== 1 ||
		health.Test[0] !== "NONE" ||
		!Array.isArray(config.Env) ||
		config.Env.filter((env) => typeof env === "string" && env.startsWith("HOME=")).join() !==
			`HOME=${SANDBOX_HOME}` ||
		!Array.isArray(config.Cmd) ||
		config.Cmd.length !== 2 ||
		config.Cmd[0] !== "sleep" ||
		config.Cmd[1] !== "infinity"
	)
		throw refused("Docker did not return the expected fixed-recipe image config and layers");
	return imageId;
}

/** Exact routes, no retries, tags, deletion, registry auth, build args, or user-supplied context. */
export async function prepareStockImage(
	auth: PortainerAuthConfig,
	environment: number,
	host: BuildHost,
	stock: StockTemplate,
	resolved: ResolvedImage,
	recipe: ReturnType<typeof stockRecipe>,
	signal: AbortSignal,
	beforeSend: () => Promise<void>,
) {
	const route = dockerRoute(environment);
	const platform = `linux/${host.architecture}`;
	const checkedHost = async () => {
		if (!sameBuildHost(host, await inspectBuildHost(auth, environment, signal)))
			throw refused("the reviewed Portainer instance, Docker environment, Engine or architecture changed");
	};
	const inspect = async (id: string) => {
		const { status, value } = await dockerRequest(auth, signal, `${route}/images/${id}/json`);
		if (status !== 200) throw refused("the reviewed image could not be inspected on the Docker host");
		return value;
	};
	await checkedHost();
	const pull = new URLSearchParams({ fromImage: resolved.pinned, platform });
	await mutation(auth, `${route}/images/create?${pull}`, signal, "pull", beforeSend);
	await checkedHost();
	const baseLayers = reviewedBase(await inspect(resolved.pinned), stock, resolved, host.architecture);
	await checkedHost();
	const build = new URLSearchParams({
		version: "1",
		dockerfile: "Dockerfile",
		platform,
		networkmode: "none",
		pull: "0",
		rm: "1",
		forcerm: "1",
		nocache: "1",
	});
	const built = digest(await mutation(auth, `${route}/build?${build}`, signal, "build", beforeSend, recipe.tar));
	await checkedHost();
	const output = verifiedPreparedImage(await inspect(built), built, host.architecture, baseLayers, recipe);
	await checkedHost();
	return output;
}
