// What a decision asks and what comes back, as plain data, and the rules for filling it in. No React, no Pi Roam, no I/O.
//
// Adapted from pasevin/kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650), MIT. Original files: questions/kept.ts
// (`MAX`, `MOST`, `isSaid`, `answeredBy`, `lineOf`, `replyText`, `skipText`, `checkMatter`) and questions/form.tsx
// (`withSuggested`). The full notice is in shared/kurowire-MIT.txt.
//
// Changed: the typebox schemas, `RequestId`, the request declaration and `invalid` errors are gone. Questions have stable ids,
// and a reply is keyed by them instead of by position, so a reordered or edited checklist doesn't misplace an answer.
// `skipText` becomes `declineText`: declining is explicit and is neither consent nor a deferral. There is no storage, no
// request and no delivery here: the caller decides what a reply means and where it goes.

/** The most characters of a heading, a question, what hangs on it, a choice and a person's own words. */
export const MAX = { about: 40, question: 240, because: 500, choice: 80, words: 8000 } as const;
/** The most questions in one decision, and choices to one question. */
export const MOST = { questions: 6, choices: 6 } as const;

export interface DecisionQuestion {
	/** Stable across edits and reorderings: answers are keyed by it. */
	readonly id: string;
	readonly question: string;
	/** What hangs on it: only what they need to decide. */
	readonly because?: string;
	/** What can be picked. Without it the answer is in words. */
	readonly choices?: readonly string[];
	/** Whether more than one choice may be picked. */
	readonly several?: boolean;
	/** The choices the asker would take, word for word. They only fill questions nothing was said to. */
	readonly suggested?: readonly string[];
}

export interface Decision {
	/** What it is about, in a few words: its heading. */
	readonly about: string;
	readonly questions: readonly DecisionQuestion[];
}

/** What is said to one question; nothing picked and no words: it is left open. */
export interface Said {
	readonly picks: readonly string[];
	readonly words: string;
}
/** What is said to a decision: to each question by its id, and to all of it. */
export interface Reply {
	readonly each: Readonly<Record<string, Said>>;
	readonly all: string;
}

export const NOTHING: Said = { picks: [], words: "" };
export const EMPTY_REPLY: Reply = { each: {}, all: "" };

export const isSaid = (said: Said | undefined): said is Said =>
	said !== undefined && (said.picks.length > 0 || said.words.trim() !== "");

/** Why a decision can't be answered as it is asked: one entry per fault, empty when it can. */
export function checkDecision({ about, questions }: Decision): readonly string[] {
	const faults: string[] = [];
	if (about.trim() === "" || about.length > MAX.about) {
		faults.push(`about must have 1 to ${MAX.about} characters`);
	}
	if (questions.length < 1 || questions.length > MOST.questions) {
		faults.push(`a decision has 1 to ${MOST.questions} questions`);
	}
	const ids = new Set<string>();
	for (const { id, question, because, choices, suggested } of questions) {
		if (id === "" || ids.has(id)) {
			faults.push(`question id "${id}" is empty or repeated`);
		}
		ids.add(id);
		if (question.trim() === "" || question.length > MAX.question) {
			faults.push(`"${id}": the question must have 1 to ${MAX.question} characters`);
		}
		if ((because?.length ?? 0) > MAX.because) {
			faults.push(`"${id}": what hangs on it is longer than ${MAX.because} characters`);
		}
		if (choices === undefined) {
			if (suggested !== undefined && suggested.length > 0) {
				faults.push(`"${id}": suggested needs choices`);
			}
			continue;
		}
		if (
			choices.length < 2 ||
			choices.length > MOST.choices ||
			choices.some((c) => c === "" || c.length > MAX.choice)
		) {
			faults.push(`"${id}": 2 to ${MOST.choices} choices of up to ${MAX.choice} characters`);
		}
		if (new Set(choices).size < choices.length) {
			faults.push(`"${id}": two choices are the same`);
		}
		for (const each of suggested ?? []) {
			if (!choices.includes(each)) {
				faults.push(`"${id}": "${each}" is suggested, but it is no choice`);
			}
		}
	}
	return faults;
}

/** Which of the open questions `left` a reply answers. Words to all of it alone answer all of it. */
export function answeredBy({ each, all }: Reply, left: readonly string[]): readonly string[] {
	const said = left.filter((id) => isSaid(each[id]));
	return said.length === 0 && all.trim() !== "" ? left : said;
}

export type ReplyIssue = "empty" | "too-long" | "unknown-choice";

/** Whether a reply can be submitted. It is a check of the draft, never of who may send it. */
export function checkReply(
	decision: Decision,
	reply: Reply,
	left: readonly string[] = decision.questions.map(({ id }) => id),
): { readonly ok: true; readonly answered: readonly string[] } | { readonly ok: false; readonly issue: ReplyIssue } {
	if (reply.all.length > MAX.words) {
		return { ok: false, issue: "too-long" };
	}
	for (const { id, choices } of decision.questions) {
		const said = reply.each[id];
		if (said === undefined) {
			continue;
		}
		if (said.words.length > MAX.words) {
			return { ok: false, issue: "too-long" };
		}
		if (said.picks.some((pick) => !choices?.includes(pick))) {
			return { ok: false, issue: "unknown-choice" };
		}
	}
	const answered = answeredBy(reply, left);
	return answered.length === 0 && reply.all.trim() === "" ? { ok: false, issue: "empty" } : { ok: true, answered };
}

