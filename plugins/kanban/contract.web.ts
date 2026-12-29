// Web-only side-part token and route shape for `rcarmo.kanban` (`~side/rcarmo.kanban.pane[/<machine>/<path…>]`).

import { checkValue, isFullPath, pathSegments, segmentsPath } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { plugin, type RouteShape } from "@earendil-works/pi-roam/v1/web";
import { encodeKanbanShowSpot, isKanbanBoardPath, type KanbanSpot } from "./contract.ts";

export { encodeKanbanShowSpot } from "./contract.ts";

const kanbanWeb = plugin("rcarmo.kanban");

export const KanbanPane = kanbanWeb.sidePart<KanbanSpot | undefined>("pane");

export const kanbanPaneRoute: RouteShape<KanbanSpot | undefined> = {
	parse: (segments) => {
		if (segments.length === 0 || (segments.length === 1 && segments[0] === "")) {
			return { value: undefined, inner: [] };
		}
		// Single encoded segment emitted by `Shows.showPart({ value: "<machine>::<fullPath>" })`.
		if (segments.length === 1 && segments[0]!.includes("::")) {
			const sep = segments[0]!.indexOf("::");
			const machineRaw = segments[0]!.slice(0, sep);
			const pathRaw = segments[0]!.slice(sep + 2);
			if (checkValue(MachineId, machineRaw) === undefined && isFullPath(pathRaw) && isKanbanBoardPath(pathRaw)) {
				return {
					value: { machine: machineRaw as MachineId, path: pathRaw },
					inner: [],
				};
			}
			return undefined;
		}

		const [machine, ...names] = segments;
		if (machine === undefined || checkValue(MachineId, machine) !== undefined) {
			return undefined;
		}
		const path = segmentsPath(names);
		if (path === undefined || !isFullPath(path) || !isKanbanBoardPath(path)) {
			return undefined;
		}
		return { value: { machine: machine as MachineId, path }, inner: [] };
	},
	format: (spot) => {
		if (!spot) return [];
		if (typeof spot === "string") return spot ? [spot] : [];
		return [spot.machine, ...pathSegments(spot.path)];
	},
};

export function kanbanPaneKey(spot: KanbanSpot | undefined): string {
	return spot ? encodeKanbanShowSpot(spot) : "";
}
