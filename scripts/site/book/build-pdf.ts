import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBook } from "./build-book.ts";
import { stageBookMarkup } from "./md2book.ts";
import { readStructure } from "./structure.ts";
import { stageBookGraphics } from "./theme.ts";
import { verifyBookCopy } from "./verify.ts";

const ROOT = resolve(import.meta.dir, "../../..");
export const BOOK_PDF = "pi-roam-architecture.pdf";
export const BOOK_PAGES = 32;

export function configureBookBrowserCache() {
	if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
	for (const dir of [
		"/tmp/technical-manual/cache/ms-playwright",
		"/workspace/bin/pw-browsers",
		"/workspace/tmp/technical-manual/cache/ms-playwright",
	]) {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		if (!entries.some((name) => name.startsWith("chromium"))) continue;
		process.env.PLAYWRIGHT_BROWSERS_PATH = dir;
		break;
	}
}

/** All transient inputs and PDF checks run outside the canonical source tree. */
export async function buildBookArtifacts() {
	configureBookBrowserCache();
	const stage = mkdtempSync(join(tmpdir(), "pi-roam-book-"));
	try {
		cpSync(join(ROOT, "book"), stage, { recursive: true });
		const memo = await Bun.file(join(stage, "memo.md")).text();
		const structure = readStructure(memo);
		const decorations = await stageBookGraphics(stage, structure);
		await stageBookMarkup(stage);
		const result = await buildBook(join(stage, "manual.json"));
		const { audit, pdfBytes, standaloneHtml, sourcesManifest } = result;
		verifyBookCopy(memo, sourcesManifest.claims, sourcesManifest.sources, standaloneHtml);
		if (
			!audit.passed ||
			audit.errors.length ||
			audit.warnings.length ||
			audit.layout.errors.length ||
			!audit.tagged ||
			audit.pages !== BOOK_PAGES ||
			String(audit.summaryPages) !== "2"
		) {
			throw new Error(
				`Book pagination audit failed: ${JSON.stringify({ pages: audit.pages, summary: audit.summaryPages, errors: audit.errors, warnings: audit.warnings })}`,
			);
		}
		if (
			!(audit.diagramMinimumPt >= 6.95) ||
			!audit.layout.fonts.length ||
			audit.layout.fonts.some((f: { status: string }) => f.status !== "loaded")
		)
			throw new Error("Book font audit failed");
		for (const page of audit.layout.pages) {
			if (page.kind === "body" && page.density < 0.33)
				throw new Error(`Sparse book page ${page.page}: ${page.density}`);
		}
		const pdftotext = Bun.which("pdftotext");
		if (pdftotext) {
			const pdfPath = join(stage, BOOK_PDF);
			writeFileSync(pdfPath, pdfBytes);
			const text = spawnSync(pdftotext, [pdfPath, "-"], { encoding: "utf8" });
			if (text.status !== 0) throw new Error(`Book text extraction failed: ${text.stderr}`);
			for (const phrase of [
				structure.meta.title,
				...structure.parts.map((part) => part.title),
				"Sources and versions",
			]) {
				if (!phrase || !text.stdout.includes(phrase)) throw new Error(`Searchable PDF text missing: ${phrase}`);
			}
		}
		return { ...result, structure, decorations };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

export type BookArtifacts = Awaited<ReturnType<typeof buildBookArtifacts>>;

export function publishBookPdf(out: string, pdfBytes: Uint8Array) {
	const dir = join(out, "book");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, BOOK_PDF), pdfBytes);
}

if (import.meta.main) {
	const { pdfBytes, audit, citedSources } = await buildBookArtifacts();
	publishBookPdf(join(ROOT, "docs"), pdfBytes);
	console.log(
		`Built docs/book/${BOOK_PDF}: ${audit.pages} pages, ${pdfBytes.length} bytes, ${citedSources.length} sources, ${audit.diagramMinimumPt.toFixed(2)} pt minimum diagram text.`,
	);
}
