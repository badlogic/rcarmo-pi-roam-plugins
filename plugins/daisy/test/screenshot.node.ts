import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export async function captureDaisyPane() {
	const directory = process.env.DAISY_SHOTS;
	if (!directory) return;
	const browser = testBrowser();
	await browser.call("Emulation.setDeviceMetricsOverride", {
		width: 760,
		height: 990,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await browser.evaluate("document.fonts.ready");
	for (const scheme of ["light", "dark"] as const) {
		await browser.colorScheme(scheme);
		await browser.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
		await browser.screenshot(join(directory, `daisy-pane${scheme === "dark" ? "-dark" : ""}.png`));
	}
}
