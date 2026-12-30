# Temporary patches

## Subagent model selection in PowerToys

PowerToys applies verified participants’ enabled, nonempty model selections to standard agent model discovery and subagent spawn and model-update tools. It also checks the current applied and stored model before a top-level agent sends to an existing subagent. Track the host change in [upstream issue #11055](https://github.com/earendil-works/pi/issues/11055). It filters both result formats of the native model-list tool. It checks exact provider/model pairs and passes the checked session default explicitly when a call asks to inherit it, so a concurrent default change cannot substitute another model.

PowerToys wraps the standard catalog at tool execution and resolves its scope from the calling Durable conversation and generation. It filters the catalog text and structured rows together, using the session’s offered provider/model pairs. It does not change the worker’s shared provider registry or the human picker’s shared source. A main or other top-level turn still uses its own placed inputs. Verified autonomous turns keep the session rules.

The native spawn and send tools replace the author on a delegated input. A public SDK wrapper records the verified initiating people in a private, conversation-scoped document in the same commit that creates the delivery task. A child matches the placed submission to that delivery. Sends arriving before the child and its carriers are idle share a scope, including when a steer lands on the next turn. Reusing an idle child starts a new scope. Authenticated human inputs placed in a child’s turn participate in that turn and its replies. The document stores identities, not preferences. A private, one-use ticket lets the server recheck each person’s access and intersect their current enabled, nonempty selections.

Before a child’s model request, PowerToys records the active scope against the carrier’s submission and generation. For an automatic answer report, it uses the report admission’s Durable ID, the native carrier records and the committed answer to verify the original scope. A queued report can outlive a worker or main-conversation change without adopting the scope of later work. Explicit child-to-main sends carry a receipt for their exact tool task and destination. The ledger prunes resolved periods while retaining periods a queued or active input could still reference. It does not use a time limit to drop pending replies.

Legacy deliveries, failed or stopped reports, native reports with missing generation evidence, and ambiguous or untracked deliveries can lack proof. Discovery then returns a generic error without catalog data and checked model actions refuse. An empty successful catalog means the query and the verified selections have no offered match.

The patch does not change provider permissions or guard model dispatch, direct host RPC, sibling-send admission, compaction, cache warming or every recovery path. The native send tool cannot pin a model or compare its revision when it queues a message. The model or target can change after the preflight. The check refuses ambiguous archived names. The patch depends on Pi Roam’s current input markers and native reporter protocol, and Durable’s public tool and transaction APIs.

- Code: `plugins/powertoys/subagent-model-origin.worker.ts`, `plugins/powertoys/subagent-model-selection.ts`, `plugins/powertoys/subagent-model-selection.server.ts`, `plugins/powertoys/subagent-model-selection.worker.ts` and their registrations in `plugins/powertoys/server.ts` and `plugins/powertoys/worker.ts`.
- Tests: `plugins/powertoys/test/subagent-model-selection.test.ts` and `plugins/powertoys/test/fixtures/subagent-model-selection/`.

Remove this patch once the supported host implements and uses identity-aware model admission for PowerToys selections, including shared turns, inherited choices and later subagent runs. Verify that native discovery and admission give consistent choices. Remove the worker hooks, wrappers, private ledger and remotes, and local regression fixtures; retain the picker preference and any adapter the host requires. Update `plugins/powertoys/messages.ts`, `plugins/powertoys/README.md` and `plugins/powertoys/docs/agent-guide.md` to describe the host’s behaviour, then remove this entry.

## iPad Scribble in the PowerToys composer

Elanor cancels a WebKit `beforeinput` with an empty `inputType` from the native dictation-command path used for text with alternatives. Track the host fix in [upstream issue #248](https://github.com/earendil-works/elanor/issues/248). Pi Roam’s public `ComposerParts` offers an insert action for known text. It has no prompt event hook, and the WebKit event carries no text. PowerToys uses capture on the documented `data-composer` and `data-composer-field` layout, without replacing the editor.

The workaround is off by default. On iPad-like WebKit, it requires a writable focused prompt, a preceding trusted `textInput` on the same prompt, and a trusted, cancelable `beforeinput` with an empty input type and null payload. It excludes rich nodes, chips and composition. The target range must match both the live selection and a settled copy of that range. The workaround stops that `beforeinput` from reaching Elanor’s cancellation handler. Lower listeners miss it; the browser’s `input` still reaches Elanor, which reads the draft and caret and maintains undo history.

A new selection settles after `selectionchange`. WebKit [moves the caret and fires `input`](https://github.com/WebKit/WebKit/blob/f4d7eccc9cc3c9b2dfcdc810fe4c1875217b9b3d/Source/WebCore/editing/Editor.cpp#L1284-L1306) before the [queued `selectionchange`](https://github.com/WebKit/WebKit/blob/f4d7eccc9cc3c9b2dfcdc810fe4c1875217b9b3d/Source/WebCore/editing/FrameSelection.cpp#L490-L502). Consecutive words could hit the gap before that notification or its timer. The gate now also advances an already-settled range after a matching, trusted `input` reaches window bubble and its native plain caret still matches the capture snapshot. This follows opaque edits and native `insertText`; ordinary `beforeinput` is not intercepted. Each opaque edit still needs its own trusted `textInput`. WebKit’s dictation alternatives are [internal text markers](https://github.com/WebKit/WebKit/blob/f4d7eccc9cc3c9b2dfcdc810fe4c1875217b9b3d/Source/WebCore/editing/DictationCommand.cpp#L65-L77), not a reason to admit markup.

PowerToys keeps no input text and sends nothing. A changed caret, equivalent but differently anchored ranges, or a different event sequence can still leave the edit with Elanor.

- Code: `plugins/powertoys/scribble.ts` and the preference in `plugins/powertoys/contract.ts`, `plugins/powertoys/server.ts` and `plugins/powertoys/web.tsx`.
- Tests: `plugins/powertoys/test/scribble.test.tsx`. Chromium tests model the WebKit event metadata and DOM edit separately. They do not reproduce the Pencil interaction or verify the event sequence on iPad.

Remove the capture controller and its preference, translations, test fixtures and documentation once the supported Pi Roam release bundles an Elanor fix that passes an iPad check. Verify handwriting in empty and nonempty drafts, replacement, caret and undo, and that other composer edits still work without the plugin. Leave **Enable voice dictation** unchanged.

## Files location for Edit in Mindmap

**Optional source patch for Pi Roam 1.12.0. Not installed by this catalogue.** The other workarounds in this file run inside plugins. There is no host patch installer. Stock hosts show the `.myaml` diagram and Source in Files but no Edit action. [Upstream issue #13877](https://github.com/earendil-works/pi/issues/13877) asks for a general default opener. This patch does not change routing or register a viewer for all YAML.

`patches/pi-roam-1.12-file-location.patch` adds optional `FileViewerProps.fileLocation`. The File pane supplies its own session, machine, requested path and session area key to the selected viewer. It does not expose a credential, grant access or assume that the requested and resolved paths agree. All registered viewers can see these identifiers when selected. The host operator must accept that API change before deploying it.

`plugins/mindmap/file-preview.tsx` reads through Files. Before offering **Edit in Mindmap** and again on click it uses the viewer’s own area and Mindmap’s authorised `readFile` with the expected canonical path. Both paths, machine, byte count and decoded text must match. Files decodes UTF-8 with `TextDecoder` and omits one leading byte order mark. Mindmap accounts for that mark only in the comparison. The raw revision still covers it. The patch does not change the Files text limit of 1 MiB. A changed revision, read-only snapshot, missing area or alias prevents handoff. Changing file or viewer cancels the pending check. Only a click can request a non-pending editor tab. The editor checks the target again and retains its draft and save protections.

### Test and install

Use a disposable catalogue checkout with its own dependencies. Run these commands from its root, not in a live installation or shared package cache. Copy linked dependencies first if needed. The patch applies to the **package** root, not the Pi monorepo root.

```sh
patch="$PWD/patches/pi-roam-1.12-file-location.patch"
host=node_modules/@earendil-works/pi-roam
(cd "$host" && git apply --no-index --check "$patch" && git apply --no-index "$patch")
PI_ROAM_FILE_LOCATION=1 PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=/usr/bin/chromium \
  node --import @earendil-works/pi-roam/v1/testing/register --test \
  --test-name-pattern='Files previews' plugins/mindmap/test/collaboration.test.ts
```

For deployment, apply the checked patch to a separate matching host source tree before building the web facets. Use the host’s normal build and deployment procedure. Keep the unmodified host available for rollback. Installing or reloading Mindmap alone does not update the Files facet. Enable Mindmap and verify the split-pane case above, Source and an ordinary YAML file before switching users over.

### Roll back or retire

Restore the unmodified host build. In the disposable source tree run `(cd "$host" && git apply --no-index --reverse --check "$patch" && git apply --no-index --reverse "$patch")`. Rerun the browser test without `PI_ROAM_FILE_LOCATION`. It must show a preview without the button. No files need conversion. When a supported host provides equivalent context, replace the optional type, repeat the area, permission, symlink, split-pane and draft tests, then remove the patch and this entry.
