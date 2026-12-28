// Native delegation replaces the input author. Bind verified run participants to the one carrier that delivers it.
import { checkValue } from "@earendil-works/pi-roam/v1";
import { conversationKey, InputAuthor, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	type CommitPublication,
	type ConversationId,
	defineDoc,
	LiveDoc,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type Tx,
	type Wrap,
} from "@earendil-works/pi-roam/v1/worker";

export const SPAWN = "pi__subagents__tools__spawn";
export const SEND = "pi__subagents__tools__send";
const REPORTER = "pi.subagents.reporter";
const REPORTER_VERSION = 1;

type Person = Extract<InputAuthor, { kind: "person" }>;
type ConversationAuthor = Extract<InputAuthor, { kind: "conversation" }>;
// An empty set means verified autonomous inputs; null means that at least one input lacks evidence.
type Origin = Person[] | null;
type Invocation = { conversationId: ConversationId; taskId: TaskId };
type Receipt = { to: ConversationId; author: ConversationAuthor; people: Person[] };
const CarrierOrigin = defineDoc<{ receipt: Receipt | null }>({
	kind: "rcarmo.powertoys.subagent-model-origin",
	version: 1,
	scope: "task",
	initial: () => ({ receipt: null }),
	checkpointWhen: () => false,
});

export const subagentModelOriginWraps = (reports: ModelReportOrigins): Wrap[] =>
	[SPAWN, SEND].map((name) => ({
		kind: "tool",
		tool: name,
		wrap: (tool) => ({
			...tool,
			execute(args, api, ctx) {
				return tool.execute(
					args,
					withMethod(api, "commit", (change, context, options) =>
						api.commit(
							async (tx) => {
								const people = await activeModelOrigin(tx, api, reports);
								if (people === null) return change(tx);
								return change(
									withMethod(tx, "createTask", async (task, input, taskOptions) => {
										const id = await tx.createTask(task, input, taskOptions);
										if (
											task.definition.name === REPORTER &&
											task.definition.version === REPORTER_VERSION &&
											(taskOptions.conversationId === undefined ||
												taskOptions.conversationId === api.conversationId)
										) {
											const carrier = carrierTarget(input, api.conversationId);
											if (carrier !== null)
												(await tx.doc(CarrierOrigin, id)).receipt = { ...carrier, people };
										}
										return id;
									}),
								);
							},
							context,
							options,
						),
					),
					ctx,
				);
			},
		}),
	}));

