import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	type FacetHost,
	type PiRoamPrincipal,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type EndpointId, EndpointKind } from "../contract.ts";
import { SandboxPreparation } from "../machine-contract.ts";
import { machineDiscoveryPin } from "../machine-discovery.server.ts";
import { type BuildHost, readProgress, reviewedBase, verifiedPreparedImage } from "../sandbox-build.server.ts";
import { preparationReviews, serveSandboxPreparation } from "../sandbox-preparation.server.ts";
import { approveStockDaemon, RECIPE, stockRecipe, validateDaemon } from "../sandbox-recipe.server.ts";
import { digestOf, resolveStockImage } from "../sandbox-registry.server.ts";
import { stockTemplate } from "../sandbox-templates.ts";
import {
	BASE,
	baseImage,
	builtImage,
	CHILD,
	daemonFixture,
	LAYER,
	MANIFEST,
	RECIPE_FIXTURE,
	RESOLVED,
	STOCK,
} from "./fixtures/stock-image.ts";

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const config = { mediaType: "application/vnd.oci.image.config.v1+json", digest: BASE, size: 900 };
const layer = { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: LAYER, size: 3000 };
const doc = (value: unknown) => Buffer.from(JSON.stringify(value));
const manifest = doc({ schemaVersion: 2, mediaType: manifestType, config, layers: [layer] });
const platform = { os: "linux", architecture: "amd64" };
const member = { mediaType: manifestType, digest: digestOf(manifest), size: manifest.length, platform };
const index = (manifests = [member]) =>
	doc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests });
const signal = new AbortController().signal;

it("binds Docker Hub resolution to a verified platform manifest with no extra tag reads", async () => {
	const paths: string[] = [];
	const result = await resolveStockImage(STOCK, "amd64", signal, async (request, limit) => {
		const url = new URL(request.url);
		assert.equal(url.protocol, "https:");
		assert.equal(request.method, "GET");
		assert.equal(request.allowInsecureTls, false);
		assert.equal(request.headers["X-API-Key"], undefined);
		assert.equal(request.body, undefined);
		if (paths.length === 0) {
			assert.equal(url.hostname, "auth.docker.io");
			assert.equal(url.searchParams.get("scope"), "repository:library/alpine:pull");
			assert.equal(request.headers.Authorization, undefined);
			assert.equal(limit, 32 * 1024);
			paths.push(url.pathname);
			return doc({ token: "public-fixture-token" });
		}
		assert.equal(url.hostname, "registry-1.docker.io");
		assert.equal(request.headers.Authorization, "Bearer public-fixture-token");
		assert.equal(limit, 1024 * 1024);
		const path = decodeURIComponent(url.pathname);
		paths.push(path);
		return path.endsWith("/latest") ? index() : manifest;
	});
	assert.deepEqual(paths, [
		"/token",
		"/v2/library/alpine/manifests/latest",
		`/v2/library/alpine/manifests/${member.digest}`,
	]);
	assert.deepEqual(result, {
		manifestDigest: member.digest,
		baseId: BASE,
		pinned: `${STOCK.repository}@${member.digest}`,
		downloadBytes: layer.size,
	});
	for (const reference of [
		"alpine:latest",
		"docker.io/library/busybox:latest",
		"docker.io/nixos/nixos:latest",
		"registry.invalid/library/alpine:latest",
		"docker.io/library/alpine:latest\n",
		"docker.io/library/alpine:latest?redirect=1",
	]) {
		assert.equal(stockTemplate(reference), undefined, reference);
	}
});

it("refuses registry mismatches, unsupported architectures and external or oversized descriptors", async () => {
	const resolve = (root: Buffer, child = manifest, template = STOCK) => {
		const data = [doc({ token: "public-token" }), root, child];
		return resolveStockImage(template, "amd64", signal, async () => data.shift()!);
	};
	await assert.rejects(
		resolve(index([{ ...member, platform: { os: "linux", architecture: "arm64" } }])),
		/no unique manifest/,
	);
	await assert.rejects(resolve(index([member, member])), /no unique manifest/);
	await assert.rejects(resolve(index(), Buffer.from(manifest.toString().replace("3000", "3001"))), /did not match/);
	await assert.rejects(
		resolve(manifest, undefined, stockTemplate(`${STOCK.repository}@${MANIFEST}`)!),
		/different digest/,
	);
	await assert.rejects(
		resolve(
			doc({
				schemaVersion: 2,
				mediaType: manifestType,
				config,
				layers: [{ ...layer, urls: ["https://elsewhere.invalid/"] }],
			}),
		),
		/external layer/,
	);
	await assert.rejects(
		resolve(doc({ schemaVersion: 2, mediaType: manifestType, config, layers: [{ ...layer, size: 3 * 1024 ** 3 }] })),
		/size limit/,
	);
});

