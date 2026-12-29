// Exercise the real plugin facets, SQLite archive, Thing admissions and a Code Mode call.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	type IdOf,
	type JsonObject,
	type JsonValue,
	type ThingKind,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { ArchiveKind, ContactKind, OrgKindThing } from "../contract.ts";
import { crmPlugin } from "../plugin.ts";

import { stageCrm } from "./crm-fixture.ts";

let root: string;
const MIME =
	"From: Elin Example <elin@example.com>\r\nTo: me@example.net\r\nMessage-ID: <synthetic@example.com>\r\nSubject: Test role\r\n\r\nOriginal text.\r\n";
const ATTACHMENT_BYTES = new Uint8Array([0, 1, 2, 3, 254, 255]);
const ATTACHMENT_MIME = [
	"From: Elin Example <elin@example.com>",
	"To: me@example.net",
	"Message-ID: <attachment@example.com>",
	"Subject: Attachment transport",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="server-bound"',
	"",
	"--server-bound",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Body",
	"--server-bound",
	"Content-Type: application/octet-stream",
	'Content-Disposition: attachment; filename="report.bin"',
	"Content-Transfer-Encoding: base64",
	"",
	Buffer.from(ATTACHMENT_BYTES).toString("base64"),
	"--server-bound--",
	"",
].join("\r\n");
let server: TestServer;
let pi: WorkspaceId;

before(async () => {
	root = await stageCrm();
	server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
});
after(async () => {
	try {
		await server?.close(context);
	} finally {
		if (root) await rm(root, { recursive: true, force: true });
	}
});

async function make<K extends ThingKind>(
	kind: K,
	name: string,
	input: JsonValue = {},
	workspace = pi,
): Promise<IdOf<K>> {
	const things = await thingsStore(server.host, context);
	const thing = await things.make(
		{ kind: kind.name, workspace, name, input, by: { kind: "plugin", plugin: crmPlugin.name } },
		context,
	);
	// The trusted store checks and makes exactly the requested kind above.
	return thing as IdOf<K>;
}

it("stores original mail, reads it in another call and keeps archives separate", async () => {
	const archive = await make(ArchiveKind, "Mail archive");
	const separate = await make(ArchiveKind, "Empty archive");
	const principal = await owner(server, context);
	const client = await server.client(principal, context);
	await client.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		const other = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: separate });
		const paths = {
			database: join(server.dataDir, "crm", archive, "crm.sqlite"),
			imports: join(server.dataDir, "crm", archive, "imports"),
		};
		assert.equal(paths.database, join(server.dataDir, "crm", archive, "crm.sqlite"));
		assert.equal("locations" in crm, false);
		await mkdir(paths.imports, { recursive: true });
		await writeFile(join(paths.imports, "source.eml"), MIME);
		await symlink("source.eml", join(paths.imports, "alias.eml"));
		await writeFile(join(paths.imports, "unrelated.txt"), "not mail");
		await assert.rejects(crm.importMail!({}, ctx), /Register your own/);
		await crm.registerIdentity!({ address: "me@example.net" }, ctx);
		await assert.rejects(crm.importMail!({ path: "../crm.sqlite" }, ctx), /must stay inside/);
		await assert.rejects(crm.importMail!({ path: "alias.eml" }, ctx), /regular files/);
		await assert.rejects(crm.importMail!({ path: "unrelated.txt" }, ctx), /No .eml or mbox/);
		const imported = await crm.importMail!({}, ctx);
		assert.deepEqual((imported.data as JsonObject).total, { seen: 1, imported: 1, duplicates: 0, failed: 0 });
		const second = await crm.importMail!({}, ctx);
		assert.deepEqual((second.data as JsonObject).total, { seen: 1, imported: 0, duplicates: 1, failed: 0 });
		assert.deepEqual(await crm.raw!({ messageId: 1 }, ctx), {
			id: 1,
			bytes: Buffer.byteLength(MIME),
			text: MIME,
			truncated: false,
		});
		assert.equal((await crm.stats!({}, ctx)).contacts, 1);
		assert.equal((await other.stats!({}, ctx)).messages, 0);
		assert.equal((await readFile(paths.database)).subarray(0, 15).toString(), "SQLite format 3");
	}, context);
});

