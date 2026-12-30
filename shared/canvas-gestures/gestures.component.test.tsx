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

it("keeps grid swipes with their first scroll owner until a 200 ms pause", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 800, height: 600, phone: false } });
	page.render(
		<div data-stage>
			<div style={{ height: 32, width: 80, overflowY: "auto" }}>
				<div style={{ height: 160 }}>Scroll</div>
			</div>
		</div>,
	);
	const target = await page.screen.findByText("Scroll");
	const scroller = target.parentElement!,
		stage = scroller.parentElement!;
	const moves: number[] = [];
	const detach = attachGestures(stage, { wheel: "grid", camera: { panBy: (_x, y) => moves.push(y), zoomBy() {} } });
	const wheel = (el: HTMLElement, at: number) => {
		const event = new WheelEvent("wheel", { deltaY: 14, bubbles: true, cancelable: true });
		Object.defineProperty(event, "timeStamp", { value: at });
		el.dispatchEvent(event);
		return event.defaultPrevented;
	};
	try {
		scroller.scrollTop = scroller.scrollHeight;
		assert.equal(wheel(target, 10), false);
		assert.equal(wheel(stage, 100), true);
		assert.deepEqual(moves, []);
		assert.equal(wheel(stage, 320), true);
		let hits = 0;
		target.addEventListener("wheel", () => hits++);
		assert.equal(wheel(target, 400), true);
		assert.equal(hits, 0);
		assert.deepEqual(moves, [-14, -14]);
		assert.equal(wheel(target, 620), false);
		assert.equal(hits, 1);
	} finally {
		detach();
	}
});