it("packs only the fixed recipe, exact verified bytes, notices and empty home directories", () => {
	const bin = daemonFixture();
	assert.equal(validateDaemon(bin, "amd64"), digestOf(bin));
	assert.throws(() => validateDaemon(bin, "arm64"), /static executable/);
	const dynamic = Buffer.from(bin);
	dynamic.writeUInt32LE(3, 64);
	assert.throws(() => validateDaemon(dynamic, "amd64"), /static executable/);
	assert.throws(() => validateDaemon(bin.subarray(0, 80), "amd64"));
	assert.throws(() => stockRecipe(STOCK.reference, "amd64", bin), /full SHA-256/);
	const { tar, daemon } = stockRecipe(RESOLVED.pinned, "amd64", bin);
	assert.equal(daemon, digestOf(bin));
	const contents = new Map<string, Buffer>();
	const modes = new Map<string, number>();
	let at = 0;
	while (tar[at]) {
		const header = tar.subarray(at, at + 512);
		const path = header.toString("ascii", 0, 100).split("\0")[0]!;
		const octal = (from: number, width: number) => Number.parseInt(header.toString("ascii", from, from + width), 8);
		const sum = Buffer.from(header);
		sum.fill(32, 148, 156);
		assert.equal(
			sum.reduce((n, byte) => n + byte, 0),
			octal(148, 8),
		);
		assert.equal(header.toString("ascii", 257, 265), "ustar\u000000");
		assert.equal(octal(108, 8), 0);
		assert.equal(octal(116, 8), 0);
		assert.equal(header[156], path.endsWith("/") ? 53 : 48);
		const bytes = octal(124, 12);
		contents.set(path, tar.subarray(at + 512, at + 512 + bytes));
		modes.set(path, octal(100, 8));
		at += 512 + Math.ceil(bytes / 512) * 512;
	}
	assert.deepEqual(Array.from(contents.keys()), [
		"Dockerfile",
		"pi-env",
		"LICENSE",
		"THIRD_PARTY_NOTICES.md",
		"home/",
		"home/sandbox/",
	]);
	assert.equal(tar.length - at, 1024);
	assert.ok(tar.subarray(at).every((byte) => byte === 0));
	assert.equal(modes.get("pi-env"), 0o755);
	assert.equal(modes.get("home/sandbox/"), 0o700);
	assert.deepEqual(contents.get("pi-env"), bin);
	assert.match(contents.get("LICENSE")!.toString(), /Copyright \(c\) 2026 Earendil Inc\./);
	assert.match(contents.get("THIRD_PARTY_NOTICES.md")!.toString(), /Microsoft Corporation/);
	const recipe = contents.get("Dockerfile")!.toString();
	assert.ok(recipe.startsWith(`FROM ${RESOLVED.pinned}\n`));
	assert.match(recipe, /^COPY --chown=0:0 pi-env \/usr\/local\/libexec\/pi-env$/m);
	assert.match(recipe, /^COPY --chown=1000:1000 home\/ \/home\/$/m);
	assert.match(recipe, /^USER 1000:1000\nENTRYPOINT \[\]\nHEALTHCHECK NONE\nCMD \["sleep", "infinity"\]/m);
	assert.doesNotMatch(recipe, /^(RUN|ADD|VOLUME|ONBUILD|SHELL|ARG)\b/m);
});

