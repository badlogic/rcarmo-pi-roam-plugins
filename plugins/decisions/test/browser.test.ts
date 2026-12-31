import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as ctx,
	Request,
	type RequestId,
	RequestInbox,
	sessionOf,
	until,
	type ViewId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, makeWorkspace, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	type Browser,
	callAnswer,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	targetPath,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { decisions } from "../contract.ts";
import { stageModelCapture } from "./model-capture.ts";

const compact = '[data-decision-native="compact"]';
const full = '[data-decision-native="full"]';
const find = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const inForm = (form: string, suffix: string) => `${form} ${suffix}`;
const noDisabled = (selector: string) => `${find(selector)}?.matches(':enabled')`;
const model = ids.model("faux-1");
const thinking = "off" as const;
const call = (code: string) => callAnswer(CODEMODE_TOOL_NAME, { code });

async function checkFormTheme(browser: Browser, form: string, dark: boolean) {
	const input = inForm(form, "textarea:enabled");
	const sample = find(input);
	const formExpr = find(form);
	await browser.wait(noDisabled(input));
	await browser.evaluate(`${sample}.focus()`);
	const before = await browser.evaluate<{ fg: string; bg: string; value: string }>(`(() => {
		const field = ${sample}; const css = getComputedStyle(field); return {fg: css.color,bg: css.backgroundColor,value: field.value};
	})()`);
	assert.notEqual(before.fg, before.bg);
	await browser.colorScheme(dark ? "dark" : "light");
	await browser.wait(
		`matchMedia('(prefers-color-scheme: ${dark ? "dark" : "light"})').matches && getComputedStyle(${sample}).color !== ${JSON.stringify(before.fg)}`,
	);
	assert.equal(
		await browser.evaluate(
			`document.activeElement === ${sample} && ${sample}.value === ${JSON.stringify(before.value)}`,
		),
		true,
	);
	assert.equal(
		await browser.evaluate(`(() => {
		const form = ${formExpr}; const r = form.getBoundingClientRect();
		return r.left >= 0 && r.right <= innerWidth && form.scrollWidth <= form.clientWidth + 1;
	})()`),
		true,
	);
}

async function captureSheet(browser: Browser, directory: string) {
	const modal = '[data-sheet-frame="modal"]';
	await browser.call("Emulation.setDeviceMetricsOverride", {
		width: DESKTOP.width,
		height: DESKTOP.height,
		deviceScaleFactor: 2,
		mobile: false,
	});
	await browser.settled(modal);
	const box = await browser.box(modal);
	const clip = {
		x: Math.floor(box.x) - 12,
		y: Math.floor(box.y) - 12,
		width: Math.ceil(box.width) + 24,
		height: Math.ceil(box.height) + 24,
		scale: 1,
	};
	assert.ok(
		clip.x >= 0 && clip.y >= 0 && clip.x + clip.width <= DESKTOP.width && clip.y + clip.height <= DESKTOP.height,
	);
	await mkdir(directory, { recursive: true });
	for (const scheme of ["light", "dark"] as const) {
		if (scheme === "dark") await checkFormTheme(browser, full, true);
		await browser.evaluate(
			"document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))",
		);
		const shot = (await browser.call("Page.captureScreenshot", { format: "png", clip })) as { data: string };
		await writeFile(
			join(directory, `decisions-sheet${scheme === "dark" ? "-dark" : ""}.png`),
			Buffer.from(shot.data, "base64"),
		);
	}
	await checkFormTheme(browser, full, false);
}

