import {
	bool,
	checkValue,
	first,
	int,
	invalid,
	lit,
	method,
	nul,
	obj,
	oneOf,
	PersonId,
	participant,
	type plugin,
	type RequestId,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { Answer, checkMatter, Draft, matterFields } from "./matter.ts";

const LIFE = 7 * 86_400_000;
export const DecisionId = str<RequestId>({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const OriginNumber = str({ pattern: "^[1-9][0-9]{0,15}$" });
const Origin = obj({
	session: SessionId,
	conversation: OriginNumber,
	invocation: OriginNumber,
	toolCall: str({ min: 1, max: 400 }),
});
export type Origin = Static<typeof Origin>;
export const NativeInput = obj({ ...matterFields, origin: Origin });
export type NativeInput = Static<typeof NativeInput>;
const TerminalAnswer = obj({ receipt: str({ min: 36, max: 36 }) });
export type TerminalAnswer = Static<typeof TerminalAnswer>;

export function safeId(key: string) {
	const id = Number(key);
	return Number.isSafeInteger(id) && id > 0 && String(id) === key ? id : undefined;
}

export function checkNativeInput(value: unknown): NativeInput {
	if (checkValue(NativeInput, value) !== undefined) throw invalid("args", "Invalid decision request.");
	const input = value as NativeInput;
	if (!safeId(input.origin.conversation) || !safeId(input.origin.invocation))
		throw invalid("args", "Invalid decision origin.");
	checkMatter(input);
	return input;
}

const Revision = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const Mask = int({ min: 0, max: 63 });
const Address = { session: SessionId, request: DecisionId, conversation: OriginNumber };
const Guard = { revision: Revision, draftRevision: Revision };
const Versions = obj({ ...Guard, busy: bool() });
export type Versions = Static<typeof Versions>;
const Snapshot = obj({ ...Guard, busy: bool(), left: Mask, draft: Draft });
export type Snapshot = Static<typeof Snapshot>;
const Saved = obj({ kind: lit("saved"), snapshot: Snapshot });
const Conflict = obj({ kind: lit("conflict"), snapshot: Snapshot });
const SendResult = union([
	obj({ kind: lit("sent"), snapshot: Snapshot }),
	obj({ kind: lit("settled") }),
	obj({ kind: lit("confirming") }),
	Conflict,
]);
export type SendResult = Static<typeof SendResult>;
export const Send = union([
	obj({ kind: lit("send"), ...Guard, full: bool(), reply: Answer }),
	obj({ kind: lit("skip"), ...Guard }),
]);
export type Send = Static<typeof Send>;
const Delivery = obj({
	request: DecisionId,
	conversation: OriginNumber,
	sequence: int({ min: 1, max: 6 }),
	person: PersonId,
	name: str({ min: 1, max: 200 }),
	text: str({ min: 1, max: 64_000 }),
});
export type Delivery = Static<typeof Delivery>;

/** Both facets and the page import these contracts. Only the server registers the request and its answer seal. */
export function decisionProtocol(owner: ReturnType<typeof plugin>) {
	const type = owner.request("decision", {
		version: 1,
		input: NativeInput,
		answer: TerminalAnswer,
		title: "Decision request",
		raisedBy: "agents",
		workerRaise: true,
		answeredBy: { atLeast: participant },
		resolve: (input) => {
			checkNativeInput(input);
			return first();
		},
		notice: false,
		lasts: LIFE,
		describe: ({ about }) => about,
		// No registration may accidentally accept direct browser answers. The server supplies a sealed replacement.
		validateAnswer: () => {
			throw invalid("args", "Use the decision form to answer this request.");
		},
	});
	const desk = owner.remote("decision-desk", {
		version: 1,
		params: Address,
		hostAddress: () => Server(),
		admission: obj({}),
		state: { versions: union([Versions, nul()]) },
		methods: {
			read: method(obj({}), Snapshot),
			save: method(obj({ ...Guard, full: bool(), draft: Draft }), union([Saved, Conflict])),
			send: method(Send, SendResult),
		},
		ticks: { answer: { gives: ["versions", "read", "save", "send"] } },
	});
	const bind = owner.remote("decision-bind", {
		version: 1,
		params: { session: SessionId },
		hostAddress: () => Server(),
		admission: obj({}),
		methods: { register: method(obj({ request: DecisionId, input: NativeInput }), nul()) },
	});
	const delivery = owner.remote("decision-delivery", {
		version: 1,
		params: { session: SessionId },
		hostAddress: ({ session }) => Session({ session }),
		admission: obj({}),
		methods: { deliver: method(Delivery, oneOf("admitted", "placed", "gone")) },
	});
	return { type, desk, bind, delivery };
}
export type Protocol = ReturnType<typeof decisionProtocol>;
