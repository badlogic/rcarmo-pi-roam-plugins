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

it("arbitrates a second finger before a control and drops edits even on capture failure", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 800, height: 600, phone: false } });
	page.render(
		<div data-stage>
			<div style={{ height: 32, width: 80, overflowY: "auto" }}>
				<div style={{ height: 160 }}>Content</div>
			</div>
			<button type="button">Toggle</button>
		</div>,
	);
	const target = await page.screen.findByText("Content"),
		scroller = target.parentElement!,
		stage = scroller.parentElement!,
		button = await page.screen.findByText("Toggle");
	const trace: string[] = [];
	const contact = (el: HTMLElement, type: string, id: number, at: number, y: number) => {
		const e = new PointerEvent(`pointer${type}`, {
			pointerType: "touch",
			pointerId: id,
			isPrimary: id === 1,
			clientY: y,
			bubbles: true,
			cancelable: true,
		});
		Object.defineProperty(e, "timeStamp", { value: at });
		el.dispatchEvent(e);
	};
	button.addEventListener("pointerdown", (e) => {
		trace.push("control");
		e.stopPropagation();
	});
	const detach = attachGestures(stage, {
		wheel: "grid",
		camera: { panBy: () => trace.push("pan"), zoomBy: () => trace.push("pinch") },
		touchDrag: () => () => {
			trace.push("drag");
			return true;
		},
		onStart: () => trace.push("drop"),
		onEnd: (cancelled) => trace.push(cancelled ? "cancel" : "end"),
	});
	try {
		contact(button, "down", 1, 0, 30);
		contact(button, "up", 1, 10, 30);
		contact(target, "down", 1, 50, 45);
		contact(target, "move", 1, 100, 20);
		contact(target, "up", 1, 110, 20);
		assert.equal(scroller.scrollTop, 25);
		assert.deepEqual(trace.splice(0), ["control"]);
		contact(target, "down", 1, 200, 40);
		contact(target, "move", 1, 650, 15);
		// Synthetic pointers cannot be captured in Chromium. Navigation must still drop the held write.
		contact(button, "down", 2, 680, 80);
		contact(target, "up", 1, 720, 15);
		assert.deepEqual(trace, ["drag", "drop", "cancel"]);
	} finally {
		detach();
	}
});

it("cancels a held grid drag before a focused control handles Escape, but leaves idle inputs alone", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 800, height: 600, phone: false } });
	page.render(
		<>
			<div data-stage>Stage</div>
			<input aria-label="Outside" defaultValue="draft" />
		</>,
	);
	const stage = await page.screen.findByText("Stage"),
		field = await page.screen.findByLabelText("Outside");
	const trace: string[] = [];
	const detach = attachGestures(stage, {
		wheel: "grid",
		camera: { panBy() {}, zoomBy() {} },
		touchDrag: () => () => {
			trace.push("drag");
			return true;
		},
		onEnd: (cancelled) => trace.push(cancelled ? "cancel" : "end"),
	});
	const contact = (type: string, ms: number, y: number) => {
		const e = new PointerEvent(`pointer${type}`, {
			bubbles: true,
			cancelable: true,
			pointerType: "touch",
			pointerId: 1,
			isPrimary: true,
			clientY: y,
		});
		Object.defineProperty(e, "timeStamp", { value: ms });
		stage.dispatchEvent(e);
	};
	const pressEscape = (isComposing = false) =>
		field.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", isComposing, bubbles: true, cancelable: true }),
		);
	field.addEventListener("keydown", (e) => {
		trace.push(e.defaultPrevented ? "handled" : "native");
		e.stopPropagation();
	});
	try {
		field.focus();
		assert.ok(pressEscape());
		assert.deepEqual(trace.splice(0), ["native"]);
		contact("down", 0, 0);
		contact("move", 400, 40);
		assert.equal(pressEscape(), false);
		contact("up", 500, 40);
		assert.deepEqual(trace.splice(0), ["drag", "cancel", "handled"]);
		assert.equal(stage.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true })), false);
		assert.ok(pressEscape());
		contact("down", 600, 0);
		contact("move", 1000, 40);
		assert.ok(pressEscape(true), "composition keeps Escape even when the drop is disarmed");
		contact("up", 1100, 40);
		assert.deepEqual(trace.splice(0), ["native", "drag", "cancel", "native"]);
		assert.ok(document.activeElement === field);
	} finally {
		detach();
	}
	assert.ok(pressEscape());
});
