// Match tool actions to their active run's placed inputs; never infer a person from the transcript or viewers.
import {
	allow,
	type Context,
	checkValue,
	constant,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	type SessionId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	InputAuthor,
	inputAuthor,
	ModelChoice,
} from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import {
	AgentDoc,
	chord,
	type HookApi,
	hook,
	LiveDoc,
	type TaskId,
	type ToolExecutionResult,
	ToolTask,
	uuidv7,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	CheckSubagentSelection,
	type ModelSelectionAction,
	type ModelSelectionDecision,
	OfferedModelRows,
	SubagentSelectionEvidence,
	UnverifiedSelection,
} from "./subagent-model-selection.ts";

const SPAWN = "pi__subagents__tools__spawn";
const MODEL_LIST = "pi__providers__model_provider__models";
const SEND = "pi__subagents__tools__send";
const CONFIGURE = "pi__sessions__session__configure";
const CHILD_MODEL =
	"PowerToys could not verify the originating model selection. Ask the main agent to update your model.";
const UPDATE = "pi__subagents__tools__update";
const UNVERIFIED = "PowerToys could not verify the model selection for this subagent action. Try from a new message.";
const LIST_ERROR = {
	isError: true,
	output: [
		{
			type: "text" as const,
			text: "PowerToys could not verify the model selection for this list. Try from a new message.",
		},
	],
};
const EXCLUDED = "PowerToys refused this subagent model because it is outside the active model selection.";