// Forward methods with their original receiver and keep live getters such as api.models live.
function withMethod<T extends object, K extends keyof T>(source: T, key: K, replacement: T[K]): T {
	return new Proxy(source, {
		get(target, property) {
			if (property === key) return replacement;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function carrierTarget(input: unknown, from: ConversationId): Omit<Receipt, "people"> | null {
	if (input === null || typeof input !== "object" || !("to" in input) || !("author" in input)) return null;
	const { to, author } = input;
	if (typeof to !== "number" || !Number.isSafeInteger(to) || to <= 0 || checkValue(InputAuthor, author) !== undefined)
		return null;
	const sender = author as InputAuthor;
	return sender.kind === "conversation" && sender.conversation === conversationKey(from)
		? { to: to as ConversationId, author: sender }
		: null;
}

function deliveryTask(input: SubmissionRecord): TaskId | undefined {
	const delivery = input.notify;
	if (delivery === undefined) return;
	const attempt = delivery.key === "settled-1" ? 1 : delivery.key === "settled-2" ? 2 : undefined;
	if (attempt !== undefined && input.requestId === `subagent:${delivery.taskId}:${attempt}`) return delivery.taskId;
}

async function carrierOrigin(tx: Tx, input: SubmissionRecord, author: ConversationAuthor): Promise<Origin> {
	const id = deliveryTask(input);
	if (id === undefined) return null;
	const task = await tx.task(id);
	if (task?.kind !== REPORTER || task.version !== REPORTER_VERSION || task.state.status === "terminal") return null;
	const carrier = carrierTarget(task.input, task.conversationId);
	if (carrier?.to !== input.conversationId || !sameAuthor(carrier.author, author)) return null;
	const { receipt } = await tx.doc(CarrierOrigin, task.id);
	if (receipt?.to !== carrier.to || !sameAuthor(receipt.author, author)) return null;
	return receipt.people.map(({ kind, person, name }) => ({ kind, person, name }));
}

function sameAuthor(a: ConversationAuthor, b: ConversationAuthor): boolean {
	return a.conversation === b.conversation && a.name === b.name && a.main === b.main;
}

// A native report has no request ID or notify link. Observe its admission in the reporter's own terminal commit,
// and keep the *complete* co-settlement batch from the answer it carried (one carrier can report a shared answer).
// This evidence is worker-local. A gap or an ambiguous publication is not proof of an autonomous turn.
type DoneInput = Extract<SubmissionRecord, { type: "input"; status: "done" }>;
type SettledOrigin = { input: DoneInput; carrier?: Receipt };
type ReportOrigin = { to: ConversationId; from: ConversationId; name: string; batch: SettledOrigin[] };
const REPORT_WINDOW = 512;
const MAX_REPORT_DEPTH = 8;
type ReportRead = { remaining: number };

export class ModelReportOrigins {
	readonly #carriers = new Map<TaskId, Receipt>();
	readonly #settled = new Map<TaskId, SettledOrigin[]>();
	readonly #reports = new Map<SubmissionId, ReportOrigin>();

	clear(): void {
		this.#carriers.clear();
		this.#settled.clear();
		this.#reports.clear();
	}

	observe({ changes }: CommitPublication): void {
		const batches = new Map<DoneInput["answer"], SettledOrigin[]>();
		const admissions: SubmissionRecord[] = [];
		const terminals = [];
		for (const change of changes) {
			if (change.type === "submission" && change.value.type === "input") {
				const input = change.value;
				if (input.status === "done") {
					const batch = batches.get(input.answer) ?? [];
					const id = deliveryTask(input);
					const carrier = id === undefined ? undefined : this.#carriers.get(id);
					batch.push({ input, ...(carrier === undefined ? {} : { carrier }) });
					batches.set(input.answer, batch);
				} else if (
					(input.status === "placed" || input.status === "queued") &&
					input.requestId === undefined &&
					input.notify === undefined
				) {
					admissions.push(input);
				}
			} else if (
				change.type === "task" &&
				change.value.kind === REPORTER &&
				change.value.version === REPORTER_VERSION &&
				change.value.state.status === "terminal"
			) {
				terminals.push(change.value);
			} else if (
				change.type === "document" &&
				change.kind === "change" &&
				change.record.kind === CarrierOrigin.definition.kind &&
				change.version === CarrierOrigin.definition.version &&
				change.record.scope.kind === "task"
			) {
				const { receipt } = change.value as { receipt: Receipt | null };
				if (receipt != null) retain(this.#carriers, change.record.scope.taskId, receipt);
			}
		}
		for (const batch of batches.values()) {
			if (batch.length > REPORT_WINDOW) continue;
			for (const { input, carrier } of batch) {
				const id = deliveryTask(input);
				if (id !== undefined && carrier?.to === input.conversationId) retain(this.#settled, id, batch);
			}
		}
		for (const task of terminals) {
			const batch = this.#settled.get(task.id);
			this.#settled.delete(task.id);
			this.#carriers.delete(task.id);
			if (terminals.length !== 1 || admissions.length !== 1 || batch === undefined) continue;
			const result = task.state.status === "terminal" ? task.state.outcome : undefined;
			if (result?.status !== "completed" || result.result !== null) continue;
			const carrier = carrierTarget(task.input, task.conversationId);
			const name = (task.input as { name?: unknown }).name;
			const [report] = admissions;
			if (carrier === null || typeof name !== "string" || report?.conversationId !== task.conversationId) continue;
			// No match by display name, message text, destination's current run, or latest input.
			retain(this.#reports, report.id, { to: report.conversationId, from: carrier.to, name, batch });
		}
	}

	async forInput(
		tx: Tx,
		input: SubmissionRecord,
		author: Extract<InputAuthor, { kind: "subagent" }>,
		depth: number,
		budget: ReportRead,
	): Promise<Origin> {
		if (
			depth >= MAX_REPORT_DEPTH ||
			author.outcome !== "answered" ||
			input.requestId !== undefined ||
			input.notify !== undefined
		)
			return null;
		const proof = this.#reports.get(input.id);
		if (
			proof?.to !== input.conversationId ||
			author.conversation !== conversationKey(proof.from) ||
			author.name !== proof.name
		)
			return null;
		const people = new Map<string, Person>();
		for (const { input: settled, carrier } of proof.batch) {
			if (budget.remaining-- <= 0 || settled.conversationId !== proof.from) return null;
			const origin = await inputOrigin(tx, settled, this, depth + 1, budget, carrier);
			if (origin === null) return null;
			for (const person of origin) people.set(person.person, person);
		}
		return [...people.values()];
	}
}

function retain<K, V>(map: Map<K, V>, key: K, value: V): void {
	map.set(key, value);
	if (map.size > REPORT_WINDOW) map.delete(map.keys().next().value!);
}

type PlacedInput = Extract<SubmissionRecord, { type: "input"; status: "placed" }>;
async function inputOrigin(
	tx: Tx,
	input: PlacedInput | DoneInput,
	reports: ModelReportOrigins,
	depth: number,
	budget: ReportRead,
	carrier?: Receipt,
): Promise<Origin> {
	const entry = await tx.entry(input.entry);
	if (entry?.conversationId !== input.conversationId || entry.model?.[0]?.role !== "user") return null;
	const author = inputAuthor(entry);
	if (author === undefined || checkValue(InputAuthor, author) !== undefined) return null;
	if (author.kind === "person" && marked(input.requestId, `sessions:${author.person}:`)) {
		// AgentConversation.submit binds the marker and author to its authenticated Send caller.
		return [author];
	}
	if (author.kind === "plugin" && marked(input.requestId, `inputs:plugin:${author.plugin}:`)) return [];
	if (author.kind === "subagent") return reports.forInput(tx, input, author, depth, budget);
	if (author.kind !== "conversation") return null;
	if (input.status === "placed") return carrierOrigin(tx, input, author);
	return carrier?.to === input.conversationId && sameAuthor(carrier.author, author) ? carrier.people : null;
}

export async function activeModelOrigin(tx: Tx, api: Invocation, reports: ModelReportOrigins): Promise<Origin> {
	const run = (await tx.doc(LiveDoc, api.conversationId)).run;
	if (!run || run.inputs.length === 0) return null;
	// Code Mode adds one or more task owners. Never borrow another generation's participants.
	let taskId: TaskId | undefined = api.taskId;
	while (taskId !== undefined && taskId !== run.taskId) {
		const task = await tx.task(taskId);
		if (task?.conversationId !== api.conversationId) return null;
		taskId = task.owner;
	}
	if (taskId !== run.taskId) return null;
	const people = new Map<string, Person>();
	const budget = { remaining: REPORT_WINDOW };
	for (const id of run.inputs) {
		const input = await tx.submission(id);
		if (input?.type !== "input" || input.status !== "placed" || input.conversationId !== api.conversationId)
			return null;
		const origin = await inputOrigin(tx, input, reports, 0, budget);
		if (origin === null) return null;
		for (const person of origin) people.set(person.person, person);
	}
	return [...people.values()];
}

function marked(id: string | undefined, prefix: string): boolean {
	return id?.startsWith(prefix) === true && id.length > prefix.length;
}
