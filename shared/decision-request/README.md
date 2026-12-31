# Decision request

Put a reviewed decision in a Pi Roam conversation and Inbox. The native request owns eligibility and final settlement. The shared form keeps a person’s draft separate from replies that are sent to the agent.

## Adopt it

The [Decision requests plugin](../../plugins/decisions/) is the reference integration. Do not import its private files. A separate consumer should use its own plugin identity:

1. In `contract.ts`, create `decisionProtocol(myPlugin)`. In the server facet call `serveDecisions(host, self, protocol, myPlugin.id("decision-store"))`. This registers the request and owns its private draft database and retry loop.
2. In the worker call `serveDelivery(host, protocol)` and `contributeAskPerson(host, protocol, myPlugin.id("ask-person"), "vendor__plugin")`. Expose the tool in normal and subagent conversations. Update any skill or guide to name that actual tool.
3. In the web facet register `requestForm(self, protocol.type, decisionRequestForm(protocol, decisionRequestMessages(myPlugin)), { keepDraft: true })`. This draws the compact chat form and the full form in the native sheet and Inbox. Require Pi’s Things, Harness, Sessions and Transcript plugins. Stage the catalogue with both `shared/decision-request/` and `shared/decision-form/` and the full [MIT notice](../kurowire-MIT.txt).

A decision uses 1–6 questions, with 2–6 exact choices and a `suggested` list (possibly empty) for choice questions. `look` references are inert, and input carries no user-selected destination. `Matter` is the tool shape. `NativeInput` adds worker-only invocation data. Never take that data from tool arguments.

## Boundaries

- A worker registers the exact native receipt using its own session history. A fresh signed-in request read also checks the actual type, workspace, session, conversation, tool call and input. This can recover a registration gap when the native origin is readable. A mismatched or missing origin is refused. No operation falls back to main.
- Private drafts are scoped by request and signed-in person. Draft and shared question revisions are separate. A stale form cannot overwrite either. Each page serialises debounced saves and preserves its typed edits on a conflict. The server checks Read, Send, native admission and the deadline on every operation. It fences an immediate SQLite commit with live checks. Neither the worker nor the native Inbox receives the draft.
- A partial reply commits the remaining question mask and a sequenced outbox row together. A final reply or Skip reserves an opaque receipt and calls the native method in the person’s context. Recovery can deliver only after reading an attested native outcome; it never retries a person’s native write. Native decline alone is a close, not a plugin reply. Unknown terminal calls time out of their reservation without assuming consent.
- The server sends accepted text through a server-only worker method. Durable deduplicates admission by request and sequence in the exact conversation and checks archive before a new admission. A deliberate Stop keeps the queued reply for a later turn. A later archive can remove unplaced replies. There is no cross-store exactly-once placement guarantee; an admission is not proof of transcript placement or model success.
- Native Things and the draft store have separate transaction boundaries. The native `validateAnswer` hook does not receive caller or request identity; the receipt is checked against the exact in-flight binding and authenticated responder, then the native stored result is checked again. Losing access or a native close invalidates new operations; recovery drops local text that raced a native close, rather than retrying it under server authority. The host can still use its own raw decline; it has no plugin validation hook.
- The native request expires after seven days. The retry loop reclaims drafts on close, removes a deleted person’s retained data, and drops outbox text after durable admission or loss of the destination. It stops retrying outbox text after a day. An archived subagent’s form is read-only; its native Inbox row can remain open until withdrawal, decline or expiry. Closing the browser before a draft save can lose the latest local edits. Disabling the plugin pauses cleanup and delivery. It is not a vault for secrets.

## Source and tests

`matter.ts` adapts the `Matter` and question bounds, explicit suggestions and Skip wording from [Kurowire v0.17.1 `questions/kept.ts`](https://github.com/pasevin/kurowire/blob/08f98aef29f78bd15fb898ea98b1dc5a8871ab32/questions/kept.ts). The controlled [Decision form](../decision-form/) retains its original v0.16.1 excerpts and provenance. The native request, permissions, storage, and worker delivery are Pi Roam adapters. No Kurowire runtime or grid is used.

Run `bun run test:shared` for validation, projection, revision checks and outbox recovery. Run `PI_ROAM_BROWSER_TESTS=1 SELECTED_PLUGINS=decisions bun run test:plugins` for the staged plugin, faux agent calls and native browser views. Set `PI_ROAM_SHOTS` to a scratch directory with that command to regenerate the README’s light and dark screenshots. The separate catalogue example uses fictional data and no service calls.