/** `reply` with what is suggested where nothing was said yet. What was answered is never overwritten. */
export function withSuggested({ questions }: Decision, reply: Reply, left: readonly string[]): Reply {
	const each: Record<string, Said> = { ...reply.each };
	for (const { id, suggested } of questions) {
		if (left.includes(id) && !isSaid(each[id]) && (suggested?.length ?? 0) > 0) {
			each[id] = { ...NOTHING, picks: [...(suggested ?? [])] };
		}
	}
	return { ...reply, each };
}

/** Whether a suggestion could still fill something in. */
export const hasSuggestion = ({ questions }: Decision, reply: Reply, left: readonly string[]): boolean =>
	questions.some(({ id, suggested }) => left.includes(id) && !isSaid(reply.each[id]) && (suggested?.length ?? 0) > 0);

/** What was said to a question, as one line. */
const lineOf = ({ picks, words }: Said): string =>
	[picks.join(", "), words.trim() === "" ? "" : `“${words.trim()}”`].filter((part) => part !== "").join(". ");

/** Bounds a reply to the limits of the decision, dropping what is not part of it. */
export function clampReply({ questions }: Decision, { each, all }: Reply): Reply {
	const kept: Record<string, Said> = {};
	for (const { id, choices } of questions) {
		const said = each[id];
		if (said !== undefined) {
			kept[id] = {
				picks: said.picks.filter((pick) => choices?.includes(pick)).slice(0, MOST.choices),
				words: said.words.slice(0, MAX.words),
			};
		}
	}
	return { each: kept, all: all.slice(0, MAX.words) };
}

/**
 * What a reader sees of an answer: each question with what was said to it, so it means the same out of context. `left`: what
 * is still open. This is text for the caller to place; nothing here sends it.
 */
export function replyText({ about, questions }: Decision, { each, all }: Reply, left: readonly string[]): string {
	const numbered = (at: number, words: string) => (questions.length > 1 ? `${at + 1}. ${words}` : words);
	const open = questions.flatMap(({ id, question }, at) => (left.includes(id) ? [numbered(at, question)] : []));
	return [
		`[Answer to what you asked: ${about}]`,
		...questions.flatMap(({ id, question }, at) => {
			const said = each[id];
			return isSaid(said) ? [numbered(at, `${question} ${lineOf(said)}`)] : [];
		}),
		...(all.trim() === "" ? [] : [`${questions.length > 1 ? "To all of it: " : ""}“${all.trim()}”`]),
		...(open.length === 0 ? [] : [`Not answered, and still open: ${open.join(" ")}`]),
	].join("\n");
}

/** The same for an explicit decline. It is neither a yes nor a no, and not a deferral either. */
export const declineText = ({ about, questions }: Decision, left: readonly string[]): string =>
	[
		`[No answer to what you asked: ${about}]`,
		...questions.filter(({ id }) => left.includes(id)).map(({ question }) => question),
		"The person declined this. It is neither a yes nor a no: go on as you think right with what you may do, or leave it.",
	].join("\n");

/** What the owner of the request says about it, as far as this view is concerned. The owner decides who counts and when it is settled. */
export interface RequestFacts {
	/** Whether the owner admits this person as an answerer now. Check again after a refresh or reconnect. */
	readonly mayAnswer: boolean;
	/** Whether this person's own response was accepted. */
	readonly iReplied: boolean;
	/** Whether the request as a whole is settled, and what the permitted outcome says, if the owner shows it. */
	readonly settled: boolean;
	readonly outcome?: string | undefined;
	/** Whether a submission of this view is in flight. */
	readonly submitting?: boolean;
	/** Whether the revision this draft was made against is still the current one. */
	readonly current?: boolean;
}

export type FormStatus =
	| { readonly kind: "open" }
	| { readonly kind: "pending" }
	/** Nobody here may answer: the form shows the questions and nothing to press. */
	| { readonly kind: "read-only" }
	/** My response was accepted and the request is still open: others may still answer. */
	| { readonly kind: "replied" }
	/** Settled, by my response or another's. `mine`: whether it was mine. The draft is kept off the screen, not sent. */
	| { readonly kind: "settled"; readonly mine: boolean; readonly outcome: string | undefined }
	/** The questions changed under this draft: the draft is kept, and sending needs a new look. */
	| { readonly kind: "stale" };

/**
 * One place that decides whether the form may be answered. “I replied” and “the request is settled” are different facts: a
 * quorum request stays open after my response, and a first-response request is settled by whoever answered first, which
 * disables a stale form without sending it again.
 */
export function formStatus(facts: RequestFacts): FormStatus {
	if (facts.settled) {
		return { kind: "settled", mine: facts.iReplied, outcome: facts.outcome };
	}
	if (!facts.mayAnswer) {
		return { kind: "read-only" };
	}
	if (facts.submitting === true) {
		return { kind: "pending" };
	}
	if (facts.iReplied) {
		return { kind: "replied" };
	}
	return facts.current === false ? { kind: "stale" } : { kind: "open" };
}
