import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	idOf,
	type PiRoamPrincipal,
	SIGN_IN_STORAGE,
	sessionOf,
	ThingsList,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	Browser,
	DESKTOP,
	ids,
	openPage,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	targetPath,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { planOperationCursorTargets, walkMindmapEdit } from "../agent-cursor.ts";
import { MindmapFileEditorRole, MindmapRoom, MindmapService, MindmapToolsKind, parseMindmapYaml } from "../contract.ts";
import { MindmapPane, mindmapPaneRoute } from "../contract.web.ts";
import { stageMindmap } from "./stage.ts";

async function press(browser: Browser, key: "ArrowUp" | "Enter" | "Escape" | "Tab", modifiers = 0) {
	const code = { ArrowUp: 38, Enter: 13, Escape: 27, Tab: 9 }[key];
	for (const type of ["keyDown", "keyUp"])
		await browser.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, modifiers });
}

it(
	"syncs two independent Mindmap viewers, translates saved shorthand IDs and keeps a private form",
	{ skip: BROWSER_SKIP, timeout: 85000 },
	async (t) => {
		const staging = await stageMindmap();
		t.after(staging.close);
		const first = await openPage(
			{ plugins: [staging.root, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: DESKTOP },
			ctx,
		);
		try {
			const second = await Browser.start();
			try {
				const { server, browser } = first;
				const pi = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
				const path = join(server.home, "shared.mindmap.yaml");
				const starter = "title: Plan\nchildren:\n  - title: Alpha\n  - title: Beta\n";
				await writeFile(path, starter);
				const by = { kind: "person", person: first.as.person } as const;
				const provider = await testModelProvider(server, { workspace: pi, by: first.as }, ctx);
				const { workspace, machine, thing } = await server.host.root(async (c) => {
					const devices = await c.get(ThingsList, { workspace: pi, kind: Machine.name, from: "" });
					const rows = await devices.list.watch(c);
					const machine = rows.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
					await rows.stop();
					assert.ok(machine);
					const things = await c.get(Things, {});
					const { workspace } = await makeWorkspace(
						things,
						SessionWorkspace,
						{
							workspace: pi,
							name: "Shared map",
							by,
							input: {
								shared: true,
								location: { kind: "folder", location: { machine, folder: server.home } },
								model: { provider, model: ids.model("faux-1"), thinking: "off" },
							},
						},
						c,
					);
					const { thing } = await makeThing(
						things,
						MindmapToolsKind,
						{ workspace, name: "Board tools", by, input: { disabled: [] } },
						c,
					);
					return { workspace, machine, thing };
				}, ctx);
				const session = sessionOf(workspace);
				const peer = await person(server, { name: "Second mapper", in: [workspace], role: "editor" }, ctx);
				const store = await thingsStore(server.host, ctx);
				const personRole = (role: "none" | "editor") =>
					store.setRole(
						{
							workspace,
							thing: machine,
							party: { kind: "person", person: peer.person },
							by,
							source: { kind: "manual" },
							role,
						},
						ctx,
					);
				await personRole("editor");
				await store.setRole(
					{
						workspace,
						thing,
						party: { kind: "agent", session },
						by,
						source: { kind: "manual" },
						role: "editor",
						extras: [MindmapFileEditorRole.name],
					},
					ctx,
				);
				const signed = await server.host.root(
					async (c) =>
						(await c.get(SignIns, {})).issue(
							{
								person: peer.person,
								name: peer.name,
								provider: "test",
								subject: peer.person,
								label: "Second browser",
								kind: "browser",
							},
							c,
						),
					ctx,
				);
				await second.size({ width: 850, height: 720, phone: false });
				await second.colorScheme("dark");
				await second.open(`${first.origin}/_pi-roam/signed-in`);
				await second.evaluate(
					`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)},${JSON.stringify(signed.token)})`,
				);
				const uri = targetPath([pi, workspace], { kind: "workspace", workspace }, undefined, [
					"~side",
					MindmapPane.part,
					...mindmapPaneRoute.format({ machine, path }),
				]);
				await first.open(uri);
				await second.open(first.origin + uri);
				for (const pane of [browser, second])
					await pane.wait(`document.querySelector('[aria-label="Beta"][role="treeitem"]')`);
				const spot = { workspace, machine, path };
				const worker = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: { kind: "worker", session } });
				const read = () => worker(async (c) => (await c.get(MindmapService, {})).readFile(spot, c));
				const readRoom = () =>
					worker(async (c) => withTicks(await c.get(MindmapRoom, spot), "worker")!.inspect({}, c));
				const initial = await read();
				const before = parseMindmapYaml(initial.content);
				assert.ok(before.ok);
				const betaBefore = before.document.root.children[1]!.id;
				await browser.evaluate(`document.querySelector('[aria-label="Beta"][role="treeitem"]').focus()`);
				await press(browser, "ArrowUp", 1);
				let saved = initial;
				for (let tryNo = 0; tryNo < 20 && saved.revision === initial.revision; tryNo++) {
					await delay(150);
					saved = await read();
				}
				assert.notEqual(saved.revision, initial.revision);
				const reopened = parseMindmapYaml(saved.content);
				assert.ok(reopened.ok);
				assert.equal(reopened.document.root.children[0]?.text, "Beta");
				const beta = reopened.document.root.children[0]!.id;
				assert.notEqual(beta, betaBefore);
				let views = (await readRoom()).here;
				for (
					let tryNo = 0;
					tryNo < 20 &&
					!views.some(
						(v) =>
							v.by.kind === "person" &&
							v.by.person === first.as.person &&
							v.selectedNodeId === beta &&
							v.revision === saved.revision,
					);
					tryNo++
				) {
					await delay(150);
					views = (await readRoom()).here;
				}
				assert.ok(
					views.some(
						(v) =>
							v.by.kind === "person" &&
							v.by.person === first.as.person &&
							v.selectedNodeId === beta &&
							v.revision === saved.revision,
					),
				);
				assert.equal(await browser.evaluate(`document.activeElement?.getAttribute('aria-label')`), "Beta");
				await browser.click('[aria-label="Send to Agent"]');
				await browser.wait(`document.body.innerText.includes(${JSON.stringify(`Selected node (${beta}): Beta`)})`);
				await press(browser, "Escape");

				const guide = {
					revision: saved.revision,
					point: beta,
					highlights: [beta],
					callouts: [{ nodeId: beta, label: "Inspect Beta" }],
				};
				await worker(async (c) => withTicks(await c.get(MindmapRoom, spot), "worker")!.guide(guide, c));
				for (const pane of [browser, second])
					await pane.wait(
						`document.querySelector('[aria-label="Beta"][data-live-highlight]') && document.querySelector('[data-mindmap-guide-callout]')`,
					);
				await browser.click("[data-mindmap-people]");
				await browser.wait(
					`Array.from(document.querySelectorAll('button[data-mindmap-follow]')).some(el=>el.textContent.includes('Second mapper'))`,
				);
				await browser.evaluate(
					`Array.from(document.querySelectorAll('button[data-mindmap-follow]')).find(el=>el.textContent.includes('Second mapper')).click()`,
				);
				await browser.wait(
					`Array.from(document.querySelectorAll('button')).some(el=>el.textContent.trim()==='Stop following')`,
				);
				await press(browser, "Tab");
				await browser.wait(
					`!Array.from(document.querySelectorAll('button')).some(el=>el.textContent.trim()==='Stop following')`,
				);
				// The other browser starts an inline draft. The agent may update the saved file, not the draft.
				await second.evaluate(`document.querySelector('[aria-label="Beta"][role="treeitem"]').focus()`);
				await press(second, "Enter");
				await second.wait(`document.querySelector('[data-node-editor]')`);
				await second.type("[data-node-editor]", " — private browser draft");
				await browser.click('[aria-label="Send to Agent"]');
				await browser.wait(`document.querySelector('[data-pane-send-preview]')`);
				await browser.type('[aria-label="Optional note"]', "Keep this note private");
				await browser.call("Emulation.setEmulatedMedia", {
					features: [{ name: "prefers-reduced-motion", value: "reduce" }],
				});

				const operations = [
					{ op: "updateNode" as const, id: beta, text: "Published Beta" },
					{ op: "reorderNode" as const, id: beta, index: 1 },
				];
				await worker(async (c) => {
					const service = await c.get(MindmapService, {});
					const result = await walkMindmapEdit({
						...spot,
						revision: saved.revision,
						targets: planOperationCursorTargets(reopened.document, operations),
						animate: true,
						ctx: c,
						commit: () => service.changeMap({ ...spot, expectedRevision: saved.revision, operations }, c),
					});
					assert.ok(result.ok);
					assert.ok(result.idRemaps.some(({ from, to }) => from === beta && to === betaBefore));
				});
				await browser.wait(`document.querySelector('[aria-label="Published Beta"][aria-selected="true"]')`);
				await browser.wait(
					`(()=>{const arrow=document.querySelector('[data-presence-cursor][data-shape="arrow"]'),node=document.querySelector('[aria-label="Published Beta"][role="treeitem"]');if(!arrow||!node)return false;const a=arrow.getBoundingClientRect(),n=node.getBoundingClientRect();return a.x>=n.left-8&&a.x<=n.right+8&&a.y>=n.top-8&&a.y<=n.bottom+8;})()`,
				);
				await browser.wait(
					`document.querySelector('[data-mindmap-live-announcement]').textContent.includes('Agent')`,
				);
				assert.match(
					await browser.evaluate<string>(`document.querySelector('[data-pane-send-preview]').textContent`),
					/Selected node.*Beta/,
				);
				assert.equal(
					await browser.evaluate(`document.querySelector('[aria-label="Optional note"]').value`),
					"Keep this note private",
				);
				await browser.evaluate(
					`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Send').click()`,
				);
				await browser.wait(`document.body.innerText.includes('Mind map changed or is no longer readable')`);
				await press(browser, "Escape");

				await second.wait(`document.querySelector('[data-mindmap-live-change]')`);
				assert.match(
					await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
					/private browser draft/,
				);
				assert.doesNotMatch(await readFile(path, "utf8"), /private browser draft/);
				await browser.click("[data-mindmap-activity]");
				await browser.wait(`document.querySelector('[data-mindmap-activity-item]:not(:disabled)')`);
				await browser.click("[data-mindmap-activity-item]:not(:disabled)");
				await browser.wait(`document.querySelector('[aria-label="Published Beta"][data-live-highlight]')`);
				await personRole("none");
				await second.wait(`document.querySelector('[data-node-editor]')?.readOnly`);
				assert.match(
					await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
					/private browser draft/,
				);
				await browser.colorScheme("dark");
				await second.colorScheme("light");
				await second.size(DESKTOP);
				assert.match(
					await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
					/private browser draft/,
				);
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(second.errors, []);
			} finally {
				await second.close();
			}
		} finally {
			await first.close(ctx);
		}
	},
);