it("admits bounded attachment metadata and exact binary bytes to archive readers", async () => {
	const archive = await make(ArchiveKind, "Attachment archive");
	const principal = await owner(server, context);
	const client = await server.client(principal, context);
	const viewer = await person(server, { name: "Attachment viewer", in: [pi], role: "viewer" }, context);
	const viewerClient = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		const paths = {
			imports: join(server.dataDir, "crm", archive, "imports"),
		};
		await mkdir(paths.imports, { recursive: true });
		await writeFile(join(paths.imports, "attachment.eml"), ATTACHMENT_MIME);
		await crm.registerIdentity!({ address: "me@example.net" }, ctx);
		await crm.importMail!({}, ctx);
		const listed = await crm.attachments!({ messageId: 1 }, ctx);
		assert.equal(listed.total, 1);
		assert.equal(listed.attachments[0]?.name, "report.bin");
		assert.equal(listed.attachments[0]?.bytes, ATTACHMENT_BYTES.byteLength);
		const metadata = await crm.attachment!({ messageId: 1, attachmentIndex: 0, includeData: false }, ctx);
		assert.equal(metadata.data, undefined);
		const downloaded = await crm.attachment!({ messageId: 1, attachmentIndex: 0 }, ctx);
		assert.deepEqual(downloaded.data, ATTACHMENT_BYTES);

		await viewerClient.root(async (viewerCtx) => {
			const ref = await viewerCtx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
			assert.equal((await ref.attachments!({ messageId: 1 }, viewerCtx)).total, 1);
			assert.deepEqual(
				(await ref.attachment!({ messageId: 1, attachmentIndex: 0 }, viewerCtx)).data,
				ATTACHMENT_BYTES,
			);
		}, context);
		const things = await thingsStore(server.host, context);
		await things.setRole(
			{
				workspace: pi,
				thing: archive,
				party: { kind: "person", person: viewer.person },
				role: "none",
				source: { kind: "plugin", plugin: crmPlugin.name },
				by: { kind: "plugin", plugin: crmPlugin.name },
			},
			context,
		);
		await viewerClient.root(async (viewerCtx) => {
			await assert.rejects(
				viewerCtx.get(ArchiveKind.contract, { workspace: pi, thing: archive }),
				/nothing given here|not readable/,
			);
		}, context);
	}, context);
});

it("retains archive records across a restart and does not give a Viewer write or staging paths", async () => {
	const archive = await make(ArchiveKind, "Restart archive");
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		await ref.putContact!({ name: "Ari Example", email: "ari@example.com" }, ctx);
	}, context);
	server = await server.restart(context);
	const viewer = await person(server, { name: "Viewer", in: [pi], role: "viewer" }, context);
	const client = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		assert.equal("locations" in ref, false);
		assert.equal(ref.putContact, undefined);
		assert.equal(ref.drop, undefined);
	}, context);
});

it("checks archive Read through a linked record and never retargets a deleted row", async () => {
	const archive = await make(ArchiveKind, "Linked records");
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		await ref.putContact!({ name: "Elin Example" }, ctx);
		await ref.putOrg!({ name: "Acme Example" }, ctx);
	}, context);
	const contact = await make(ContactKind, "Linked contact", { archive, row: 1 });
	const org = await make(OrgKindThing, "Linked org", { archive, row: 1 });
	const viewer = await person(server, { name: "Link reader", in: [pi], role: "viewer" }, context);
	const client = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		const organisation = await ctx.get(OrgKindThing.contract, { workspace: pi, thing: org });
		assert.equal(((await linked.record!({}, ctx)).data as JsonObject).name, "Elin Example");
		assert.equal(((await organisation.record!({}, ctx)).data as JsonObject).name, "Acme Example");
	}, context);
	const things = await thingsStore(server.host, context);
	await things.setRole(
		{
			workspace: pi,
			thing: archive,
			party: { kind: "person", person: viewer.person },
			role: "none",
			source: { kind: "plugin", plugin: crmPlugin.name },
			by: { kind: "plugin", plugin: crmPlugin.name },
		},
		context,
	);
	await client.root(async (ctx) => {
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		await assert.rejects(linked.record!({}, ctx), /not readable/);
	}, context);
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		// @ts-expect-error An untyped caller cannot bypass the required confirmation at the wire boundary.
		await assert.rejects(ref.forget!({ contactId: 1 }, ctx), /apply.*missing/);
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		const preview = (await ref.forgetPreview!({ contactId: 1 }, ctx)).data as JsonObject;
		const approved = { contactId: 1, apply: true, previewHash: preview.previewHash as string } as const;
		await ref.forget!(approved, ctx);
		const replacement = await ref.putContact!({ name: "Someone else" }, ctx);
		assert.equal((replacement.data as JsonObject).id, 1);
		await assert.rejects(ref.forget!(approved, ctx), /targets changed/);
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		assert.equal((await linked.record!({}, ctx)).data, null);
	}, context);
});

