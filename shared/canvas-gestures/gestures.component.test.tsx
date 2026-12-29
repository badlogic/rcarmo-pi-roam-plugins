import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { attachGestures } from "./gestures.ts";

it("keeps node clicks and controls separate from local canvas navigation", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 800, height: 600, phone: false } });
	let clicks = 0,
		zooms = 0;
	page.render(
		<div data-stage>
			<div data-node>Node</div>
			<button type="button">Control</button>
		</div>,
	);
	const node = await page.screen.findByText("Node");
	node.addEventListener("click", () => clicks++);
	const stage = node.closest<HTMLElement>("[data-stage]")!;
	const detach = attachGestures(stage, {
		camera: {
			panBy() {},
			zoomBy() {
				zooms++;
			},
		},
		pointerAccepts: () => true,
		wheelAccepts: () => true,
	});
	await page.user.click(node);
	assert.equal(clicks, 1);
	node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }));
	assert.equal(zooms, 1);
	stage
		.querySelector("button")!
		.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }));
	assert.equal(zooms, 1);
	detach();
	node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }));
	assert.equal(zooms, 1);
});
