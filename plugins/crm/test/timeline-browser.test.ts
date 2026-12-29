// Standalone HTML in Chromium: geometry, accessible names, theme and local interaction.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { BROWSER_SKIP, Browser, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { renderTimeline, validateSnapshot } from "../timeline-render.ts";

it(
	"keeps search, keyboard focus and the selected kind on live theme changes at both widths",
	{ skip: BROWSER_SKIP },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "roam-crm-timeline-"));
		let page: Browser | undefined;
		try {
			page = await Browser.start();
			const html = join(root, "timeline.html");
			await writeFile(
				html,
				renderTimeline(
					validateSnapshot({
						title: "Example timeline",
						generatedAt: "2026-09-10T12:00:00Z",
						timezone: "UTC",
						threads: [
							{
								id: "review",
								title: "Sample review correspondence",
								kind: "review",
								events: [
									{
										id: "one",
										occurredAt: "2026-09-01T10:00:00Z",
										direction: "out",
										type: "email",
										actor: "Taylor Example",
										summary: "Pitched a sample review",
										source: "crm",
										sourceId: 1,
									},
									{
										id: "two",
										occurredAt: "2026-09-02T12:00:00Z",
										direction: "in",
										type: "email",
										actor: "Riley Example",
										summary: "Confirmed delivery date",
										source: "crm",
										sourceId: 2,
									},
								],
							},
							{ id: "job", title: "Consultation about a job", kind: "job", events: [] },
						],
					}),
				),
				"utf8",
			);
			for (const viewport of [DESKTOP, { ...PHONE, width: 320 }]) {
				await page.size(viewport);
				await page.colorScheme("light");
				await page.open(pathToFileURL(html).href);
				await page.wait("document.querySelectorAll('#grid h2').length === 2");
				assert.equal(
					await page.text("#grid time"),
					await page.evaluate(
						`new Intl.DateTimeFormat(undefined,{timeZone:'UTC',year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date('2026-09-01T10:00:00Z'))`,
					),
				);
				assert.equal(await page.text("#grid .gap"), "1 d 2 h after previous");
				assert.equal(await page.text(".item.out .source"), "Outgoing · email · crm #1");
				assert.equal(await page.text('label[for="search"]'), "Search threads and summaries");
				await page.click("#filters button:nth-child(2)");
				await page.type("#search", "delivery");
				const light: string = await page.evaluate<string>("getComputedStyle(document.body).backgroundColor");
				for (const scheme of ["dark", "light"] as const) {
					await page.colorScheme(scheme);
					await page.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
					assert.equal(
						(await page.evaluate("getComputedStyle(document.body).backgroundColor")) === light,
						scheme === "light",
					);
					assert.equal(await page.evaluate("document.activeElement?.id"), "search");
					assert.equal(await page.evaluate("document.querySelector('#search').value"), "delivery");
					assert.equal(await page.text("#filters button[aria-pressed=true]"), "Review");
					assert.equal(await page.text("#shown"), "1 of 2 threads");
					assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
				}
			}
			assert.deepEqual(page.errors, []);
		} finally {
			try {
				await page?.close();
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		}
	},
);