it("calls the registered CRM tools through Code Mode", async () => {
	const device = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return until(one.thing, (thing) => thing !== "", within("This device", ctx));
	}, context);
	const folder = await mkdtemp(join(tmpdir(), "crm-download-test-"));
	const h = await testHarness(
		server,
		{
			plugins: [root, builtInPlugin("environments")],
			location: { machine: device as MachineId, folder: folder as FolderPath },
		},
		context,
	);
	try {
		const archive = await make(ArchiveKind, "Code Mode archive", {}, h.workspace);
		await server.host.root(async (ctx) => {
			const ref = await ctx.get(ArchiveKind.contract, { workspace: h.workspace, thing: archive });
			const imports = join(server.dataDir, "crm", archive, "imports");
			await mkdir(imports, { recursive: true });
			await writeFile(join(imports, "attachment.eml"), ATTACHMENT_MIME);
			await ref.registerIdentity!({ address: "me@example.net" }, ctx);
			await ref.importMail!({}, ctx);
		}, context);
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `const archive = ${JSON.stringify(archive)};
				const added = await tools.rcarmo__crm__archive__put_contact({ archive, request: { name: 'Faye Example' } });
				const found = await tools.rcarmo__crm__archive__brief({ archive, request: { query: 'Faye' } });
				const listed = await tools.rcarmo__crm__archive__attachments({ archive, request: { messageId: 1 } });
				const preview = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, dryRun: true }, local: { outPath: 'attachments/report.bin' } });
				const saved = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, confirm: true }, local: { outPath: 'attachments/report.bin' } });
				return { added: added.data.name, found: found.data.contact.name, attachment: listed.attachments[0].name, preview, saved };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Read the contact.")]),
		]);
		assert.equal((await h.ask("Record and read the synthetic contact.", context)).status, "done");
		assert.match(h.results()[0]!.text, /"found":\s*"Faye Example"/);
		assert.match(h.results()[0]!.text, /"attachment":\s*"report.bin"/);
		const output = h.results()[0]!.text.split("Output:\n").at(-1)!;
		const returned = JSON.parse(output) as {
			preview: { file: string; dryRun: boolean };
			saved: { file: string; bytes: number; dryRun: boolean };
		};
		assert.equal(returned.preview.dryRun, true);
		assert.equal(returned.saved.dryRun, false);
		assert.equal(returned.saved.bytes, ATTACHMENT_BYTES.byteLength);
		assert.deepEqual(await readFile(returned.saved.file), Buffer.from(ATTACHMENT_BYTES));
	} finally {
		await h.close(context);
		await rm(folder, { recursive: true, force: true });
	}
});

it("runs the configured Graph preview and imports only original MIME on apply", async () => {
	const archive = await make(ArchiveKind, "Graph fixture");
	const oldFetch = globalThis.fetch;
	const oldToken = process.env.ROAM_CRM_GRAPH_FIXTURE;
	const calls: string[] = [];
	process.env.ROAM_CRM_GRAPH_FIXTURE = "test-access-token";
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (!url.startsWith("https://graph.microsoft.com/v1.0/me/")) return oldFetch(input, init);
		calls.push(url);
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-access-token");
		return url.endsWith("/$value")
			? new Response(MIME)
			: Response.json({
					value: [
						{
							id: "graph-fixture",
							subject: "Test role",
							internetMessageId: "<synthetic@example.com>",
							from: { emailAddress: { address: "elin@example.com" } },
							receivedDateTime: "2026-09-04T10:00:01Z",
						},
					],
				});
	};
	try {
		await server.host.root(async (ctx) => {
			const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
			const folder = join(server.dataDir, "crm", archive, "graph");
			await mkdir(folder, { recursive: true });
			await writeFile(
				join(folder, "graph.json"),
				JSON.stringify({
					version: 1,
					since: "2026-09-01",
					outputDir: "export",
					folders: ["inbox"],
					identities: ["me@example.net"],
					auth: { token: "$ROAM_CRM_GRAPH_FIXTURE" },
					rules: [{ name: "Test", addresses: ["elin@example.com"] }],
				}),
			);
			const selection = (await ref.graphSync!({}, ctx)).data as JsonObject;
			assert.equal(selection.selected, 1);
			assert.equal(calls.length, 1);
			assert.equal((await ref.stats!({}, ctx)).messages, 0);
			const applied = (await ref.graphSync!({ apply: true }, ctx)).data as JsonObject;
			assert.equal((applied.export as JsonObject).exported, 1);
			assert.equal(calls.filter((url) => url.endsWith("/$value")).length, 1);
			assert.equal((await ref.raw!({ messageId: 1 }, ctx)).text, MIME);
			const data = JSON.parse(await readFile(join(folder, "export", "manifest.json"), "utf8"));
			assert.equal(data.entries[0].graphImmutableId, "graph-fixture");
			assert.doesNotMatch(JSON.stringify(applied), /test-access-token/);
		}, context);
	} finally {
		globalThis.fetch = oldFetch;
		if (oldToken === undefined) delete process.env.ROAM_CRM_GRAPH_FIXTURE;
		else process.env.ROAM_CRM_GRAPH_FIXTURE = oldToken;
	}
});
