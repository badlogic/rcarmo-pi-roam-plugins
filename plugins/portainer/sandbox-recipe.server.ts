import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { piEnvDaemons } from "@earendil-works/pi-roam/v1/server";
import { field, PI_ENV, refused } from "./machine-policy.ts";
import { PI_ENV_LICENSE, PI_ENV_NOTICES, PI_ENV_NOTICES_RELEASE } from "./sandbox-daemon-notices.ts";
import { SANDBOX_HOME } from "./sandbox-policy.ts";
import { type DockerArch, digest, digestOf } from "./sandbox-registry.server.ts";
import { stockTemplate } from "./sandbox-templates.ts";

export const RECIPE = "stock-v1";
export const RECIPE_LABEL = "dev.pi-roam.sandbox.recipe";
export const BASE_LABEL = "dev.pi-roam.sandbox.base";
export const DAEMON_LABEL = "dev.pi-roam.sandbox.daemon";
export const BUILD_USER = "1000:1000";
export const MAX_DAEMON = 16 * 1024 * 1024;

// x64 upstream is static PIE: relocation metadata is allowed, but not a loader,
// shared-library declarations or other dynamic loading directives.
const PIE_TAGS = new Set([
	3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 21, 25, 26, 27, 28, 30, 0x6ffffef5, 0x6ffffff9, 0x6ffffffb,
]);
function isStaticPie(bytes: Buffer, offset: bigint, size: bigint) {
	if (size < 16n || size % 16n !== 0n || size > 4096n || offset + size > bytes.length) return false;
	let pie = false;
	for (let at = Number(offset); at < Number(offset + size); at += 16) {
		const tag = Number(bytes.readBigUInt64LE(at));
		if (tag === 0) return pie;
		if (!PIE_TAGS.has(tag)) return false;
		if (tag === 0x6ffffffb && bytes.readBigUInt64LE(at + 8) & 0x08000000n) pie = true;
	}
	return false;
}

export function validateDaemon(bytes: Buffer, arch: DockerArch) {
	const unsafe = () =>
		refused("the installed pi-env is not a bounded static executable for the selected Linux architecture");
	if (
		bytes.length < 120 ||
		bytes.length > MAX_DAEMON ||
		bytes.readUInt32BE(0) !== 0x7f454c46 ||
		bytes[4] !== 2 ||
		bytes[5] !== 1 ||
		bytes[6] !== 1 ||
		(bytes[7] !== 0 && bytes[7] !== 3) ||
		(bytes.readUInt16LE(16) !== 2 && bytes.readUInt16LE(16) !== 3) ||
		bytes.readUInt16LE(18) !== (arch === "amd64" ? 62 : 183) ||
		bytes.readUInt32LE(20) !== 1 ||
		bytes.readUInt16LE(52) !== 64 ||
		bytes.readUInt16LE(54) !== 56
	)
		throw unsafe();
	const offset = Number(bytes.readBigUInt64LE(32));
	const count = bytes.readUInt16LE(56);
	const entry = bytes.readBigUInt64LE(24);
	if (count < 1 || count > 64 || offset < 64 || offset + count * 56 > bytes.length) throw unsafe();
	let executable = false;
	let pie = false;
	const needsPie = bytes.readUInt16LE(16) === 3;
	for (let at = offset; at < offset + count * 56; at += 56) {
		const type = bytes.readUInt32LE(at);
		if (type === 3) throw unsafe(); // PT_INTERP
		const file = bytes.readBigUInt64LE(at + 8);
		const addr = bytes.readBigUInt64LE(at + 16);
		const size = bytes.readBigUInt64LE(at + 32);
		if (type === 2) {
			// PT_DYNAMIC
			if (!needsPie || pie || !isStaticPie(bytes, file, size)) throw unsafe();
			pie = true;
		}
		if (type !== 1) continue;
		if (file + size > bytes.length || size > bytes.readBigUInt64LE(at + 40)) throw unsafe();
		if (bytes.readUInt32LE(at + 4) & 1 && entry >= addr && entry < addr + size) executable = true;
	}
	if (!executable || needsPie !== pie) throw unsafe();
	return digestOf(bytes);
}

// Reviewed npm release bytes, matching tools/hydra/release.mjs's daemonPin.
// A build with the same package version and ELF format is not necessarily the same executable.
const DAEMON_PINS: Readonly<Record<DockerArch, string>> = {
	amd64: "sha256:0a39d50ad7ce1e39bbece011bc144bd0f326f8aa1f53731351ea10fc7a4c9e58",
	arm64: "sha256:32c1ddc5e32748e834922575fbf2abb777dcc2ae01a2e4c5f687df53c4a48214",
};

export function approveStockDaemon(bytes: Buffer, arch: DockerArch) {
	if (validateDaemon(bytes, arch) !== DAEMON_PINS[arch])
		throw refused(
			`installed Linux pi-env is not the approved ${PI_ENV_NOTICES_RELEASE} release for this architecture`,
		);
	return bytes;
}