it("accepts static PIE relocation metadata but not a loader, NEEDED dependency or missing PIE flag", () => {
	const bin = Buffer.alloc(208);
	daemonFixture().copy(bin);
	bin.writeUInt16LE(3, 16); // ET_DYN
	bin.writeBigUInt64LE(176n, 24);
	bin.writeUInt16LE(2, 56);
	bin.writeBigUInt64LE(208n, 96);
	bin.writeBigUInt64LE(208n, 104);
	bin.writeUInt32LE(2, 120); // PT_DYNAMIC
	bin.writeBigUInt64LE(176n, 128);
	bin.writeBigUInt64LE(32n, 152);
	bin.writeBigUInt64LE(0x6ffffffbn, 176); // DT_FLAGS_1
	bin.writeBigUInt64LE(0x08000000n, 184); // DF_1_PIE
	assert.equal(validateDaemon(bin, "amd64"), digestOf(bin));
	const changed = (write: (bytes: Buffer) => void) => {
		const bytes = Buffer.from(bin);
		write(bytes);
		return bytes;
	};
	assert.throws(() =>
		validateDaemon(
			changed((bytes) => bytes.writeUInt32LE(3, 120)),
			"amd64",
		),
	);
	assert.throws(() =>
		validateDaemon(
			changed((bytes) => bytes.writeBigUInt64LE(1n, 176)),
			"amd64",
		),
	);
	assert.throws(() =>
		validateDaemon(
			changed((bytes) => bytes.writeBigUInt64LE(0n, 184)),
			"amd64",
		),
	);
});

it("accepts only the approved release's exact static Linux executables", async () => {
	const packageEntry = import.meta.resolve("@earendil-works/pi-env");
	for (const [arch, filename] of [
		["amd64", "x64"],
		["arm64", "arm64"],
	] as const) {
		const bytes = await readFile(new URL(`../bin/pi-env-linux-${filename}/pi-env`, packageEntry));
		assert.equal(approveStockDaemon(bytes, arch) === bytes, true);
		const modified = Buffer.from(bytes);
		modified[modified.length - 1] = modified.at(-1)! ^ 1;
		assert.notEqual(
			validateDaemon(modified, arch),
			validateDaemon(bytes, arch),
			"the modified file still passes ELF checks",
		);
		assert.throws(() => approveStockDaemon(modified, arch), /not the approved 1\.12\.0 release/);
	}
});

it("checks the base digest, returned config ID, platform, ONBUILD, volumes, and built image", () => {
	assert.deepEqual(reviewedBase(baseImage(), STOCK, RESOLVED, "amd64"), [LAYER]);
	for (const patch of [
		{ Id: CHILD },
		{ Architecture: "arm64" },
		{ Os: "windows" },
		{ RepoDigests: [`nix@${MANIFEST}`] },
		{ Config: { OnBuild: ["RUN invalid"] } },
		{ Config: { Volumes: { "/unsafe": {} } } },
		{ Config: { Volumes: "invalid" } },
	])
		assert.throws(() => reviewedBase({ ...baseImage(), ...patch }, STOCK, RESOLVED, "amd64"));
	assert.equal(verifiedPreparedImage(builtImage(), CHILD, "amd64", [LAYER], RECIPE_FIXTURE), CHILD);
	for (const patch of [
		{ Cmd: ["sleep", "5"] },
		{ Entrypoint: ["sh"] },
		{ User: "0:0" },
		{ Labels: {} },
		{ Healthcheck: { Test: ["CMD", "false"] } },
		{ Env: ["HOME=/root"] },
	]) {
		const expected = builtImage();
		assert.throws(() =>
			verifiedPreparedImage(
				{ ...expected, Config: { ...expected.Config, ...patch } },
				CHILD,
				"amd64",
				[LAYER],
				RECIPE_FIXTURE,
			),
		);
	}
	assert.throws(() => verifiedPreparedImage(builtImage(), CHILD, "amd64", [BASE], RECIPE_FIXTURE));
});

it("fails closed on streamed HTTP 200 errors, final partial records and output without an immutable ID", () => {
	const aux = JSON.stringify({ aux: { ID: CHILD } });
	assert.equal(readProgress(Buffer.from(`${aux}\n`), "build"), CHILD);
	assert.equal(
		readProgress(Buffer.from('{"status":"Status: Downloaded newer image for alpine@fixture"}\r\n'), "pull"),
		undefined,
	);
	assert.throws(() => readProgress(Buffer.from('{"status":"Pull complete"}\n'), "pull"));
	for (const body of [
		aux,
		`{}\n${aux}\n{`,
		`${aux}\n{"errorDetail":{"message":"hidden"}}\n`,
		`${aux}\n{"error":"hidden"}\n`,
		'{"stream":"Successfully built 12"}\n',
		`"${"x".repeat(64 * 1024)}"\n`,
	])
		assert.throws(
			() => readProgress(Buffer.from(body), "build"),
			(error: Error) => !error.message.includes("hidden"),
		);
});

