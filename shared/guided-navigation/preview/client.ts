import { AGENT, ANN, type Cam, guide, type Rect } from "../fixtures.ts";
import { createGuidedNavigation, type GuideActor, type GuideHost } from "../guided.ts";
import { PREVIEW_LABELS as labels } from "../labels.ts";

type Place = { readonly rect: Rect } | { readonly card: string };
type Where = { readonly cam: Cam } | { readonly card: string };

const WORLD = { w: 480, h: 240 };
const VIEW = { width: 240, height: 120 };
const RECTS: Record<string, Rect> = {
	Checkout: { x: 270, y: 20, w: 150, h: 60 },
};
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export default function mount(root: HTMLElement) {
	const q = <T extends Element>(selector: string) => root.querySelector<T>(selector)!;
	const view = q<HTMLElement>("[data-gn-view]");
	const board = q<HTMLElement>(".gn-board");
	const status = q<HTMLOutputElement>("[data-gn-status]");
	let cam: Cam = { x: 0, y: 0, zoom: 2 };
	const draw = () => {
		const w = VIEW.width / cam.zoom;
		const h = VIEW.height / cam.zoom;
		view.style.setProperty("--x", `${(cam.x / WORLD.w) * 100}%`);
		view.style.setProperty("--y", `${(cam.y / WORLD.h) * 100}%`);
		view.style.setProperty("--w", `${(w / WORLD.w) * 100}%`);
		view.style.setProperty("--h", `${(h / WORLD.h) * 100}%`);
	};
	const lit = (card?: string) => {
		for (const li of board.querySelectorAll<HTMLElement>("li")) {
			if (li.dataset.card === card) li.dataset.lit = "";
			else delete li.dataset.lit;
		}
	};
	const scroll = 0;
	const host: GuideHost<Place, Where, { cam: Cam; scroll: number }> = {
		scope: () => "preview",
		resolve: (place) => {
			if ("card" in place)
				return board.querySelector(`[data-card="${place.card}"]`) ? { card: place.card } : undefined;
			const { rect } = place;
			const zoom = Math.min(VIEW.width / rect.w, VIEW.height / rect.h, 4);
			return {
				cam: {
					zoom,
					x: rect.x + rect.w / 2 - VIEW.width / 2 / zoom,
					y: rect.y + rect.h / 2 - VIEW.height / 2 / zoom,
				},
			};
		},
		capture: () => ({ cam, scroll }),
		reveal: (to) => {
			if ("cam" in to) {
				cam = to.cam;
				draw();
			} else {
				const li = board.querySelector<HTMLElement>(`[data-card="${to.card}"]`)!;
				// Scroll the board's own box: never the page, never focus.
				board.scrollTo({ top: li.offsetTop - board.offsetTop - 6, behavior: reduce() ? "instant" : "smooth" });
				lit(to.card);
			}
		},
		restore: (memory) => {
			cam = memory.cam;
			draw();
			board.scrollTo({ top: memory.scroll, behavior: reduce() ? "instant" : "smooth" });
			lit();
			return true;
		},
	};
	const nav = createGuidedNavigation(host, { self: "me" });
	const panels = [...root.querySelectorAll<HTMLElement>("[data-state]")];
	const render = () => {
		// A pressed button leaves with its panel: focus goes to the next action in view, else to where the person began.
		const hadFocus = panels.some((panel) => panel.contains(document.activeElement));
		const { offer, following, back, status: last } = nav.getState();
		const now = offer ? "offer" : following ? "following" : back ? "moved" : "idle";
		for (const panel of panels) panel.hidden = panel.dataset.state !== now;
		const text = offer
			? labels.offer(offer.guide.by, offer.guide.label)
			: following
				? labels.following(following)
				: last?.kind === "returned"
					? labels.returned
					: back
						? labels.moved(back.by)
						: "Nothing offered";
		status.value = text;
		const visible = panels.find((p) => !p.hidden)!;
		visible.querySelector("[data-guide-text]")!.textContent = text === "Nothing offered" ? "" : text;
		if (hadFocus && !visible.contains(document.activeElement)) {
			(visible.querySelector<HTMLElement>("button") ?? q<HTMLElement>("[data-offer]")).focus({
				preventScroll: true,
			});
		}
	};
	nav.subscribe(render);
	// Enable the real buttons of each state through delegation.
	root.addEventListener("click", (event) => {
		const target = (event.target as Element).closest<HTMLElement>("button");
		if (!target) return;
		const guideOffer = nav.getState().offer?.guide.by;
		if (target.hasAttribute("data-guide-show")) void nav.show();
		else if (target.hasAttribute("data-guide-dismiss")) nav.dismiss();
		else if (target.hasAttribute("data-guide-follow") && guideOffer) nav.follow(guideOffer);
		else if (target.hasAttribute("data-guide-stop")) nav.stopFollowing();
		else if (target.hasAttribute("data-guide-back")) nav.back();
		else if (target.dataset.offer === "ann") offer(ANN, { rect: RECTS.Checkout! }, "Checkout");
		else if (target.dataset.offer === "pi") offer(AGENT, { card: "Ship" }, "Ship");
		else if (target.dataset.offer === "hand") {
			cam = { ...cam, x: (cam.x + 90) % 300 };
			draw();
			nav.navigated();
		}
	});
	function offer(by: GuideActor, anchor: Place, label: string) {
		nav.receive(guide(by, anchor, { scope: "preview", label }));
	}
	draw();
	render();
}
