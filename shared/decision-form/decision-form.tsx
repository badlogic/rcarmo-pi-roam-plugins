// A controlled form for a decision: question rows, one's own words, suggestions, and an explicit Send.
//
// Adapted from pasevin/kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650), MIT: questions/form.tsx (`MatterForm`,
// `Question`, `Words`, `Foot`, `onKey`, `focusOn`). The full notice is in shared/kurowire-MIT.txt.
//
// Kept: the number keys that pick, Enter that goes on, a letter that begins one's own words, Ctrl/⌘+Enter that sends, Escape
// that gives the keys back, the choice as a pressed button with an unseen native control, the suggested light.
//
// Changed: `useReply` (held service, drafts kept on a server, `send` through a request) is replaced by a controlled `reply`
// and callbacks; nothing here stores, sends or reads who may answer. `place.ts` polling, file links, the grid's request, the
// `Skip` that stood for both deferring and declining (now `onDefer` and `onDecline`, each shown only if given), and the Pi
// Roam host controls are gone. Keys the form handles do not reach a parent such as a composer.

import { Button } from "@earendil-works/elanor-react";
import { type FocusEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import styles from "./decision-form.module.css";
import {
	checkReply,
	type Decision,
	type DecisionQuestion,
	EMPTY_REPLY,
	type FormStatus,
	hasSuggestion,
	isSaid,
	MAX,
	NOTHING,
	type Reply,
	type ReplyIssue,
	type Said,
	withSuggested,
} from "./decisions.ts";

/** Translated text. The caller supplies every word. */
export interface DecisionLabels {
	readonly many: string;
	readonly pickSeveral: string;
	readonly yourWords: string;
	readonly wordsFor: (question: string) => string;
	readonly answerPlaceholder: string;
	readonly orWordsPlaceholder: string;
	readonly toAll: string;
	readonly toAllPlaceholder: string;
	readonly suggested: string;
	readonly send: (answered: number, all: number) => string;
	readonly allAsSuggested: string;
	readonly restAsSuggested: string;
	readonly defer: string;
	readonly deferHint: string;
	readonly decline: string;
	readonly declineHint: string;
	readonly issue: (issue: ReplyIssue) => string;
	readonly readOnly: string;
	readonly replied: string;
	readonly settled: (mine: boolean, outcome: string | undefined) => string;
	readonly stale: string;
}

export interface DecisionFormProps {
	readonly decision: Decision;
	/** The draft. Private to this view: the form never publishes it. */
	readonly reply: Reply;
	readonly onReply: (reply: Reply) => void;
	/** The only way an answer leaves: the person pressed Send or used Ctrl/⌘+Enter with a valid reply. */
	readonly onSubmit: (reply: Reply, answered: readonly string[]) => void;
	/** Leave it open for later. Shown only if given. Not consent. */
	readonly onDefer?: () => void;
	/** Say that no answer comes. Shown only if given. Not consent either. */
	readonly onDecline?: () => void;
	/** What the owner says: see `formStatus`. */
	readonly status: FormStatus;
	/** Ids of the questions still open. Default: all. */
	readonly left?: readonly string[];
	/** A refusal or failure to show, in words. */
	readonly error?: string;
	/** A short explanation shown above the questions. */
	readonly explanation?: string;
	/** `compact` drops numbers and the "to all of it" field and hides the heading. */
	readonly mode?: "compact" | "full";
	/** Whether the first question takes the keys as it appears. Default false: never steals focus. */
	readonly autoFocus?: boolean;
	readonly labels: DecisionLabels;
}

export function DecisionForm({
	decision,
	reply,
	onReply,
	onSubmit,
	onDefer,
	onDecline,
	status,
	left: leftIds,
	error,
	explanation,
	mode = "full",
	autoFocus = false,
	labels,
}: DecisionFormProps) {
	const { questions } = decision;
	const left = leftIds ?? questions.map(({ id }) => id);
	const form = useRef<HTMLFormElement>(null);
	const [issue, setIssue] = useState<ReplyIssue>();
	const [first] = left;
	useEffect(() => {
		if (autoFocus) {
			focusOn(form.current, first);
		}
	}, [autoFocus, first]);
	const open = questions.filter(({ id }) => left.includes(id));
	const many = open.length > 1 && mode === "full";
	// A reply that was accepted is final for this person: a quorum request may stay open, but nothing is sent twice.
	const canWrite = status.kind === "open" || status.kind === "stale";
	const disabled = !canWrite;
	const canSend = status.kind === "open";
	// What was typed here is private: a form that is read-only or settled shows the questions, never a draft.
	const shown = status.kind === "read-only" || status.kind === "settled" ? EMPTY_REPLY : reply;
	const answered = open.filter(({ id }) => isSaid(reply.each[id])).length;
	const say = (id: string, said: Said) => {
		setIssue(undefined);
		onReply({ ...reply, each: { ...reply.each, [id]: said } });
	};
	const send = () => {
		if (!canSend) {
			return;
		}
		const checked = checkReply(decision, reply, left);
		if (!checked.ok) {
			setIssue(checked.issue);
			if (checked.issue === "empty") {
				focusOn(form.current, open[0]?.id);
			}
			return;
		}
		onSubmit(reply, checked.answered);
	};
	const suggestions = hasSuggestion(decision, reply, left);
	const note = status.kind === "settled" ? labels.settled(status.mine, status.outcome) : statusNote(status, labels);
	return (
		<form
			className={styles.form}
			data-decision-form={status.kind}
			data-many={many ? "" : undefined}
			data-mode={mode}
			onBlur={(event: FocusEvent) => {
				// Leaving the form clears a message about what was tried, not what was typed.
				if (!event.currentTarget.contains(event.relatedTarget)) {
					setIssue(undefined);
				}
			}}
			onKeyDown={(event) => formKey(event, send)}
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
			ref={form}
		>
			<div className={styles.scroll}>
				{mode === "full" ? <h3 className={styles.heading}>{decision.about}</h3> : null}
				{explanation === undefined ? null : <p className={styles.quiet}>{explanation}</p>}
				<ol className={styles.questions}>
					{open.map((one, n) => (
						<Row
							at={n}
							disabled={disabled}
							key={one.id}
							labels={labels}
							many={many}
							one={one}
							onNext={() => (many ? focusOn(form.current, open[n + 1]?.id) : send())}
							onSay={(said) => say(one.id, said)}
							said={shown.each[one.id] ?? NOTHING}
						/>
					))}
				</ol>
				{many ? (
					<Words
						disabled={disabled}
						label={labels.toAll}
						onEnter={() => focusOn(form.current, undefined)}
						onWrite={(all) => onReply({ ...reply, all })}
						placeholder={labels.toAllPlaceholder}
						words={shown.all}
					/>
				) : null}
			</div>
			{error === undefined ? null : (
				<p className={styles.error} role="alert">
					{error}
				</p>
			)}
			<output className={styles.note} data-decision-note="">
				{note}
			</output>
			{canSend || status.kind === "stale" ? (
				<footer className={styles.foot}>
					{onDecline === undefined ? null : (
						<Button
							data-decision-decline=""
							disabled={status.kind === "stale"}
							hierarchy="tertiary"
							onClick={onDecline}
							title={labels.declineHint}
							type="button"
						>
							{labels.decline}
						</Button>
					)}
					{onDefer === undefined ? null : (
						<Button
							data-decision-defer=""
							hierarchy="tertiary"
							onClick={onDefer}
							title={labels.deferHint}
							type="button"
						>
							{labels.defer}
						</Button>
					)}
					<output className={styles.gap}>{issue === undefined ? "" : labels.issue(issue)}</output>
					{suggestions && canSend ? (
						<Button
							data-decision-suggested=""
							hierarchy="tertiary"
							onClick={() => onReply(withSuggested(decision, reply, left))}
							type="button"
						>
							{answered === 0 ? labels.allAsSuggested : labels.restAsSuggested}
						</Button>
					) : null}
					<Button data-decision-send="" disabled={!canSend} hierarchy="primary" type="submit">
						{labels.send(answered, open.length)}
					</Button>
				</footer>
			) : null}
		</form>
	);
}

/** What the person is told when the form is not simply open. */
function statusNote(status: FormStatus, labels: DecisionLabels): string {
	switch (status.kind) {
		case "read-only":
			return labels.readOnly;
		case "replied":
			return labels.replied;
		case "stale":
			return labels.stale;
		default:
			return "";
	}
}

/** Puts the keys on question `id`; `undefined`: on the button that sends. */
function focusOn(form: HTMLFormElement | null, id: string | undefined): void {
	const field =
		id === undefined
			? form?.querySelector<HTMLElement>("[data-decision-send]")
			: [...(form?.querySelectorAll<HTMLElement>("[data-question]") ?? [])]
					.find((row) => row.dataset.question === id)
					?.querySelector<HTMLElement>("input, textarea");
	field?.focus();
}

/** Ctrl/⌘+Enter sends; Escape gives the keys back. Both stay in the form: a parent composer never sees them. */
function formKey(event: KeyboardEvent, send: () => void): void {
	if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		event.stopPropagation();
		send();
	} else if (event.key === "Escape") {
		event.stopPropagation();
		(document.activeElement as HTMLElement | null)?.blur();
	}
}

