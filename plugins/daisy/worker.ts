// Worker facet for `rcarmo.daisy`: read-only Code Mode tools. The worker never
// execs or reaches a machine itself — scans go through the server service, which
// enforces Work access on the target machine for the calling agent.

import {
	arr,
	bool,
	contribute,
	defineFacet,
	int,
	lit,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { DaisyTargetSchema, MAX_DEPTH, ScanSummarySchema } from "./contract.ts";
import { DaisyService } from "./own.ts";
import { DaisyPaneCloseRequests, serveDaisyPaneClose } from "./pane-close.worker.ts";
import { daisyPlugin } from "./plugin.ts";

const NAMESPACE = "rcarmo__daisy";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveDaisyPaneClose(host);
	contribute(host, daisyPlugin.id("tools"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const targetsTool = defineTool({
			name: `${NAMESPACE}__storage__targets`,
			description:
				"Lists machines Daisy can scan in this session's workspace (This device, SSH hosts, Radius and Hydra machines, any machine kind), with access and last-seen status. Read-only.",
			parameters: obj({}),
			structuredOutputSchema: obj({ targets: arr(DaisyTargetSchema, { max: 500 }) }),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered({
					targets: await chord(
						async (ctx) => (await ctx.get(DaisyService, {})).targets({ workspace: session }, ctx),
						context,
					),
				}),
		});

		const scanTool = defineTool({
			name: `${NAMESPACE}__storage__scan`,
			description:
				"Scans storage use below a folder on a machine and returns the total, method (du allocated usage or walk apparent size), capacity when known, warnings and the largest entries. Requires Work access on the machine. Read-only; nothing is deleted or changed. Use rcarmo__daisy__storage__targets first to find machine ids. Root may be ~ for the machine account's home or an absolute path.",
			parameters: obj({
				machine: str({ min: 1, max: 200 }),
				root: opt(str({ min: 1, max: 1024 })),
				depth: opt(int({ min: 1, max: MAX_DEPTH })),
				ignoreDefaults: opt(bool()),
				extraIgnores: opt(arr(str({ min: 1, max: 200 }), { max: 50 })),
				oneFileSystem: opt(bool()),
			}),
			structuredOutputSchema: ScanSummarySchema,
			replay: "safe",
			execute: async (args, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(DaisyService, {})).scanSummary(
								{
									scanId: `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
									workspace: session,
									machine: args.machine,
									root: args.root ?? "~",
									...(args.depth !== undefined ? { depth: args.depth } : {}),
									...(args.ignoreDefaults !== undefined ? { ignoreDefaults: args.ignoreDefaults } : {}),
									...(args.extraIgnores !== undefined ? { extraIgnores: args.extraIgnores } : {}),
									...(args.oneFileSystem !== undefined ? { oneFileSystem: args.oneFileSystem } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const openPaneTool = defineTool({
			name: `${NAMESPACE}__pane__open`,
			description:
				"Open the Daisy storage sunburst side-pane beside the conversation for everyone viewing this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: daisyPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: `${NAMESPACE}__pane__close`,
			description:
				"Request closing any open Daisy side-pane tabs in this session. Returns requested: true; a tab with unsaved state may stay open.",
			parameters: obj({}),
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(DaisyPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ requested: true as const });
			},
		});

		const extension = defineExtension({
			name: daisyPlugin.id("hooks"),
			namespace: {
				name: NAMESPACE,
				description:
					"Daisy storage sunburst: list scannable machines, scan storage use on any of them (read-only), and open or close the Daisy pane.",
			},
			tools: [targetsTool, scanTool, openPaneTool, closePaneTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