export function subagentModelSelectionHook(host: FacetHost<PiRoamPrincipal>) {
	const pending = new Map<string, { session: SessionId; read(): Promise<SubagentSelectionEvidence> }>();
	const allowed = allow({});
	const denied = deny("PowerToys subagent evidence is available only to the server");
	host.serve(
		SubagentSelectionEvidence,
		({ session }) => ({
			async read({ ticket }) {
				const gate = pending.get(ticket);
				if (gate?.session !== session) return UnverifiedSelection;
				pending.delete(ticket);
				return gate.read();
			},
		}),
		{
			admit: (_params, principal) => constant(principal.kind === "server" ? allowed : denied),
		},
	);
	async function decide(
		session: SessionId,
		open: () => OpenHarness | undefined,
		api: HookApi,
		action: ModelSelectionAction | { kind: "target"; name: string },
		settings: () => SessionSettings | null | undefined,
		context: Context,
	): Promise<ModelSelectionDecision> {
		const durable = open()?.durable;
		if (durable === undefined) return UnverifiedSelection;
		const ticket = uuidv7();
		const deadline = AbortSignal.timeout(8_000);
		const bound = withAbortSignal(
			context.abortSignal === undefined ? deadline : AbortSignal.any([deadline, context.abortSignal]),
			context,
		);
		pending.set(ticket, {
			session,
			read: () =>
				durable.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, api.conversationId);
					const run = live.run;
					if (!run || run.inputs.length === 0) return UnverifiedSelection;
					// Direct tools belong to the generation; Code Mode adds one or more task owners in between.
					// A background tool must not borrow a newer run's participants in the same conversation.
					let taskId: TaskId | undefined = api.taskId;
					while (taskId !== undefined && taskId !== run.taskId) {
						const task = await tx.task(taskId);
						if (task?.conversationId !== api.conversationId) return UnverifiedSelection;
						taskId = task.owner;
					}
					if (taskId !== run.taskId) return UnverifiedSelection;
					const people = new Map<string, Extract<InputAuthor, { kind: "person" }>>();
					for (const id of run.inputs) {
						const input = await tx.submission(id);
						if (
							input?.type !== "input" ||
							input.status !== "placed" ||
							input.conversationId !== api.conversationId
						)
							return UnverifiedSelection;
						const entry = await tx.entry(input.entry);
						if (entry?.conversationId !== api.conversationId || entry.model?.[0]?.role !== "user")
							return UnverifiedSelection;
						const author = inputAuthor(entry);
						if (author === undefined || checkValue(InputAuthor, author) !== undefined) return UnverifiedSelection;
						if (author.kind === "person" && marked(input.requestId, `sessions:${author.person}:`)) {
							// AgentConversation.submit binds both the marker and author to its authenticated Send caller.
							people.set(author.person, author);
						} else if (author.kind !== "plugin" || !marked(input.requestId, `inputs:plugin:${author.plugin}:`)) {
							// A non-person author alone does not establish autonomous work (e.g. delegated or resumed work).
							return UnverifiedSelection;
						}
					}
					if (people.size === 0) return { kind: "autonomous" };
					if (action.kind !== "target") return { kind: "people", people: [...people.values()], action };
					const known = settings();
					let target: ConversationKey | undefined;
					if (known?.known === true && !known.ended) {
						// Match native name resolution: first archived match unless a live match owns the name.
						for (const [key, row] of known.conversations) {
							if (row.name === action.name && (row.archived !== true || target === undefined)) target = key;
						}
					}
					const id = target === undefined ? undefined : conversationId(target);
					const applied =
						id !== undefined && (await tx.conversation(id)) !== undefined
							? (await tx.doc(AgentDoc, id)).model
							: undefined;
					const desired =
						target === undefined || known?.known !== true ? undefined : known.conversations.get(target)?.model;
					const model =
						desired?.provider === applied?.provider && desired?.model === applied?.modelId ? desired : undefined;
					return {
						kind: "people",
						people: [...people.values()],
						action: {
							kind: "deliver",
							name: action.name,
							...(target === undefined ? {} : { target }),
							...(model == null ? {} : { model }),
						},
					};
				}, bound),
		});
		try {
			return await chord(
				async (ctx) => (await ctx.get(CheckSubagentSelection, { session })).check({ ticket }, ctx),
				bound,
			);
		} finally {
			pending.delete(ticket);
		}
	}
	return (
		session: SessionId,
		open: () => OpenHarness | undefined,
		settings: () => SessionSettings | null | undefined,
	) =>
		hook(ToolTask, {
			async beforeTool(call, api, context) {
				const configure = call.name === CONFIGURE;
				const send = call.name === SEND;
				if (call.name !== SPAWN && call.name !== UPDATE && !configure && !send) return;
				const chosen = call.arguments.model;
				const to = call.arguments.to;
				if ((call.name === UPDATE || configure) && chosen === undefined) return;
				if (send && (typeof to !== "string" || to === "main")) return;
				const unknown = configure ? CHILD_MODEL : UNVERIFIED;
				try {
					if (send || configure) {
						const conversation = await open()?.durable.commit(
							(tx) => tx.conversation(api.conversationId),
							context,
						);
						if (conversation === undefined) return { block: unknown };
						// Top-level settings remain native; continued sibling messaging has no authenticated initiator.
						if ((configure && conversation.owner === undefined) || (send && conversation.owner !== undefined))
							return;
					}
					if (chosen != null && checkValue(ModelChoice, chosen) !== undefined) return { block: unknown };
					const model = chosen == null ? undefined : (chosen as ModelChoice);
					const action =
						send && typeof to === "string"
							? { kind: "target" as const, name: to }
							: { kind: "choose" as const, ...(model === undefined ? {} : { model }) };
					const result = await decide(session, open, api, action, settings, context);
					switch (result.kind) {
						case "unfiltered":
							return;
						case "checked":
							// Pass the exact default checked by the server, not a later default that has not been checked.
							if (send || model !== undefined) return;
							// Native configure ignores an accompanying thinking level on a null reset.
							if (configure) {
								const { thinking: _ignored, ...rest } = call.arguments;
								return { arguments: { ...rest, model: result.model } };
							}
							return { arguments: { ...call.arguments, model: result.model } };
						case "excluded":
							return { block: EXCLUDED };
						case "no-default":
							return {
								block: "PowerToys could not check an inherited model: choose an explicit offered model.",
							};
						case "unoffered":
							return { block: "That model is not offered in this session." };
						default:
							return { block: unknown };
					}
				} catch {
					context.abortSignal?.throwIfAborted();
					return { block: unknown };
				}
			},
			afterTool(call, result, api, context) {
				if (call.name !== MODEL_LIST || result.isError === true) return;
				return filterAgentModelList(result, (rows) =>
					decide(session, open, api, { kind: "list", rows }, settings, context),
				);
			},
		});
}

/** Native results have two channels. Replace both, including on failure, before Durable publishes either. */
export async function filterAgentModelList(
	result: ToolExecutionResult,
	filter: (rows: ProviderRows[]) => Promise<ModelSelectionDecision>,
): Promise<ToolExecutionResult | undefined> {
	try {
		if (checkValue(OfferedModelRows, result.structuredOutput) !== undefined) return LIST_ERROR;
		const decision = await filter(result.structuredOutput as ProviderRows[]);
		if (decision.kind === "unfiltered") return;
		if (decision.kind !== "listed") return LIST_ERROR;
		return {
			...result,
			structuredOutput: decision.rows,
			output: [{ type: "text", text: JSON.stringify(decision.rows) }],
		};
	} catch {
		// Durable reports and skips a throwing afterTool hook. Always replace the native output on failure.
		return LIST_ERROR;
	}
}

function marked(id: string | undefined, prefix: string): boolean {
	return id?.startsWith(prefix) === true && id.length > prefix.length;
}
