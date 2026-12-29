// Worker facet for `rcarmo.kanban`: exposes pane-only `rcarmo__kanban__board__open` (`Shows.showPart`)
// and `rcarmo__kanban__board__close` (`{ requested: true }`). Agents cannot read drafts or write boards here;
// each viewer's browser checks its own live machine and path access via `KanbanService`.

import {
	contribute,
	defineFacet,
	invalid,
	isFullPath,
	lit,
	obj,
	opt,
	type PiRoamPrincipal,
	resolvedPath,
	str,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { encodeKanbanShowSpot, isKanbanBoardPath, KANBAN_PANE_ID } from "./contract.ts";
import { KanbanPaneCloseRequests, serveKanbanPaneClose } from "./pane-close.worker.ts";
import { kanbanPlugin } from "./plugin.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveKanbanPaneClose(host);

	contribute(host, kanbanPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);

		const openTool = defineTool({
			name: "rcarmo__kanban__board__open",
			description:
				"Open an existing .kanban.md board in the Kanban side-pane for viewers of this session. Each viewer checks their own machine and file access.",
			parameters: obj({
				path: str({ min: 1, max: 4096 }),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				opened: lit(true),
				machine: MachineId,
				path: str(),
			}),
			replay: "safe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				const open = harness.value;
				const convLoc = open ? await open.location(conversationKey(api.conversationId), context) : undefined;
				const resolvedMachine = explicitMachine ?? convLoc?.machine;
				if (!resolvedMachine) {
					throw invalid("args", "rcarmo.kanban: session has no active machine; pass `machine` explicitly.");
				}

				const sameMachine = !explicitMachine || explicitMachine === convLoc?.machine;
				let full: string | undefined;
				if (isFullPath(path)) {
					full = resolvedPath(path, "") ?? path;
				} else if (sameMachine && convLoc?.folder) {
					full = resolvedPath(convLoc.folder, path) ?? undefined;
				}
				if (!full || !isFullPath(full)) {
					throw invalid(
						"args",
						"rcarmo.kanban: relative `path` requires an active working folder on the target machine.",
					);
				}
				if (!isKanbanBoardPath(full)) {
					throw invalid("args", 'rcarmo.kanban: `path` must end with ".kanban.md".');
				}

				if (sameMachine && api.env) {
					const canonical = await api.env.canonicalPath(full, context);
					if (!canonical.ok) {
						throw invalid("args", `Could not resolve board "${full}": ${canonical.error.message}`);
					}
					if (!isKanbanBoardPath(canonical.value)) {
						throw invalid("args", "Board path changes format through a symbolic link.");
					}
					const info = await api.env.fileInfo(canonical.value, context);
					if (!info.ok || info.value.kind !== "file") {
						throw invalid("args", "Expected an existing .kanban.md regular file.");
					}
					full = canonical.value;
				}

				const encoded = encodeKanbanShowSpot({ machine: resolvedMachine, path: full });
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: KANBAN_PANE_ID, value: encoded }, ctx),
					context,
				);

				return answered({
					opened: true as const,
					machine: resolvedMachine,
					path: full,
				});
			},
		});

		const closeTool = defineTool({
			name: "rcarmo__kanban__board__close",
			description:
				"Request closing clean Kanban side-panes in this session, optionally targeting an exact .kanban.md `path`.",
			parameters: obj({
				path: opt(str({ min: 1, max: 2048 })),
			}),
			structuredOutputSchema: obj({
				requested: lit(true),
			}),
			replay: "unsafe",
			execute: async ({ path }, api, context) => {
				let target = path;
				if (path !== undefined) {
					if (!isFullPath(path)) {
						const abs = await api.env?.absolutePath(path, context);
						if (!abs?.ok) {
							throw invalid("args", "Relative path requires an active working folder.");
						}
						target = abs.value;
					}
					if (target && !isKanbanBoardPath(target)) {
						throw invalid("args", 'rcarmo.kanban: `path` must end with ".kanban.md".');
					}
					if (target && api.env) {
						const canonical = await api.env.canonicalPath(target, context);
						if (canonical.ok && isKanbanBoardPath(canonical.value)) {
							target = canonical.value;
						}
					}
				}

				await chord(
					async (ctx) =>
						(await ctx.get(KanbanPaneCloseRequests, {})).close(
							{ ...(target === undefined ? {} : { target }) },
							ctx,
						),
					context,
				);
				return answered({ requested: true as const });
			},
		});

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: kanbanPlugin.id("extension"),
				namespace: {
					name: "rcarmo__kanban",
					description: "Open or request closing .kanban.md boards in the Kanban session side-pane.",
				},
				tools: [openTool, closeTool],
			}),
		]);
	});
});
