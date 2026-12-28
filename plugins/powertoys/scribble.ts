// Temporary compatibility workaround for earendil-works/elanor#248.
// ComposerParts can insert known text, but cannot intercept Prompt's native beforeinput
// handler or retrieve the text of this WebKit edit. Use only Pi's documented layout hooks.

export function isIPadWebKit({
	userAgent,
	platform,
	maxTouchPoints,
}: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">): boolean {
	return (
		/\bAppleWebKit\//.test(userAgent) &&
		(/\biPad\b/.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1))
	);
}

const promptSelector =
	'[role="textbox"][aria-multiline="true"][contenteditable="true"]:not([aria-disabled="true"], [aria-readonly="true"])';

function writablePrompt(target: EventTarget | null): HTMLElement | null {
	if (
		!(target instanceof HTMLElement) ||
		target.ownerDocument.activeElement !== target ||
		!target.matches(promptSelector) ||
		target.parentElement?.closest("[contenteditable]")
	)
		return null;
	const field = target.closest("[data-composer-field]");
	const panel = target.closest("[data-composer]");
	if (!field || !panel || field.closest("[data-composer]") !== panel) return null;
	const prompts = field.querySelectorAll(promptSelector);
	return prompts.length === 1 && prompts[0] === target ? target : null;
}

type Span = Pick<AbstractRange, "startContainer" | "startOffset" | "endContainer" | "endOffset">;

function sameRange(a: Span, b: Span): boolean {
	return (
		a.startContainer === b.startContainer &&
		a.startOffset === b.startOffset &&
		a.endContainer === b.endContainer &&
		a.endOffset === b.endOffset
	);
}

function selectionIn(prompt: HTMLElement): Range | null {
	const selection = prompt.ownerDocument.getSelection();
	if (selection?.rangeCount !== 1) return null;
	const range = selection.getRangeAt(0);
	return prompt.contains(range.startContainer) && prompt.contains(range.endContainer) ? range : null;
}

function plainPrompt(prompt: HTMLElement, range: Span): boolean {
	// Never let an opaque browser edit touch chips or markup. A trailing BR may just
	// be the editor's last-line placeholder; do not allow either endpoint inside it.
	const inText = (node: Node) => node === prompt || (node instanceof Text && node.parentNode === prompt);
	if (!inText(range.startContainer) || !inText(range.endContainer)) return false;
	for (const node of prompt.childNodes) {
		if (!(node instanceof Text) && !(node === prompt.lastChild && node instanceof HTMLBRElement)) return false;
	}
	return true;
}

type TextInputSignal = Pick<Event, "isTrusted" | "target" | "defaultPrevented">;
type BeforeInputSignal = TextInputSignal &
	Pick<
		InputEvent,
		"bubbles" | "cancelable" | "composed" | "data" | "dataTransfer" | "getTargetRanges" | "inputType" | "isComposing"
	>;

