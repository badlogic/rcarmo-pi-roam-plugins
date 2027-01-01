import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchOptions } from "playwright";

// Playwright's pinned Chromium archive layouts. Use its manifest (not a hardcoded
// revision) to locate the archive, and only consider binaries launch() can use.
const executables: Record<string, [headlessShell: string, chromium: string]> = {
	"linux-x64": ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux64/chrome"],
	"linux-arm64": ["chrome-linux/headless_shell", "chrome-linux/chrome"],
	"darwin-x64": [
		"chrome-headless-shell-mac-x64/chrome-headless-shell",
		"chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
	],
	"darwin-arm64": [
		"chrome-headless-shell-mac-arm64/chrome-headless-shell",
		"chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
	],
	"win32-x64": ["chrome-headless-shell-win64/chrome-headless-shell.exe", "chrome-win64/chrome.exe"],
};

type ChromiumCacheFiles = { shell?: string; chromium?: string };

function isExecutable(path: string) {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function findBookBrowserCache(dirs: readonly string[], files: ChromiumCacheFiles) {
	for (const dir of dirs) {
		if (files.shell && isExecutable(join(dir, files.shell))) return { dir };
		if (files.chromium && isExecutable(join(dir, files.chromium))) return { dir, channel: "chromium" as const };
	}
}

function installedChromiumFiles(): ChromiumCacheFiles {
	const { platform, arch } = process;
	const paths = executables[`${platform}-${platform === "win32" ? "x64" : arch}`];
	if (!paths) return {};
	const requireFromPlaywright = createRequire(fileURLToPath(import.meta.resolve("playwright/package.json")));
	const manifestPath = join(dirname(requireFromPlaywright.resolve("playwright-core/package.json")), "browsers.json");
	const { browsers } = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		browsers: { name: string; revision: string }[];
	};
	const chromium = browsers.find(({ name }) => name === "chromium")?.revision;
	const shell = browsers.find(({ name }) => name === "chromium-headless-shell")?.revision;
	return {
		shell: shell ? join(`chromium_headless_shell-${shell}`, paths[0]) : undefined,
		chromium: chromium ? join(`chromium-${chromium}`, paths[1]) : undefined,
	};
}

function defaultCache() {
	const home = homedir();
	const parent =
		process.platform === "darwin"
			? join(home, "Library", "Caches")
			: process.platform === "win32"
				? process.env.LOCALAPPDATA || join(home, "AppData", "Local")
				: process.env.XDG_CACHE_HOME || join(home, ".cache");
	return resolve(process.env.INIT_CWD || process.cwd(), parent, "ms-playwright");
}

/** Choose a cache before importing Playwright, which configures its registry on import. */
export function configureBookBrowserCache(): Pick<LaunchOptions, "channel"> {
	const explicit = process.env.PLAYWRIGHT_BROWSERS_PATH;
	const files = installedChromiumFiles();
	if (explicit) {
		if (explicit === "0") return {};
		const dir = resolve(process.env.INIT_CWD || process.cwd(), explicit);
		const channel = findBookBrowserCache([dir], files)?.channel;
		return channel ? { channel } : {};
	}
	const dirs = [
		defaultCache(),
		"/tmp/technical-manual/cache/ms-playwright",
		"/workspace/bin/pw-browsers",
		"/workspace/tmp/technical-manual/cache/ms-playwright",
	];
	const match = findBookBrowserCache(dirs, files);
	if (match && match.dir !== dirs[0]) process.env.PLAYWRIGHT_BROWSERS_PATH = match.dir;
	return match?.channel ? { channel: match.channel } : {};
}
