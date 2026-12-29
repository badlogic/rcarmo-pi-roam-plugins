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
	wheel?: "zoom" | "trackpad";
	threshold?: number;
	/** Opt in to intercepting Ctrl-wheel, which may otherwise be browser zoom. */
	allowCtrlWheel?: boolean;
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
	const finish = (cancelled: boolean) => {
		const had = started;
		started = false;
		origin = undefined;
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
		if (points.size === 1) origin = { x: e.clientX, y: e.clientY };

		if (points.size === 2) {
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
		finish(false);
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
	const blur = () => finish(true);
	const wheel = (e: WheelEvent) => {
		if (
			e.defaultPrevented ||
			protectedTarget(e.target) ||
			!(options.wheelAccepts?.(e) ?? options.accepts?.(e) ?? true) ||
			e.metaKey ||
			(e.ctrlKey && !options.allowCtrlWheel)
		)
			return;
		if (![e.deltaX, e.deltaY, e.clientX, e.clientY].every(Number.isFinite)) return;
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? element.clientHeight : 1;
		if (!Number.isFinite(unit) || unit <= 0) return;
		const dx = Math.max(-1000, Math.min(1000, e.deltaX * unit));
		const dy = Math.max(-1000, Math.min(1000, e.deltaY * unit));
		if (options.wheel === "trackpad" && !e.ctrlKey) {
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
		element.removeEventListener("keydown", key);
		element.ownerDocument.defaultView?.removeEventListener("blur", blur);
	};
}