const LETTER = /^\p{L}$/u;

function Row({
	at,
	one: { id: questionId, question, because, choices, several = false, suggested = [] },
	said,
	many,
	disabled,
	labels,
	onSay,
	onNext,
}: {
	readonly at: number;
	readonly one: DecisionQuestion;
	readonly said: Said;
	readonly many: boolean;
	readonly disabled: boolean;
	readonly labels: DecisionLabels;
	readonly onSay: (said: Said) => void;
	readonly onNext: () => void;
}) {
	const id = useId();
	const [writing, setWriting] = useState(false);
	const pick = (choice: string) => {
		const has = said.picks.includes(choice);
		const others = several ? said.picks.filter((each) => each !== choice) : [];
		onSay({ ...said, picks: has ? others : [...others, choice] });
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLTextAreaElement) {
			return;
		}
		const choice = choices?.[Number(event.key) - 1];
		if (choice !== undefined) {
			event.preventDefault();
			event.stopPropagation();
			pick(choice);
			// The arrows go on from there.
			event.currentTarget.querySelectorAll<HTMLElement>("input")[Number(event.key) - 1]?.focus();
		} else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			event.stopPropagation();
			onNext();
		} else if (LETTER.test(event.key) && !event.shiftKey) {
			// What one begins to write goes into the field that opens.
			setWriting(true);
		}
	};
	return (
		<li className={styles.question} data-question={questionId}>
			<fieldset aria-labelledby={id} onKeyDown={onKeyDown}>
				<p className={styles.words} id={id}>
					{many ? <span className={styles.number}>{at + 1}</span> : null}
					<span>{question}</span>
				</p>
				{because === undefined || because === "" ? null : <p className={styles.because}>{because}</p>}
				{several ? <p className={styles.because}>{labels.pickSeveral}</p> : null}
				<div className={styles.choices}>
					{choices?.map((choice, n) => (
						<label className={styles.choice} data-choice={choice} key={choice}>
							<input
								checked={said.picks.includes(choice)}
								disabled={disabled}
								name={id}
								onChange={() => pick(choice)}
								// A picked one can be let go again.
								onClick={() => (!several && said.picks.includes(choice) ? pick(choice) : undefined)}
								type={several ? "checkbox" : "radio"}
							/>
							<span aria-hidden="true" className={styles.mark}>
								{n + 1}
							</span>
							<span>{choice}</span>
							{suggested.includes(choice) ? (
								<span className={styles.hint} data-decision-hint="" title={labels.suggested}>
									<span aria-hidden="true">★</span>
									<span className={styles.unseen}>, {labels.suggested}</span>
								</span>
							) : null}
						</label>
					))}
					{writing || choices === undefined || !many || said.words !== "" ? (
						<Words
							disabled={disabled}
							focus={writing}
							label={labels.wordsFor(question)}
							onEnter={onNext}
							onLeave={() => setWriting(false)}
							onWrite={(words) => onSay({ ...said, words })}
							placeholder={choices === undefined ? labels.answerPlaceholder : labels.orWordsPlaceholder}
							words={said.words}
						/>
					) : (
						<button
							className={styles.say}
							data-decision-say=""
							disabled={disabled}
							onClick={() => setWriting(true)}
							type="button"
						>
							{labels.yourWords}
						</button>
					)}
				</div>
			</fieldset>
		</li>
	);
}

/** A field for one's own words, bounded: Enter goes on, with Shift it begins a new line. */
function Words({
	label,
	placeholder,
	words,
	disabled,
	focus = false,
	onWrite,
	onEnter,
	onLeave,
}: {
	readonly label: string;
	readonly placeholder: string;
	readonly words: string;
	readonly disabled: boolean;
	readonly focus?: boolean;
	readonly onWrite: (words: string) => void;
	readonly onEnter: () => void;
	readonly onLeave?: () => void;
}) {
	return (
		<textarea
			aria-label={label}
			className={styles.field}
			data-words={words === "" ? undefined : ""}
			disabled={disabled}
			maxLength={MAX.words}
			onBlur={onLeave}
			onChange={({ target }) => onWrite(target.value)}
			onKeyDown={(event) => {
				if (
					event.key === "Enter" &&
					!(event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing)
				) {
					event.preventDefault();
					event.stopPropagation();
					onEnter();
				}
			}}
			placeholder={placeholder}
			ref={(field) => {
				if (focus && field !== null && document.activeElement !== field) {
					field.focus();
				}
			}}
			rows={1}
			value={words}
		/>
	);
}