async function readPackagedFile(path: string, maximum: number, signal: AbortSignal) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stats = await file.stat();
		if (!stats.isFile() || stats.size < 1 || stats.size > maximum) throw new Error("Unusable package file");
		const bytes = Buffer.alloc(stats.size);
		for (let at = 0; at < bytes.length; ) {
			signal.throwIfAborted();
			const { bytesRead } = await file.read(bytes, at, Math.min(256 * 1024, bytes.length - at), at);
			if (!bytesRead) throw new Error("Incomplete package file");
			at += bytesRead;
		}
		const after = await file.stat();
		if (after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs)
			throw new Error("Package file changed");
		return bytes;
	} finally {
		await file.close();
	}
}

/** Read through the packaged daemon selected by the SDK. No checkout or environment overrides. */
export async function readStockDaemon(arch: DockerArch, signal: AbortSignal) {
	const unavailable = () =>
		refused(
			"this Pi Roam installation has no supported packaged Linux pi-env and matching notices for the selected host",
		);
	if (process.env.PI_ROAM_PI_ENV_DAEMONS !== undefined) throw unavailable();
	const system = arch === "amd64" ? "x64" : "arm64";
	let bytes: Buffer;
	try {
		const path = piEnvDaemons().for({ platform: "linux", arch: system });
		if (!path || basename(path) !== "pi-env" || basename(dirname(path)) !== `pi-env-linux-${system}`)
			throw unavailable();
		const bin = dirname(dirname(path));
		if (basename(bin) !== "bin") throw unavailable();
		const pkg = dirname(bin);
		const metadata = field(
			JSON.parse((await readPackagedFile(join(pkg, "package.json"), 16 * 1024, signal)).toString("utf8")),
		);
		if (
			metadata.name !== "@earendil-works/pi-env" ||
			metadata.license !== "MIT" ||
			metadata.version !== PI_ENV_NOTICES_RELEASE
		)
			throw unavailable();
		const notices = await readPackagedFile(join(pkg, "THIRD_PARTY_NOTICES.md"), 64 * 1024, signal);
		if (!notices.equals(Buffer.from(PI_ENV_NOTICES))) throw unavailable();
		bytes = await readPackagedFile(path, MAX_DAEMON, signal);
	} catch {
		throw unavailable();
	}
	return approveStockDaemon(bytes, arch);
}

function entry(path: string, mode: number, bytes: Buffer, directory = false) {
	const header = Buffer.alloc(512);
	const octal = (value: number, at: number, width: number) =>
		header.write(value.toString(8).padStart(width - 1, "0"), at);
	header.write(path, 0, "ascii");
	octal(mode, 100, 8);
	octal(0, 108, 8);
	octal(0, 116, 8);
	octal(bytes.length, 124, 12);
	octal(0, 136, 12);
	header.fill(32, 148, 156);
	header.write(directory ? "5" : "0", 156);
	header.write("ustar\0" + "00", 257);
	octal(
		header.reduce((sum, byte) => sum + byte, 0),
		148,
		7,
	);
	return [header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
}

export function stockRecipe(pinned: string, arch: DockerArch, executable: Buffer) {
	const stock = stockTemplate(pinned);
	if (!stock || pinned !== `${stock.repository}@${digest(stock.selector)}`)
		throw refused("the build requires a recognised stock repository pinned by digest");
	const daemon = validateDaemon(executable, arch);
	const labels = { [RECIPE_LABEL]: RECIPE, [BASE_LABEL]: stock.selector, [DAEMON_LABEL]: daemon };
	// No RUN or ADD. The empty sandbox directory is copied from the context with a numeric owner;
	// the normal restricted sandbox start/probe remains the check of actual runtime compatibility.
	const dockerfile = [
		`FROM ${pinned}`,
		`COPY --chown=0:0 pi-env ${PI_ENV}`,
		"COPY --chown=0:0 LICENSE THIRD_PARTY_NOTICES.md /usr/local/share/licenses/pi-env/",
		`COPY --chown=${BUILD_USER} home/ /home/`,
		`ENV HOME=${SANDBOX_HOME}`,
		`WORKDIR ${SANDBOX_HOME}`,
		`USER ${BUILD_USER}`,
		"ENTRYPOINT []",
		"HEALTHCHECK NONE",
		'CMD ["sleep", "infinity"]',
		`LABEL ${Object.entries(labels)
			.map(([key, value]) => `${key}=${value}`)
			.join(" ")}`,
		"",
	].join("\n");
	const tar = Buffer.concat([
		...entry("Dockerfile", 0o644, Buffer.from(dockerfile)),
		...entry("pi-env", 0o755, executable),
		...entry("LICENSE", 0o644, Buffer.from(PI_ENV_LICENSE)),
		...entry("THIRD_PARTY_NOTICES.md", 0o644, Buffer.from(PI_ENV_NOTICES)),
		...entry("home/", 0o755, Buffer.alloc(0), true),
		...entry(`home/${basename(SANDBOX_HOME)}/`, 0o700, Buffer.alloc(0), true),
		Buffer.alloc(1024),
	]);
	return { daemon, labels, tar };
}