it("binds preparation confirmations to the person, workspace, recipe, lifetime and a single use", () => {
	let now = 0;
	const reviews = preparationReviews(() => now);
	const workspace = ids.workspace("work");
	const person = ids.person("owner");
	const entry = {
		person,
		workspace,
		source: ids.thing("source", EndpointKind),
		sourceParent: workspace,
		environment: 12,
		revision: "saved-revision",
		host: { instance: "portainer", backend: "host", engine: "engine", architecture: "amd64" as const },
		stock: STOCK,
		resolved: RESOLVED,
		daemon: RECIPE_FIXTURE.daemon,
		recipe: RECIPE,
	};
	const id = reviews.issue(entry);
	assert.throws(() => reviews.take(id, ids.person("other"), workspace));
	assert.throws(() => reviews.take(id, person, ids.workspace("elsewhere")));
	assert.deepEqual(reviews.take(id, person, workspace), { ...entry, expires: 120000 });
	assert.throws(() => reviews.take(id, person, workspace));
	const expired = reviews.issue(entry);
	now += 120000;
	assert.throws(() => reviews.take(expired, person, workspace));
	assert.throws(() => reviews.take(reviews.issue({ ...entry, recipe: "old" }), person, workspace));
	const reloaded = reviews.issue(entry);
	reviews.clear();
	assert.throws(() => reviews.take(reloaded, person, workspace));
});

