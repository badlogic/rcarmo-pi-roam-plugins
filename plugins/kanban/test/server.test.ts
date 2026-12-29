import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type FolderPath, idOf, PI_WORKSPACE, ThingsList } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { KanbanService } from "../contract.ts";

const STARTER = `---

## Backlog

- [ ] Explore [[../shared/backlog|Shared backlog]]
- [ ] Read the docs

## Done

- [x] Ship board
`;

async function stageKanban() {
	const root = await mkdtemp(join(tmpdir(), "kanban-stage-"));
	const close = () => rm(root, { recursive: true, force: true });
	try {
		await stagePlugin(root, "kanban");
		return { root, close };
	} catch (err) {
		await close();
		throw err;
	}
}

it("enforces person-only machine RBAC, pre/post-canonical .kanban.md checks, revision conflict handling and pane-only worker tools", async (test) => {
	const { root, close } = await stageKanban();
	test.after(close);

	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const admin = await server.client(await owner(server, ctx), ctx);
		const machine = await admin.root(async (call) => {
			const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const list = await ref.list.watch(call);
			try {
				const found = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				assert.ok(found);
				return found;
			} finally {
				await list.stop();
			}
		}, ctx);

		const workRoot = join(server.home, "boards");
		const teamDir = join(workRoot, "team");
		const sharedDir = join(workRoot, "shared");
		const outsideDir = join(server.home, "private-outside");
		await mkdir(teamDir, { recursive: true });
		await mkdir(sharedDir, { recursive: true });
		await mkdir(outsideDir, { recursive: true });

		const boardPath = join(teamDir, "current.kanban.md");
		const linkedPath = join(sharedDir, "backlog.kanban.md");
		const plainMdPath = join(teamDir, "README.md");
		const unsupportedPath = join(teamDir, "malformed.kanban.md");
		const outsideBoard = join(outsideDir, "secret.kanban.md");
		const missingOutsideBoard = join(outsideDir, "missing-secret.kanban.md");
		const formatSwapLink = join(teamDir, "disguised.kanban.md");
		const escapeLink = join(teamDir, "escaped.kanban.md");
		const danglingEscapeLink = join(teamDir, "dangling-escaped.kanban.md");

		await Promise.all([
			writeFile(boardPath, STARTER, "utf8"),
			writeFile(linkedPath, "## Shared\n\n- [ ] Cross-team item\n", "utf8"),
			writeFile(plainMdPath, "# Plain Markdown\n\nNot a board.\n", "utf8"),
			writeFile(unsupportedPath, "## Backlog\n\nUnindented prose inside lane.\n\n- [ ] Task\n", "utf8"),
			writeFile(outsideBoard, "## Secret\n\n- [ ] Classified\n", "utf8"),
			symlink(plainMdPath, formatSwapLink),
			symlink(outsideBoard, escapeLink),
			symlink(missingOutsideBoard, danglingEscapeLink),
		]);

		const harness = await testHarness(
			server,
			{
				plugins: [root, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
				location: { machine, folder: workRoot as FolderPath },
			},
			ctx,
		);

		try {
			const workspace = harness.workspace;
			const reader = await server.client(
				await person(server, { name: "Viewer", in: [workspace], role: "viewer" }, ctx),
				ctx,
			);
			const outsider = await server.client(await person(server, { name: "Outsider" }, ctx), ctx);

			await admin.root(async (call) => {
				const service = await call.get(KanbanService, {});

				// Requiring explicit machine (never silently guessing a default machine)
				await assert.rejects(service.findFiles({ workspace, query: "" }, call), /Select a workspace machine/);

				const search = await service.findFiles({ workspace, machine, folder: workRoot, query: "" }, call);
				assert.ok(search.items.some((i) => i.path.endsWith("current.kanban.md")));
				assert.equal(
					search.items.some((i) => i.path.endsWith("README.md")),
					false,
				);

				// Plain Markdown and symlink-to-plain-Markdown are refused
				await assert.rejects(service.openBoard({ workspace, machine, path: plainMdPath }, call), /\.kanban\.md/);
				await assert.rejects(
					service.openBoard({ workspace, machine, path: formatSwapLink }, call),
					/changes file format through a symbolic link/,
				);

				const resolvedPlain = await service.resolveTarget({ workspace, machine, target: plainMdPath }, call);
				assert.equal(resolvedPlain.kind, "invalid");

				// Wiki-link resolution relative to current board
				const resolvedShared = await service.resolveTarget(
					{
						workspace,
						machine,
						baseBoardPath: boardPath,
						target: "../shared/backlog",
					},
					call,
				);
				assert.equal(resolvedShared.kind, "board");
				if (resolvedShared.kind === "board") {
					assert.ok(resolvedShared.resolvedPath.endsWith("/boards/shared/backlog.kanban.md"));
				}

				const resolvedMissing = await service.resolveTarget(
					{
						workspace,
						machine,
						baseBoardPath: boardPath,
						target: "does-not-exist",
					},
					call,
				);
				assert.equal(resolvedMissing.kind, "missing");

				// Open, save, conflict detection and missing-file safety
				const opened = await service.openBoard({ workspace, machine, path: boardPath }, call);
				assert.equal(opened.writable, true);
				assert.equal(opened.formatEditable, true);
				assert.equal(opened.content, STARTER);

				const edited = STARTER.replace("- [ ] Read the docs", "- [x] Read the docs");
				const saved = await service.saveBoard(
					{
						workspace,
						machine,
						path: opened.path,
						content: edited,
						expectedRevision: opened.revision,
					},
					call,
				);
				assert.equal(saved.ok, true);
				assert.equal(await readFile(boardPath, "utf8"), edited);

				// Saving with stale revision returns conflict without overwriting newer disk text
				const conflictRes = await service.saveBoard(
					{
						workspace,
						machine,
						path: opened.path,
						content: STARTER,
						expectedRevision: opened.revision,
					},
					call,
				);
				assert.equal(conflictRes.ok, false);
				if (!conflictRes.ok) {
					assert.equal(conflictRes.reason, "conflict");
					if (conflictRes.reason === "conflict") {
						assert.equal(conflictRes.remoteContent, edited);
					}
				}
				assert.equal(await readFile(boardPath, "utf8"), edited);

				// Malformed/unsupported files open read-only (`formatEditable: false`) and refuse lossy saves
				const badSnap = await service.openBoard({ workspace, machine, path: unsupportedPath }, call);
				assert.equal(badSnap.formatEditable, false);
				assert.ok(badSnap.unsupportedReason);
				await assert.rejects(
					service.saveBoard(
						{
							workspace,
							machine,
							path: badSnap.path,
							content: "## Backlog\n\n- [ ] Overwrite attempt\n",
							expectedRevision: badSnap.revision,
						},
						call,
					),
					/unsupported/i,
				);

				// Missing file on save returns reason: "missing" and does not recreate the file
				const tempBoard = join(teamDir, "ephemeral.kanban.md");
				await writeFile(tempBoard, "## Temp\n\n- [ ] Ephemeral\n", "utf8");
				const tempOpened = await service.openBoard({ workspace, machine, path: tempBoard }, call);
				await unlink(tempBoard);
				const missingSave = await service.saveBoard(
					{
						workspace,
						machine,
						path: tempOpened.path,
						content: "## Temp\n\n- [x] Ephemeral\n",
						expectedRevision: tempOpened.revision,
					},
					call,
				);
				assert.deepEqual(missingSave, {
					ok: false,
					reason: "missing",
					error: "The board file was removed on disk. Your draft was not saved.",
				});
			}, ctx);

			// Viewer (Read-only) receives writable: false, gets typed readonly refusal on save, and cannot follow escaping symlinks
			await reader.root(async (call) => {
				const service = await call.get(KanbanService, {});
				const snap = await service.openBoard({ workspace, machine, path: boardPath }, call);
				assert.equal(snap.writable, false);
				const readonlySave = await service.saveBoard(
					{
						workspace,
						machine,
						path: snap.path,
						content: snap.content,
						expectedRevision: snap.revision,
					},
					call,
				);
				assert.deepEqual(readonlySave, {
					ok: false,
					reason: "readonly",
					error: "Saving a board requires Use access on the machine.",
				});
				await assert.rejects(
					service.openBoard({ workspace, machine, path: outsideBoard }, call),
					/outside this place's folders/,
				);
				// Outside missing paths and dangling symlinks receive the exact same outside-folders refusal (no existence oracle)
				await assert.rejects(
					service.resolveTarget({ workspace, machine, target: outsideBoard }, call),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget({ workspace, machine, target: missingOutsideBoard }, call),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget(
						{
							workspace,
							machine,
							baseBoardPath: boardPath,
							target: "./escaped.kanban.md",
						},
						call,
					),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget(
						{
							workspace,
							machine,
							baseBoardPath: boardPath,
							target: "./dangling-escaped.kanban.md",
						},
						call,
					),
					/outside this place's folders/,
				);
			}, ctx);

			// Outsider has no access
			await outsider.root(async (call) => {
				const service = await call.get(KanbanService, {});
				await assert.rejects(service.openBoard({ workspace, machine, path: boardPath }, call), /machine|access/i);
			}, ctx);

			// Create a deep >200-char board path to exercise the ShownPart 200-char picker fallback
			const deepDir = join(teamDir, "a".repeat(80), "b".repeat(80), "c".repeat(40));
			await mkdir(deepDir, { recursive: true });
			const deepBoard = join(deepDir, "roadmap.kanban.md");
			await writeFile(deepBoard, "## Deep\n\n- [ ] Long path board\n", "utf8");
			const otherMachine = ids.thing("remote-peer", Machine);

			// Worker exposes pane-only open/close tools (no write/inspect tools, ShownPart 200-char fallback, machine-scoped close)
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const ns = await api("rcarmo__kanban");
								const opened = await tools.rcarmo__kanban__board__open({ path: "team/current.kanban.md" });
								const longOpened = await tools.rcarmo__kanban__board__open({ path: ${JSON.stringify(deepBoard)} });
								const closed = await tools.rcarmo__kanban__board__close({ path: "team/current.kanban.md" });
								const remoteClosed = await tools.rcarmo__kanban__board__close({
									machine: ${JSON.stringify(otherMachine)},
									path: "/nonexistent/on/local/remote-board.kanban.md"
								});
								let remoteRelRejected = false;
								try {
									await tools.rcarmo__kanban__board__close({
										machine: ${JSON.stringify(otherMachine)},
										path: "relative-board.kanban.md"
									});
								} catch (err) {
									remoteRelRejected = String(err).includes("target machine");
								}
								let plainRejected = false;
								try {
									await tools.rcarmo__kanban__board__open({ path: "team/README.md" });
								} catch (err) {
									plainRejected = String(err).includes(".kanban.md");
								}
								let disguisedRejected = false;
								try {
									await tools.rcarmo__kanban__board__open({ path: "team/disguised.kanban.md" });
								} catch (err) {
									disguisedRejected = String(err).includes("symbolic link");
								}
								return { ns, opened, longOpened, closed, remoteClosed, remoteRelRejected, plainRejected, disguisedRejected };
							`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Checked Kanban pane tools."),
			]);
			assert.equal((await harness.ask("Check Kanban tools", ctx)).status, "done");
			const result = harness.results().at(-1);
			assert.ok(result && !result.isError, result?.text);
			assert.match(result.text, /"opened":true/);
			assert.match(result.text, /"pickerFallback":true/);
			assert.match(result.text, /"requested":true/);
			assert.match(result.text, /"remoteRelRejected":true/);
			assert.match(result.text, /"plainRejected":true/);
			assert.match(result.text, /"disguisedRejected":true/);
			assert.doesNotMatch(result.text, /rcarmo__kanban__board__write|rcarmo__kanban__write/);
			assert.deepEqual(server.errors, []);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
