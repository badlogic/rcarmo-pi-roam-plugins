// Worker facet for `rcarmo.kanban`: exposes pane-only `rcarmo__kanban__board__open` (`Shows.showPart`)
// and `rcarmo__kanban__board__close` (`{ requested: true }`). Agents cannot read drafts or write boards here;
// each viewer's browser checks its own live machine and path access via `KanbanService`.

import {
	bool,
	checkValue,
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
import { conversationKey, ShownPart } from "@earendil-works/pi-roam/v1/harness";
import { chord, defineExtension, type ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { encodeKanbanShowSpot, isKanbanBoardPath, KANBAN_PANE_ID, type KanbanSpot } from "./contract.ts";
import { KanbanPaneCloseRequests, serveKanbanPaneClose } from "./pane-close.worker.ts";
import { kanbanPlugin } from "./plugin.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveKanbanPaneClose(host);

	contribute(host, kanbanPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);

		const resolveBoardTarget = async (options: {
			readonly path: string;
			readonly explicitMachine: MachineId | undefined;
			readonly conversationId: Parameters<typeof conversationKey>[0];
			readonly env: ExecutionEnv | undefined;
			readonly requireExisting: boolean;
			readonly context: Parameters<ExecutionEnv["canonicalPath"]>[1];
		}): Promise<KanbanSpot> => {
			const { path, explicitMachine, conversationId, env, requireExisting, context } = options;
			const open = harness.value;
			const convLoc = open ? await open.location(conversationKey(conversationId), context) : undefined;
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

			// Never canonicalise against `api.env` when targeting a different machine!
			if (sameMachine && env) {
				const canonical = await env.canonicalPath(full, context);
				if (canonical.ok) {
					if (!isKanbanBoardPath(canonical.value)) {
						throw invalid("args", "Board path changes format through a symbolic link.");
					}
					if (requireExisting) {
						const info = await env.fileInfo(canonical.value, context);
						if (!info.ok || info.value.kind !== "file") {
							throw invalid("args", "Expected an existing .kanban.md regular file.");
						}
					}
					full = canonical.value;
				} else if (requireExisting) {
					throw invalid("args", `Could not resolve board "${full}": ${canonical.error.message}`);
				}
			}

			return { machine: resolvedMachine, path: full };
		};

		const openTool = defineTool({
			name: "rcarmo__kanban__board__open",
			description:
				"Open a .kanban.md board beside the conversation for viewers of this session without taking focus. Each viewer checks their own machine and file access.",
			parameters: obj({
				path: str({ min: 1, max: 4096 }),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				opened: lit(true),
				machine: MachineId,
				path: str(),
				pickerFallback: opt(bool()),
			}),
			replay: "safe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				const spot = await resolveBoardTarget({
					path,
					explicitMachine,
					conversationId: api.conversationId,
					env: api.env,
					requireExisting: true,
					context,
				});

				const encoded = encodeKanbanShowSpot(spot);
				const fitsShownPart = checkValue(ShownPart, { part: KANBAN_PANE_ID, value: encoded }) === undefined;
				const wireValue = fitsShownPart ? encoded : "";
				if (checkValue(ShownPart, { part: KANBAN_PANE_ID, value: wireValue }) !== undefined) {
					throw invalid("args", "rcarmo.kanban: unable to encode Kanban pane open request.");
				}

				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: KANBAN_PANE_ID, value: wireValue }, ctx),
					context,
				);

				return answered({
					opened: true as const,
					machine: spot.machine,
					path: spot.path,
					...(!fitsShownPart ? { pickerFallback: true as const } : {}),
				});
			},
		});

		const closeTool = defineTool({
			name: "rcarmo__kanban__board__close",
			description:
				"Request closing clean Kanban side-panes in this session, optionally targeting an exact .kanban.md `path` (and `machine`).",
			parameters: obj({
				path: opt(str({ min: 1, max: 4096 })),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				requested: lit(true),
			}),
			replay: "unsafe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				if (path === undefined && explicitMachine !== undefined) {
					throw invalid(
						"args",
						"rcarmo.kanban: pass `path` when targeting `machine`, or omit both to close all clean Kanban tabs.",
					);
				}

				const target =
					path === undefined
						? undefined
						: await resolveBoardTarget({
								path,
								explicitMachine,
								conversationId: api.conversationId,
								env: api.env,
								requireExisting: false,
								context,
							});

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
