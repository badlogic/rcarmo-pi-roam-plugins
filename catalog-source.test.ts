import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);

describe("catalogue source checks", () => {
	test("never passes raw DOM nodes to assert.equal/notEqual/deepEqual in plugin tests (jsdom inspect OOM guard)", () => {
		const pluginsDir = join(ROOT, "plugins");
		const violations: string[] = [];

		const splitTopLevelArgs = (src: string): string[] => {
			const args: string[] = [];
			let depth = 0;
			let quote: string | null = null;
			let start = 0;
			for (let i = 0; i < src.length; i += 1) {
				const ch = src[i]!;
				if (quote) {
					if (ch === "\\") i += 1;
					else if (ch === quote) quote = null;
					continue;
				}
				if (ch === '"' || ch === "'" || ch === "`") {
					quote = ch;
					continue;
				}
				if (ch === "(" || ch === "[" || ch === "{") depth += 1;
				else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
				else if (ch === "," && depth === 0) {
					args.push(src.slice(start, i).trim());
					start = i + 1;
				}
			}
			const tail = src.slice(start).trim();
			if (tail) args.push(tail);
			return args;
		};

		const isRawDomNodeExpr = (expr: string): boolean => {
			if (expr.includes("===") || expr.includes("!==")) return false;
			if (
				/\.(?:length|textContent|innerHTML|outerHTML|value|id|tagName|nodeName|className|getAttribute|hasAttribute|style|dataset|disabled|checked|open|scrollTop|scrollLeft|clientWidth|clientHeight)\b/.test(
					expr,
				)
			) {
				return false;
			}
			return /\b(?:querySelector|closest|getElementById)\s*(?:<[^>]*>)?\s*\(|\.(?:parentElement|parentNode|nextElementSibling|previousElementSibling|firstElementChild|lastElementChild|activeElement)\b/.test(
				expr,
			);
		};

		for (const slug of readdirSync(pluginsDir).sort()) {
			const testDir = join(pluginsDir, slug, "test");
			if (!statSync(join(pluginsDir, slug)).isDirectory()) continue;
			let testFiles: string[] = [];
			try {
				testFiles = readdirSync(testDir).filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"));
			} catch {
				continue;
			}
			for (const file of testFiles.sort()) {
				const full = join(testDir, file);
				const src = readFileSync(full, "utf8");
				const assertRe = /assert\.(equal|strictEqual|notEqual|notStrictEqual|deepEqual|deepStrictEqual)\s*\(/g;
				for (const m of src.matchAll(assertRe)) {
					const openParenIdx = m.index! + m[0].length - 1;
					let depth = 1;
					let quote: string | null = null;
					let i = openParenIdx + 1;
					for (; i < src.length && depth > 0; i += 1) {
						const ch = src[i]!;
						if (quote) {
							if (ch === "\\") i += 1;
							else if (ch === quote) quote = null;
							continue;
						}
						if (ch === '"' || ch === "'" || ch === "`") quote = ch;
						else if (ch === "(") depth += 1;
						else if (ch === ")") depth -= 1;
					}
					const body = src.slice(openParenIdx + 1, i - 1);
					const args = splitTopLevelArgs(body).slice(0, 2);
					if (args.some(isRawDomNodeExpr)) {
						const line = src.slice(0, m.index!).split("\n").length;
						violations.push(
							`${slug}/test/${file}:${line}: assert.${m[1]}(${args.join(", ").replace(/\s+/g, " ")})`,
						);
					}
				}
			}
		}

		expect(violations).toEqual([]);
	});

	test("declares migrate iff preference version > 1 across all plugins", () => {
		const pluginsDir = join(ROOT, "plugins");
		const violations: string[] = [];

		for (const slug of readdirSync(pluginsDir).sort()) {
			const plugDir = join(pluginsDir, slug);
			if (!statSync(plugDir).isDirectory()) continue;
			for (const file of readdirSync(plugDir).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))) {
				const src = readFileSync(join(plugDir, file), "utf8");
				const prefRe = /\.preference(?:<[^>]+>)?\s*\(\s*["']([^"']+)["']\s*,\s*\{([\s\S]*?)\}\s*\)/g;
				for (const m of src.matchAll(prefRe)) {
					const prefName = m[1]!;
					const body = m[2]!;
					const verMatch = body.match(/\bversion\s*:\s*(\d+)\b/);
					if (!verMatch) continue;
					const version = Number(verMatch[1]);
					const hasMigrate = /\bmigrate\s*[:(]/.test(body);
					if (version > 1 !== hasMigrate) {
						violations.push(
							`${slug}/${file}: preference "${prefName}" has version=${version} and migrate=${hasMigrate}`,
						);
					}
				}
			}
		}

		expect(violations).toEqual([]);
	});
});
