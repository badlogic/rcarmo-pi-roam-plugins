import { type Command, useCommandKeys, useKeyMatch } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";
import { mindmapPlugin } from "./plugin.ts";

function binding(id: string, title: Parameters<typeof messages.message>[0], ...keys: string[]): Command {
	return {
		id: mindmapPlugin.id(id),
		title: messages.message(title),
		searchTerms: [messages.message("paneTitle")],
		keys,
	};
}
export const navigationCommands = {
	select: binding("select", "select", "v"),
	hand: binding("hand", "hand", "h"),
	all: binding("select-all", "selectAll", "mod+a"),
	fit: binding("fit", "zoomFit", "shift+1", "f"),
	branch: binding("fit-selection", "fitBranch", "shift+2", "b"),
	zoomIn: binding("zoom-in", "zoomIn", "mod+=", "=", "shift+=", "mod+shift+="),
	zoomOut: binding("zoom-out", "zoomOut", "mod+-", "-"),
	reset: binding("zoom-reset", "zoomReset", "mod+0", "0"),
	fold: binding("collapse", "collapseBranch", "c"),
	foldAll: binding("collapse-all", "foldAll", "shift+c"),
	tidy: binding("tidy", "tidy", "shift+t"),
};
// Like other focus-local widgets, take single-step bindings only inside the canvas, never in text controls.
function useBinding(command: Command) {
	return { match: useKeyMatch(command), label: useCommandKeys(command) ?? "" };
}
export function useNavigationKeys() {
	const c = navigationCommands;
	return {
		select: useBinding(c.select),
		hand: useBinding(c.hand),
		all: useBinding(c.all),
		fit: useBinding(c.fit),
		branch: useBinding(c.branch),
		zoomIn: useBinding(c.zoomIn),
		zoomOut: useBinding(c.zoomOut),
		reset: useBinding(c.reset),
		fold: useBinding(c.fold),
		foldAll: useBinding(c.foldAll),
		tidy: useBinding(c.tidy),
	};
}
