# Decision form

`DecisionForm` asks a person one to six questions with choices, notes and suggestions, and returns the draft only when they press Send. It owns no permissions, storage, network calls or delivery. The caller supplies the draft, the status and what happens on submit, defer or decline.

Adapted from [pasevin/kurowire v0.16.1](https://github.com/pasevin/kurowire/tree/869974225e197ad592db5c8f6eea120a32da1650) (MIT; notice in [`../kurowire-MIT.txt`](../kurowire-MIT.txt)). See [Source and changes](#source-and-changes).

## Adopt it

```tsx
import { DecisionForm } from "../../shared/decision-form/decision-form.tsx";
import { formStatus } from "../../shared/decision-form/decisions.ts";

const [reply, setReply] = useState(EMPTY_REPLY);          // private to this view

<DecisionForm
  decision={{ about, questions }}                          // stable question ids
  reply={reply} onReply={setReply}
  status={formStatus({ mayAnswer, iReplied, settled, outcome, submitting, current })}
  onSubmit={(reply, answered) => submit(reply)}            // the only way an answer leaves
  onDefer={() => close()}                                  // optional; leaves it open
  onDecline={() => decline()}                              // optional; explicit
  mode="compact" error={error} labels={labels} />
```

- **Compact and full.** `full` shows the heading, numbers and a "to all of it" field when several questions are open. `compact` shows only the questions.
- **Rows.** Single or multiple choice as pressed buttons over native controls, optional notes in one's own words, `because` text, and a mark where an option is suggested.
- **Suggestions** fill only questions nothing was said to, and only open ones. They never overwrite an answer and never send.
- **Defer and decline.** Each button appears only if its callback is given. Defer leaves the item open. Decline is an explicit, separate choice. `declineText` says that it is neither a yes nor a no. Neither counts as consent.
- **Keys.** A number picks, Enter goes on, a letter begins one's own words, Ctrl/⌘+Enter sends and Escape gives the keys back. Keys the form handles don't reach a parent such as a composer.
- **Bounds.** `MAX` and `MOST` limit text and counts. `checkDecision` validates the asking side, `checkReply` the draft, and `clampReply` bounds a stored draft.
- **Stable ids.** A reply is keyed by question id, so a reordered checklist doesn't misplace an answer.

### What the plugin does

- **Authority.** Say who can answer. `formStatus` turns the owner's facts into one state: `open`, `pending`, `read-only`, `replied`, `settled` or `stale`. Recheck `mayAnswer` after a refresh or reconnect before the form is enabled.
- **Replied is not settled.** A quorum request stays `replied` after my response: the form is disabled and cannot submit again. A first-response request becomes `settled` when somebody else answers: the form is disabled, shows the outcome the owner permits and never submits again or shows the other draft.
- **Drafts.** A `read-only` or `settled` form shows the questions without any draft values. Keep `reply` per person, request and view. This component never publishes typing. A second tab has its own draft.
- **Delivery.** `replyText` and `declineText` return text for the caller to place. If the answer goes to a conversation, say so in the explanation: readers of that conversation see it.
- **Errors.** Pass a refusal or failure as `error`. The form keeps the draft.

## Limitations

- No request, queue, server draft or partial-answer protocol. No transcript insertion or polling for where to appear.
- No file links or "meanwhile" line from the original.
- The star for a suggestion is a plain character. Pass no icon dependency.
- Tests are pure. The React markup is covered by the preview build, and a browser fixture is each consumer's job.

## Test

```sh
bun scripts/test-shared-components.ts
```

[`decision-form.test.ts`](decision-form.test.ts) covers the reply text, suggestions, id stability, validation, decline versus defer, and `formStatus` for a first-response request, a quorum request, a viewer and a stale draft. Fixtures: a proposed [checklist ordering and a goal blocker](fixtures.ts).

## Source and changes

Source commit: `869974225e197ad592db5c8f6eea120a32da1650` (v0.16.1).

| Original | Kept | Changed |
| --- | --- | --- |
| `questions/kept.ts` | `MAX`, `MOST`, `isSaid`, `answeredBy`, `lineOf`, `replyText`, `skipText`, `checkMatter`. | Schemas, request declaration and `invalid` removed. Replies are keyed by id. `skipText` becomes `declineText`. Validation returns a list. |
| `questions/form.tsx` | `MatterForm`, `Question`, `Words`, `Foot`, `withSuggested`, `onKey`, `focusOn` and the key handling. | Controlled draft and callbacks. Skip split into Defer and Decline. `ErrorLine`, `FileLinks`, `bringIntoSight` removed. |
| `questions/held.ts` | The lifecycle idea: a local draft that survives until sent, and a pending state. | The service, server drafts, `pagehide` writes and the request are left to the caller. |
| `questions/questions.module.css` | The form, row, choice and foot rules. | Kurowire tokens replaced by Pi semantic tokens with `light-dark` fallbacks. |

`formStatus`, `checkDecision`, `checkReply`, `clampReply`, `hasSuggestion` and the status notes are new.