// The gate takes event shape, not an artificial trust override in the installed listener.
// WebKit's DictationCommand follows a legacy textInput event. Other WebKit editing
// commands can have this empty inputType too, so require both events in the same edit.
export function scribbleGate(doc: Document) {
	let composing = new WeakSet<EventTarget>();
	let pending: HTMLElement | null = null;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let settled: { prompt: HTMLElement; range: Span } | undefined;
	let notify: ReturnType<typeof setTimeout> | undefined;

	function clearTextInput() {
		clearTimeout(expiry);
		expiry = undefined;
		pending = null;
	}

	function clearSelection() {
		clearTimeout(notify);
		notify = undefined;
		settled = undefined;
	}

	function compositionStarted({ target }: Pick<Event, "target">) {
		const prompt = writablePrompt(target);
		if (prompt) composing.add(prompt);
		if (pending === prompt) clearTextInput();
	}

	return {
		selectionChanged({ isTrusted }: Pick<Event, "isTrusted">) {
			if (!isTrusted) return;
			clearSelection();
			const prompt = writablePrompt(doc.activeElement);
			if (!prompt) return;
			const range = selectionIn(prompt);
			if (!range) return;
			const { startContainer, startOffset, endContainer, endOffset } = range;
			// The target beforeinput handler normally records the selection before editing.
			// If we bypass it, wait until the native selectionchange has reached other
			// listeners, so Elanor can restore the same selection if it refuses the edit.
			notify = setTimeout(() => {
				notify = undefined;
				settled = { prompt, range: { startContainer, startOffset, endContainer, endOffset } };
			}, 0);
		},
		textInput(event: TextInputSignal) {
			clearTextInput();
			if (!event.isTrusted || event.defaultPrevented) return;
			const prompt = writablePrompt(event.target);
			if (!prompt || composing.has(prompt)) return;
			pending = prompt;
			expiry = setTimeout(clearTextInput, 0);
		},
		beforeInput(event: BeforeInputSignal): boolean {
			const claimed = pending;
			clearTextInput();
			if (
				!claimed ||
				event.target !== claimed ||
				composing.has(claimed) ||
				!event.isTrusted ||
				!event.bubbles ||
				!event.cancelable ||
				!event.composed ||
				event.defaultPrevented ||
				event.inputType !== "" ||
				event.data !== null ||
				event.dataTransfer !== null ||
				event.isComposing ||
				settled?.prompt !== claimed ||
				writablePrompt(event.target) !== claimed
			)
				return false;
			const live = selectionIn(claimed);
			if (!live || !sameRange(live, settled.range) || !plainPrompt(claimed, live)) return false;
			const ranges = event.getTargetRanges();
			const [target] = ranges;
			return ranges.length === 1 && target !== undefined && sameRange(live, target);
		},
		compositionStarted,
		compositionEnded({ target }: Pick<Event, "target">) {
			if (target) composing.delete(target);
			if (pending === target) clearTextInput();
		},
		input(event: Pick<InputEvent, "target" | "isComposing">) {
			if (event.isComposing) compositionStarted(event);
			if (pending === event.target) clearTextInput();
		},
		blurred({ target }: Pick<Event, "target">) {
			if (target) composing.delete(target);
			if (pending === target) clearTextInput();
			if (settled?.prompt === target || notify !== undefined) clearSelection();
		},
		reset() {
			composing = new WeakSet();
			clearTextInput();
			clearSelection();
		},
	};
}

function observeScribble(doc: Document): () => void {
	const controller = new AbortController();
	const { signal } = controller;
	const capture = { capture: true, signal };
	const gate = scribbleGate(doc);
	doc.addEventListener("selectionchange", gate.selectionChanged, { signal });
	// Observe in bubble so cancellation by the prompt is already visible.
	doc.defaultView?.addEventListener("textInput", gate.textInput, { signal });
	doc.addEventListener(
		"beforeinput",
		(event) => {
			// Only skip the target's cancellation. The native edit's default and subsequent
			// input must still run so Elanor reads the value, caret and undo through its normal path.
			if (event instanceof InputEvent && gate.beforeInput(event)) event.stopPropagation();
		},
		capture,
	);
	doc.addEventListener(
		"input",
		(event) => {
			gate.input({ target: event.target, isComposing: event instanceof InputEvent && event.isComposing });
		},
		capture,
	);
	doc.addEventListener("compositionstart", gate.compositionStarted, capture);
	doc.addEventListener("compositionend", gate.compositionEnded, capture);
	doc.addEventListener("blur", gate.blurred, capture);
	doc.defaultView?.addEventListener("pagehide", gate.reset, { signal });
	return () => {
		controller.abort();
		gate.reset();
	};
}

// A page hold can appear in more than one view on the same document. Share the capture gate.
const captures = new WeakMap<Document, { leases: number; stop: () => void }>();

export function mountScribbleWorkaround(doc: Document): () => void {
	const capture = captures.get(doc) ?? { leases: 0, stop: observeScribble(doc) };
	if (capture.leases++ === 0) captures.set(doc, capture);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (--capture.leases === 0) {
			captures.delete(doc);
			capture.stop();
		}
	};
}
