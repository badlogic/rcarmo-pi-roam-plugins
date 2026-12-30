// Adapted from Kurowire v0.16.1 grid/stage.ts, grid/pointer.ts and grid/gestures.ts; see ../kurowire-MIT.txt.
import type { Point } from "../viewport/geometry.ts";

export interface Navigation {
	panBy(dx: number, dy: number): void;
	zoomBy(factor: number, at: Point): void;
}
export interface GestureOptions {
	camera: Navigation;
	/** Domain handlers have precedence: return false for nodes, tools, controls and nested scrollers. */
	accepts?(event: PointerEvent | WheelEvent): boolean;
	pointerAccepts?(event: PointerEvent): boolean;
	wheelAccepts?(event: WheelEvent): boolean;
	wheel?: "zoom" | "trackpad" | "grid";
	threshold?: number;
	/** Opt in to intercepting Ctrl-wheel, which may otherwise be browser zoom. */
	allowCtrlWheel?: boolean;
	/** A touch starting over a draggable item can join a pinch without taking its one-finger drag. */
	pinchOnly?(event: PointerEvent): boolean;
	onRelease?(velocity: Point): void;
	onStart?(): void;
	onEnd?(cancelled: boolean): void;
}
const protectedTarget = (target: EventTarget | null) =>
	target instanceof Element &&
	!!target.closest(
		'input,textarea,select,button,a,[contenteditable]:not([contenteditable="false"]),[data-canvas-gesture-ignore]',
	);
