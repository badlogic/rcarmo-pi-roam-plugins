import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";
export async function capture(view: "pane" | "form" | "settings", width: number, scheme: "dark" | "light") {
	const dir = process.env.SYNCTHING_SCREENSHOTS;
	if (dir) await testBrowser().screenshot(join(dir, `${view}-${width}-${scheme}.png`));
}
