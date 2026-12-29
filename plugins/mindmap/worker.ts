import {
	bool,
	checkValue,
	contribute,
	defineFacet,
	type FacetHost,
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
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { encodeMindmapShowSpot, isMindmapPath, MINDMAP_PANE_ID } from "./contract.ts";
import { MindmapPaneCloseRequests, serveMindmapPaneClose } from "./pane-close.worker.ts";
import { mindmapPlugin } from "./plugin.ts";

function stripLeadingAt(raw: string): string {
	const trimmed = raw.trim();
	return trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
}

export default defineFacet((host: FacetHost<PiRoamPrincipal>) => {
	serveMindmapPaneClose(host);
	contribute(host, mindmapPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);

		const openTool = defineTool({
			name: "rcarmo__mindmap__pane__open",
			description:
				"Open the Mindmap session side-pane in the background without stealing focus, optionally at an existing .mindmap.yaml or .mindmap.yml file. When a path exceeds Pi Roam's 200-character Shows limit, opens the Mindmap path picker (`pickerFallback: true`). Each viewer's browser checks their own machine and path access.",
			parameters: obj({
				path: opt(str({ min: 1, max: 2048 })),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				opened: lit(true),
				machine: opt(MachineId),
				path: opt(str()),
				pickerFallback: opt(bool()),
			}),
			replay: "safe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				const open = harness.value;
				const convLoc = open ? await open.location(conversationKey(api.conversationId), context) : undefined;

				if (path === undefined) {
					const barePayload = { part: MINDMAP_PANE_ID, value: "" };
					const bareErr = checkValue(ShownPart, barePayload);
					if (bareErr !== undefined) {
						throw invalid("args", `rcarmo.mindmap: invalid Shows payload: ${String(bareErr)}`);
					}
					await chord(async (ctx) => (await ctx.get(Shows, {})).showPart(barePayload, ctx), context);
					const resolvedMachine = explicitMachine ?? convLoc?.machine;
					return answered({
						opened: true as const,
						...(resolvedMachine ? { machine: resolvedMachine } : {}),
					});
				}

				const cleaned = stripLeadingAt(path);
				if (!isMindmapPath(cleaned)) {
					throw invalid("args", "rcarmo.mindmap: expected a .mindmap.yaml or .mindmap.yml file path.");
				}

				const resolvedMachine = explicitMachine ?? convLoc?.machine;
				if (!resolvedMachine) {
					throw invalid("args", "rcarmo.mindmap: conversation has no active machine; pass `machine` explicitly.");
				}

				const sameMachine = !explicitMachine || explicitMachine === convLoc?.machine;
				let fullPath: string | undefined;
				if (isFullPath(cleaned)) {
					fullPath = resolvedPath(cleaned, "") ?? cleaned;
				} else if (sameMachine && convLoc?.folder) {
					fullPath = resolvedPath(convLoc.folder, cleaned) ?? cleaned;
				} else if (sameMachine && api.env) {
					const abs = await api.env.absolutePath(cleaned, context);
					if (abs.ok) fullPath = abs.value;
				}

				if (!fullPath || !isFullPath(fullPath)) {
					throw invalid(
						"args",
						"rcarmo.mindmap: relative `path` requires an active working folder on the target machine.",
					);
				}

				if (sameMachine && api.env) {
					const canonical = await api.env.canonicalPath(fullPath, context);
					if (!canonical.ok) {
						throw invalid("args", "rcarmo.mindmap: expected an existing mind map file.");
					}
					if (!isMindmapPath(canonical.value)) {
						throw invalid("args", "rcarmo.mindmap: path resolves through a symbolic link to a non-mindmap file.");
					}
					const info = await api.env.fileInfo(canonical.value, context);
					if (!info.ok || info.value.kind !== "file") {
						throw invalid("args", "rcarmo.mindmap: expected an existing mind map file.");
					}
					fullPath = canonical.value;
				}

				const encoded = encodeMindmapShowSpot({
					machine: resolvedMachine,
					path: fullPath,
				});
				const directPayload = { part: MINDMAP_PANE_ID, value: encoded };
				const pickerFallback = checkValue(ShownPart, directPayload) !== undefined;
				const payload = pickerFallback ? { part: MINDMAP_PANE_ID, value: "" } : directPayload;
				const fallbackCheck = checkValue(ShownPart, payload);
				if (fallbackCheck !== undefined) {
					throw invalid("args", `rcarmo.mindmap: invalid Shows payload: ${String(fallbackCheck)}`);
				}

				await chord(async (ctx) => (await ctx.get(Shows, {})).showPart(payload, ctx), context);

				return answered({
					opened: true as const,
					machine: resolvedMachine,
					path: fullPath,
					...(pickerFallback ? { pickerFallback: true } : {}),
				});
			},
		});

		const closeTool = defineTool({
			name: "rcarmo__mindmap__pane__close",
			description:
				"Request closing clean Mindmap side-panes in this session, optionally scoped to `machine` and/or an exact `path`. Leaves tabs with unsaved edits or in-flight saves open.",
			parameters: obj({
				path: opt(str({ min: 1, max: 2048 })),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				requested: lit(true),
			}),
			replay: "unsafe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				const open = harness.value;
				const convLoc = open ? await open.location(conversationKey(api.conversationId), context) : undefined;

				let targetMachine = explicitMachine;
				let targetPath: string | undefined;

				if (path !== undefined) {
					const resolvedMachine = explicitMachine ?? convLoc?.machine;
					if (!resolvedMachine) {
						throw invalid(
							"args",
							"rcarmo.mindmap: closing by `path` requires an active machine or explicit `machine`.",
						);
					}
					targetMachine = resolvedMachine;
					const sameMachine = !explicitMachine || explicitMachine === convLoc?.machine;
					const cleaned = stripLeadingAt(path);

					if (isFullPath(cleaned)) {
						targetPath = resolvedPath(cleaned, "") ?? cleaned;
					} else if (sameMachine && convLoc?.folder) {
						targetPath = resolvedPath(convLoc.folder, cleaned) ?? cleaned;
					} else if (sameMachine && api.env) {
						const abs = await api.env.absolutePath(cleaned, context);
						if (!abs.ok) {
							throw invalid(
								"args",
								"rcarmo.mindmap: relative `path` requires an active working folder on the target machine.",
							);
						}
						targetPath = abs.value;
					} else {
						throw invalid(
							"args",
							"rcarmo.mindmap: relative `path` for another machine requires an absolute path.",
						);
					}

					if (sameMachine && api.env) {
						const canonical = await api.env.canonicalPath(targetPath, context);
						if (canonical.ok) targetPath = canonical.value;
					}
				}

				await chord(
					async (ctx) =>
						(await ctx.get(MindmapPaneCloseRequests, {})).close(
							{
								...(targetMachine === undefined ? {} : { machine: targetMachine }),
								...(targetPath === undefined ? {} : { path: targetPath }),
							},
							ctx,
						),
					context,
				);

				return answered({ requested: true as const });
			},
		});

		const extension = defineExtension({
			name: mindmapPlugin.id("extension"),
			namespace: {
				name: "rcarmo__mindmap",
				description: "Open or request closing .mindmap.yaml and .mindmap.yml files in the Mindmap session pane.",
			},
			tools: [openTool, closeTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