/** Attach only to the stage; dispose on unmount. No content edit callbacks are owned here. */
export function attachGestures(element: HTMLElement, options: GestureOptions): () => void {
	const points = new Map<number, Point>();
	let started = false,
		disposed = false;
	const local = (x: number, y: number): Point => {
		const r = element.getBoundingClientRect();
		return { x: x - r.left, y: y - r.top };
	};
	let origin: Point | undefined;
	let pinchOnly = false;
	let sample: { x: number; y: number; at: number } | undefined;
	let velocity: Point | undefined;
	const finish = (cancelled: boolean) => {
		const had = started;
		started = false;
		origin = undefined;
		sample = undefined;
		velocity = undefined;
		pinchOnly = false;
		const ids = [...points.keys()];
		points.clear();
		for (const id of ids) {
			if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
		}
		if (had) options.onEnd?.(cancelled);
	};
	const down = (e: PointerEvent) => {
		if (
			disposed ||
			e.defaultPrevented ||
			protectedTarget(e.target) ||
			!(options.pointerAccepts?.(e) ?? options.accepts?.(e) ?? true) ||
			(e.pointerType !== "touch" && e.button !== 0)
		)
			return;
		if (points.size && (e.pointerType !== "touch" || points.size >= 2)) return;
		points.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (points.size === 1) {
			origin = { x: e.clientX, y: e.clientY };
			pinchOnly = e.pointerType === "touch" && !!options.pinchOnly?.(e);
			if (e.pointerType === "touch") sample = { ...origin, at: e.timeStamp };
		}

		if (points.size === 2) {
			sample = undefined;
			velocity = undefined;
			for (const id of points.keys()) {
				try {
					element.setPointerCapture(id);
				} catch {
					finish(true);
					return;
				}
			}
			if (!started) {
				started = true;
				options.onStart?.();
			}
			origin = undefined;
		}
	};
	const move = (e: PointerEvent) => {
		const before = points.get(e.pointerId);
		if (!before) return;
		const old = [...points.values()];
		points.set(e.pointerId, { x: e.clientX, y: e.clientY });
		const now = [...points.values()];
		if (now.length === 2) {
			const middle = (a: Point[]) => ({ x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 });
			const a = middle(old),
				b = middle(now),
				distance = (p: Point[]) => Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
			options.camera.panBy(b.x - a.x, b.y - a.y);
			const d = distance(old);
			if (d > 0) options.camera.zoomBy(distance(now) / d, local(b.x, b.y));
			e.preventDefault();
			return;
		}
		if (pinchOnly) return;
		if (sample && e.timeStamp > sample.at) {
			const elapsed = Math.max(8, e.timeStamp - sample.at);
			velocity = { x: (e.clientX - sample.x) / elapsed, y: (e.clientY - sample.y) / elapsed };
			sample = { x: e.clientX, y: e.clientY, at: e.timeStamp };
		}
		if (!started && origin && Math.hypot(e.clientX - origin.x, e.clientY - origin.y) >= (options.threshold ?? 4)) {
			try {
				element.setPointerCapture(e.pointerId);
			} catch {
				finish(true);
				return;
			}
			started = true;
			options.onStart?.();
			options.camera.panBy(e.clientX - origin.x, e.clientY - origin.y);
		} else if (started) options.camera.panBy(e.clientX - before.x, e.clientY - before.y);
		if (started) e.preventDefault();
	};
	const up = (e: PointerEvent) => {
		if (!points.has(e.pointerId)) return;
		const release = started && sample && e.timeStamp - sample.at < 80 ? velocity : undefined;
		finish(false);
		if (release) options.onRelease?.(release);
	};
	const cancel = (e: PointerEvent) => {
		if (points.has(e.pointerId)) finish(true);
	};
	// Touch and pen may implicitly capture a child. Transferring that capture to the stage
	// bubbles a loss from the child, while the stage's own gesture is still active.
	const lost = (e: PointerEvent) => {
		if (e.target === element) cancel(e);
	};
	const key = (e: KeyboardEvent) => {
		if (e.key === "Escape" && points.size) {
			finish(true);
			e.preventDefault();
		}
	};
	// A trackpad can send the end of a pinch as an ordinary wheel swipe. Keep
	// swallowing the decaying tail, but release a fresh or reversed swipe immediately.
	let tail: { time: number; dx: number; dy: number } | undefined;
	let pinch: { scale: number; at: Point } | undefined;
	const blur = () => {
		tail = undefined;
		pinch = undefined;
		finish(true);
	};
	const nativePinch = (event: Event) => {
		if (protectedTarget(event.target) || !options.allowCtrlWheel) return;
		const e = event as UIEvent & { clientX: number; clientY: number; scale: number };
		event.preventDefault();
		if (points.size > 1) {
			pinch = undefined;
			return;
		}
		if (e.type === "gesturestart" && [e.clientX, e.clientY].every(Number.isFinite))
			pinch = { scale: 1, at: local(e.clientX, e.clientY) };
		if (pinch && Number.isFinite(e.scale) && e.scale > 0) {
			if (pinch.scale !== e.scale) options.camera.zoomBy(e.scale / pinch.scale, pinch.at);
			pinch.scale = e.scale;
			tail = { time: event.timeStamp, dx: 0, dy: 0 };
		}
		if (e.type === "gestureend") pinch = undefined;
	};
	const pinchEvents = options.wheel === "grid" ? ["gesturestart", "gesturechange", "gestureend"] : [];
	for (const name of pinchEvents) element.addEventListener(name, nativePinch, { passive: false });
	const wheel = (e: WheelEvent) => {
		if (
			e.defaultPrevented ||
			protectedTarget(e.target) ||
			!(options.wheelAccepts?.(e) ?? options.accepts?.(e) ?? true) ||
			(e.metaKey && options.wheel !== "grid") ||
			((e.ctrlKey || e.metaKey) && !options.allowCtrlWheel)
		)
			return;
		if (![e.deltaX, e.deltaY, e.clientX, e.clientY].every(Number.isFinite)) return;
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? element.clientHeight : 1;
		if (!Number.isFinite(unit) || unit <= 0) return;
		const dx = Math.max(-1000, Math.min(1000, e.deltaX * unit));
		const dy = Math.max(-1000, Math.min(1000, e.deltaY * unit));
		if (options.wheel === "grid") {
			if (pinch) {
				e.preventDefault();
				return;
			}
			if (!e.ctrlKey && !e.metaKey && tail) {
				const elapsed = e.timeStamp - tail.time;
				const continued =
					tail.dx === 0 && tail.dy === 0
						? elapsed < 200
						: elapsed < 80 &&
							dx * tail.dx + dy * tail.dy >= 0 &&
							Math.hypot(dx, dy) <= Math.hypot(tail.dx, tail.dy) * 1.5 + 4;
				tail = undefined;
				if (continued) {
					tail = { time: e.timeStamp, dx, dy };
					e.preventDefault();
					return;
				}
			}
			if (e.ctrlKey || e.metaKey) {
				if (!dy) return;
				tail = e.ctrlKey && Math.abs(dy) < 60 ? { time: e.timeStamp, dx: 0, dy: 0 } : undefined;
				options.camera.zoomBy(Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.01), local(e.clientX, e.clientY));
			} else if (e.shiftKey && !dx) options.camera.panBy(-dy, 0);
			else if (dx || dy) options.camera.panBy(-dx, -dy);
			else return;
		} else if (options.wheel === "trackpad" && !e.ctrlKey) {
			if (dx === 0 && dy === 0) return;
			options.camera.panBy(-dx, -dy);
		} else {
			if (dy === 0) return;
			options.camera.zoomBy(Math.exp(-dy * 0.002), local(e.clientX, e.clientY));
		}
		e.preventDefault();
	};
	element.addEventListener("pointerdown", down);
	const win = element.ownerDocument.defaultView;
	win?.addEventListener("pointermove", move);
	win?.addEventListener("pointerup", up);
	win?.addEventListener("pointercancel", cancel);
	element.addEventListener("lostpointercapture", lost);
	element.addEventListener("wheel", wheel, { passive: false });
	element.addEventListener("keydown", key);
	element.ownerDocument.defaultView?.addEventListener("blur", blur);
	return () => {
		if (disposed) return;
		disposed = true;
		finish(true);
		element.removeEventListener("pointerdown", down);
		win?.removeEventListener("pointermove", move);
		win?.removeEventListener("pointerup", up);
		win?.removeEventListener("pointercancel", cancel);
		element.removeEventListener("lostpointercapture", lost);
		element.removeEventListener("wheel", wheel);
		for (const name of pinchEvents) element.removeEventListener(name, nativePinch);
		element.removeEventListener("keydown", key);
		element.ownerDocument.defaultView?.removeEventListener("blur", blur);
	};
}