it(
	"uses chat, the native sheet and mobile Inbox; the subagent reads the final answer in its own model input",
	{ skip: BROWSER_SKIP, timeout: 115_000 },
	async () => {
		const tmp = await mkdtemp(join(tmpdir(), "decision-requests-browser-"));
		try {
			const root = join(tmp, "catalogue");
			await stagePlugin(root, "decisions");
			const capture = await stageModelCapture(tmp);
			const page = await openPage(
				{
					plugins: [root, capture.pluginDir, TEST_MODEL_PROVIDER],
					as: owner,
					viewport: DESKTOP,
					colorScheme: "light",
				},
				ctx,
			);
			const { server, browser, as } = page;
			try {
				assert.deepEqual(server.errors, []);
				const { pi } = await thingsStore(server.host, ctx);
				const sub = await testModelProvider(
					server,
					{
						workspace: pi,
						by: as,
						name: "Branch fixture",
						script: [
							call(
								`return tools.rcarmo__decisions__ask_person(${JSON.stringify({ about: "Subagent review", questions: [{ question: "Name the backup room" }], look: [{ name: "Room list", at: "javascript:inert()" }] })});`,
							),
							"Subagent is waiting.",
							"Subagent got the reply.",
						],
					},
					ctx,
				);
				const provider = await testModelProvider(
					server,
					{
						workspace: pi,
						by: as,
						name: "Main fixture",
						script: [
							call(`
					await tools.pi__subagents__tools__spawn({ name: 'branch', task: 'Ask for the backup room', wait: true, model: ${JSON.stringify({ provider: sub, model, thinking })}, tools: ['codemode', 'rcarmo__decisions'] });
					return tools.rcarmo__decisions__ask_person(${JSON.stringify({ about: "Workshop booking", summary: "Pick a time and note any room needs before I book it.", questions: [{ question: "Which time?", choices: ["Morning", "Afternoon"], suggested: ["Afternoon"] }, { question: "What does the room need?" }] })});`),
							"Main is waiting.",
							"Main got a partial reply.",
						],
					},
					ctx,
				);
				const { workspace } = await server.host.root(
					async (c) =>
						makeWorkspace(
							await c.get(Things, {}),
							SessionWorkspace,
							{
								workspace: pi,
								by: { kind: "person", person: as.person },
								name: "Workshop planning",
								input: { model: { provider, model, thinking }, location: null },
							},
							c,
						),
					ctx,
				);
				const session = sessionOf(workspace);
				const route = (piece: readonly string[] = []) =>
					targetPath(
						[pi, workspace],
						{ kind: "workspace", workspace },
						{ kind: "app", app: "pi.coding.app" as ViewId },
						piece,
					);
				const admin = await server.client(as, ctx);
				const requests = () =>
					admin.root(async (c) => (await c.get(RequestInbox, {})).actionablePage({ limit: 10 }, c), ctx);
				const read = (request: RequestId) =>
					admin.root(async (c) => (await c.get(Request, { request })).read!({}, c), ctx);
				await page.open(route());
				await admin.root(
					async (c) =>
						(await c.get(AgentConversation, { session, conversation: ROOT_CONVERSATION })).submit!(
							{
								parts: ["Start fixture"],
								requestId: "browser fixture",
								whenBusy: "followUp",
							},
							c,
						),
					ctx,
				);
				await browser.wait(noDisabled(inForm(compact, "[data-kurowire-send]")));
				const offered = (await requests()).rows;
				assert.equal(offered.length, 2);
				const main = offered.find((row) => row.description === "Workshop booking")!;
				const branch = offered.find((row) => row.description === "Subagent review")!;
				assert.equal(main.conversation?.key, ROOT_CONVERSATION);
				assert.ok(branch.conversation?.key && branch.conversation.key !== ROOT_CONVERSATION);
				await browser.type(inForm(compact, '[data-question-id="q2"] textarea'), "Room needs step-free access.");
				await checkFormTheme(browser, compact, true);
				const openButton = inForm(compact, "[data-decision-open-full]");
				await browser.wait(noDisabled(openButton));
				await browser.evaluate(`${find(openButton)}.focus()`);
				await browser.enter();
				await browser.wait(
					`${find(inForm(full, '[data-question-id="q2"] textarea'))}?.value === 'Room needs step-free access.'`,
				);
				await checkFormTheme(browser, full, false);
				if (process.env.PI_ROAM_SHOTS) await captureSheet(browser, process.env.PI_ROAM_SHOTS);
				await browser.escape();
				await browser.wait(`!${find(full)} && ${find(compact)}?.contains(document.activeElement)`);

				// Use the choice by keyboard. Typed words in another row stay private until explicitly sent.
				const words = inForm(compact, '[data-question-id="q2"] textarea');
				await browser.evaluate(`(() => { const el = ${find(words)}; el.focus(); el.select(); })()`);
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: "Backspace",
					code: "Backspace",
					windowsVirtualKeyCode: 8,
				});
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyUp",
					key: "Backspace",
					code: "Backspace",
					windowsVirtualKeyCode: 8,
				});
				const afternoon = find(inForm(compact, '[data-choice="Afternoon"] input'));
				await browser.evaluate(`${afternoon}.focus()`);
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: " ",
					code: "Space",
					windowsVirtualKeyCode: 32,
				});
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyUp",
					key: " ",
					code: "Space",
					windowsVirtualKeyCode: 32,
				});
				await browser.wait(`${afternoon}.checked`);
				await browser.click(inForm(compact, "[data-kurowire-send]"));
				await browser.wait(
					`document.body.innerText.includes('Main got a partial reply.') && !${find(inForm(compact, '[data-question-id="q1"]'))}`,
				);
				assert.equal((await read(main.request)).canAnswer, true);

				await browser.size(PHONE);
				await page.open(route(["~inbox"]));
				await browser.click(`[data-coding-inbox-row="${branch.request}"]`);
				await browser.wait(noDisabled(inForm(full, "textarea")));
				assert.match(await browser.text(full), /Room list.*javascript:inert\(\)/s);
				assert.equal(await browser.evaluate(`!!${find(inForm(full, "a"))}`), false);
				await browser.type(inForm(full, "textarea"), "North Hall");
				await checkFormTheme(browser, full, true);
				await checkFormTheme(browser, full, false);
				await browser.click(inForm(full, "[data-kurowire-send]"));
				await browser.wait(
					`!${find(`[data-coding-inbox-row="${branch.request}"]`)} && !!${find(`[data-coding-inbox-row="${main.request}"]`)}`,
				);
				const settled = await read(branch.request);
				assert.equal(settled.outcome?.kind, "resolved");
				assert.equal(JSON.stringify(settled.outcome).includes("North Hall"), false);

				const branchKey = branch.conversation!.key as ConversationKey;
				const branchEntries = () =>
					admin.root(
						async (c) =>
							(await c.get(AgentConversation, { session, conversation: branchKey })).entries!({ limit: 80 }, c),
						ctx,
					);
				let sawReply = false;
				for (let i = 0; i < 80 && !sawReply; i++) {
					sawReply = JSON.stringify(await branchEntries()).includes("Subagent got the reply.");
					if (!sawReply) await new Promise((done) => setTimeout(done, 75));
				}
				assert.ok(sawReply);
				const captured = await capture.captured();
				const own = captured.filter(({ conversation }) => conversation === branchKey);
				assert.equal(own.length > 0 && JSON.stringify(own).includes("North Hall"), true);
				assert.equal(
					captured.some(
						({ conversation, messages }) =>
							conversation === ROOT_CONVERSATION && JSON.stringify(messages).includes("North Hall"),
					),
					false,
				);
				assert.equal(
					captured.some(
						({ conversation, messages }) =>
							conversation === ROOT_CONVERSATION && JSON.stringify(messages).includes("Afternoon"),
					),
					true,
				);
				assert.equal(JSON.stringify(captured).includes("Room needs step-free access."), false);

				// Archive the exact branch: a retry cannot re-route into main.
				await admin.root(async (c) => {
					const access = await c.get(SessionAccess, { session, callerKey: callerKey(as) });
					const own = await until(access.answer, Boolean, c);
					assert.ok(own);
					const ref = await c.get(AgentKind.contract, { workspace, thing: ids.thing(own.agentThing, AgentKind) });
					await ref.archiveAgent!({ conversation: branchKey, archived: true }, c);
				}, ctx);
				const outcome = await server.host.root(
					async (c) =>
						(await c.get(decisions.delivery, { session })).deliver(
							{
								request: branch.request,
								sequence: 2,
								conversation: branchKey,
								person: as.person,
								name: as.name,
								text: "archived test message",
							},
							c,
						),
					ctx,
				);
				assert.equal(outcome, "gone");
				assert.equal(JSON.stringify(await branchEntries()).includes("archived test message"), false);
				assert.deepEqual(await browser.leave(), []);
				assert.deepEqual(browser.errors, []);
			} finally {
				await page.close(ctx);
			}
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	},
);
