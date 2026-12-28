import { allow, constant, defineFacet, deny, obj } from "@earendil-works/pi-roam/v1";
import { defineExtension, type ToolRegistration } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { fixture, Gate } from "./contract.ts";

export const MODELS = "pi__providers__model_provider__models";
export const WAIT = "fixture__model_selection__wait";

export default defineFacet((host, self) => {
	const releases = new Set<() => void>();
	host.serve(
		Gate,
		() => ({
			waiting: async ({ min }) => releases.size >= (min ?? 1),
			unblock: async ({ latest }) => {
				if (latest) [...releases].at(-1)?.();
				else for (const release of releases) release();
				return null;
			},
		}),
		{
			admit: (_args, principal) => constant(principal.kind === "server" ? allow({}) : deny("test-only control")),
		},
	);
	self.contribute(HarnessPlugins, [
		defineExtension<ToolRegistration>({
			name: fixture.id("controls"),
			tools: [
				defineTool({
					name: WAIT,
					direct: true,
					description: "Hold the test run until follow-ups are queued",
					parameters: obj({}),
					execute: async (_args, _api, context) => {
						const gate = Promise.withResolvers<void>();
						const end = () => gate.resolve();
						releases.add(end);
						context.abortSignal?.addEventListener("abort", end, { once: true });
						try {
							await gate.promise;
						} finally {
							context.abortSignal?.removeEventListener("abort", end);
							releases.delete(end);
						}
						return { output: [{ type: "text", text: "Released" }] };
					},
				}),
			],
			wraps: [
				...["pi__subagents__tools__spawn", "pi__subagents__tools__update"].map((name) => ({
					kind: "tool" as const,
					tool: name,
					wrap: direct,
				})),
				{
					kind: "tool",
					tool: MODELS,
					wrap: (tool) => ({
						...direct(tool),
						execute: async (args, api, ctx) =>
							(args as { query?: string }).query === "malformed"
								? {
										output: [{ type: "text", text: "unfiltered fixture sentinel" }],
										structuredOutput: { unexpected: true },
									}
								: tool.execute(args, api, ctx),
					}),
				},
			],
		}),
	]);
});

function direct(tool: ToolRegistration): ToolRegistration {
	const { deferred: _deferred, ...registration } = tool;
	return { ...registration, callers: ["model", "tools"] };
}