it("rechecks the live preparation scope before handing off to Docker and reserves one slot per Engine", async (t) => {
	const workspace = ids.workspace("work");
	const person = ids.person("owner");
	const source = ids.thing("source", EndpointKind);
	const principal = { kind: "person", person, name: "Fixture" } as const;
	const ctx = BACKGROUND_CONTEXT as Ctx<PiRoamPrincipal>;
	type Methods = {
		check: (
			value: { source: EndpointId; environment: number; reference: string; hostPin: string; verifiedHttp1: true },
			context: typeof ctx,
		) => Promise<{ confirmation: string; manifestDigest: string }>;
		prepare: (value: { confirmation: string }, context: typeof ctx) => Promise<{ imageId: string }>;
	};
	const handlers = Promise.withResolvers<Methods>();
	const facet = {
		serve: (contract: unknown, bind: (params: { workspace: WorkspaceId }, who: typeof principal) => Methods) => {
			assert.equal(contract, SandboxPreparation);
			handlers.resolve(bind({ workspace }, principal));
		},
	} as unknown as FacetHost<PiRoamPrincipal>;
	let revision = "revision-a";
	let parent = workspace;
	let allowed = true;
	let daemon = daemonFixture();
	let current: BuildHost = { instance: "portainer", backend: "host", engine: "engine", architecture: "amd64" };
	let registryCalls = 0;
	let mutations = 0;
	let admissions = 0;
	let clock = 0;
	let pauseRegistry: (() => Promise<void>) | undefined;
	let waitBeforeWrite: { entered: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const stop = serveSandboxPreparation(
		facet,
		async (id, _ctx, context, run, publish) => {
			assert.equal(id, source);
			const auth = {
				apiKey: "fixture",
				baseUrl: "https://local.invalid/api",
				allowInsecureTls: false,
				readOnly: false,
				allowDestructive: true,
			};
			const result = await run(auth, revision, context.abortSignal!);
			await publish(result);
			return result;
		},
		async (actor, where, endpoint) => {
			assert.equal(actor, person);
			assert.equal(where, workspace);
			assert.equal(endpoint, source);
			if (!allowed) throw new Error("fixture Edit or Make revoked");
			return parent;
		},
		() => {
			admissions++;
		},
		{
			inspectBuildHost: async () => ({ ...current }),
			resolveStockImage: async (stock, arch) => {
				registryCalls++;
				assert.equal(stock.reference, STOCK.reference);
				assert.equal(arch, "amd64");
				await pauseRegistry?.();
				return RESOLVED;
			},
			readStockDaemon: async () => Buffer.from(daemon),
			prepareStockImage: async (_auth, env, host, stock, pinned, recipe, _signal, beforeSend) => {
				assert.equal(env, 12);
				assert.deepEqual(host, current);
				assert.equal(stock.reference, STOCK.reference);
				assert.equal(pinned.pinned, RESOLVED.pinned);
				assert.equal(recipe.daemon, RECIPE_FIXTURE.daemon);
				if (waitBeforeWrite) {
					waitBeforeWrite.entered.resolve();
					await waitBeforeWrite.resume.promise;
				}
				await beforeSend();
				mutations++;
				entered.resolve();
				await resume.promise;
				return CHILD;
			},
		},
		() => clock,
	);
	t.after(stop);
	t.after(() => resume.resolve());
	const remote = await handlers.promise;
	const check = () =>
		remote.check(
			{
				source,
				environment: 12,
				reference: STOCK.reference,
				hostPin: machineDiscoveryPin(current, revision, 12),
				verifiedHttp1: true,
			},
			ctx,
		);
	const prepare = (confirmation: string) => remote.prepare({ confirmation }, ctx);
	await assert.rejects(prepare("0".repeat(32)), /review is missing/);
	assert.equal(registryCalls, 0);
	assert.equal(mutations, 0);
	allowed = false;
	for (let i = 0; i < 40; i++) await assert.rejects(check(), /Edit or Make revoked/);
	assert.equal(admissions, 0, "unauthorised checks do not spend the global Machine admission budget");
	assert.equal(registryCalls, 0);
	allowed = true;
	for (const drift of ["revision", "architecture", "parent", "daemon", "authority"]) {
		const receipt = await check();
		assert.equal(receipt.manifestDigest, RESOLVED.manifestDigest);
		if (drift === "revision") revision = "revision-b";
		if (drift === "architecture") current = { ...current, architecture: "arm64" };
		if (drift === "parent") parent = ids.workspace("replacement-parent");
		if (drift === "daemon") daemon[121] = 0;
		if (drift === "authority") allowed = false;
		await assert.rejects(prepare(receipt.confirmation), /review is missing|Edit or Make revoked/);
		revision = "revision-a";
		current = { ...current, architecture: "amd64" };
		parent = workspace;
		daemon = daemonFixture();
		allowed = true;
		await assert.rejects(prepare(receipt.confirmation), /review is missing/);
		assert.equal(mutations, 0);
	}
	const expiring = await check();
	waitBeforeWrite = { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
	const pendingExpiry = assert.rejects(prepare(expiring.confirmation), /review is missing, expired or changed/);
	await waitBeforeWrite.entered.promise;
	clock += 120_000;
	waitBeforeWrite.resume.resolve();
	await pendingExpiry;
	waitBeforeWrite = undefined;
	assert.equal(mutations, 0, "the first write still needs a fresh confirmation at dispatch");
	const [one, two] = [await check(), await check()];
	assert.equal(mutations, 0);
	const pulling = prepare(one.confirmation);
	await entered.promise;
	await assert.rejects(prepare(two.confirmation), /preparation is busy/);
	resume.resolve();
	assert.deepEqual(await pulling, { imageId: CHILD });
	assert.equal(registryCalls, 8, "preparation never resolves a mutable tag again");
	assert.equal(mutations, 1);

	const four = Promise.withResolvers<void>();
	const unblockRegistry = Promise.withResolvers<void>();
	let enteredRegistry = 0;
	pauseRegistry = () => {
		if (++enteredRegistry === 4) four.resolve();
		return unblockRegistry.promise;
	};
	const beforeBurst = admissions;
	const burst = Promise.allSettled(Array.from({ length: 6 }, () => check()));
	await four.promise;
	unblockRegistry.resolve();
	const settled = await burst;
	assert.equal(settled.filter((result) => result.status === "fulfilled").length, 4);
	assert.equal(
		settled.filter((result) => result.status === "rejected" && /preparation is busy/.test(String(result.reason)))
			.length,
		2,
	);
	assert.equal(admissions - beforeBurst, 4, "concurrency is checked again after permission checks settle");
});
