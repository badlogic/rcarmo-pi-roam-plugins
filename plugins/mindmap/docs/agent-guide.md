# Open and review mind maps

Open `.mindmap.yaml` and `.mindmap.yml` files beside the conversation so people can inspect or edit node hierarchies and cross-references visually. Mindmap exposes session pane controls only and provides no agent write tools.

## Open or close the pane

Inspect `api("rcarmo__mindmap")` in Code Mode:

- `rcarmo__mindmap__pane__open({ path?, machine? })` opens the **Mindmap** side pane in the background without stealing focus (`focus: false`). Relative paths resolve against the conversation’s working folder on the active machine. When `path` is omitted, or when the encoded `<machine>:<path>` target exceeds Pi Roam’s 200-character `Shows` limit (`pickerFallback: true`), it opens the **Mindmap** path picker so the person can open the file in the UI. Plain `.yaml` and `.yml` paths and symbolic links that resolve to non-mindmap files are refused.
- `rcarmo__mindmap__pane__close({ path?, machine? })` requests closing clean **Mindmap** tabs in the session, or only tabs matching `machine` and `path`, and returns `{ requested: true }`. Tabs on other machines, and tabs with unsaved drafts, open inline node editors, unresolved disk conflicts or saves in flight, stay open.

Opening the pane does not grant file access. Each viewer’s browser reads the file under their own machine **Read** permission; saving edits in the UI requires machine **Use** permission.

## Edit YAML safely with coding tools

When authorised to edit workspace files with standard coding tools (`read`, `edit`, `write`), preserve valid mind map structure:

- Keep explicit, unique string `id` values on every node referenced by `links` (`{ from, to, label? }`), keep `root.id` set to `"root"` in canonical `version: 1` document envelopes, and avoid self-links or references to undeclared or missing node IDs.
- Keep `layout` set to `horizontal-tree`, `vertical-tree`, `radial` or `force-directed` when present, and avoid YAML comments (`#`), `%YAML` / `%TAG` directives, `&` anchors, `*` aliases or explicit `!` tags in `.mindmap.yaml` / `.mindmap.yml` files intended for visual editing (Markdown `#` headings inside quoted or block-scalar node text remain valid).
- Malformed YAML, unknown properties, lossy YAML constructs, duplicate node IDs or undeclared cross-references cause the **Mindmap** pane to show read-only diagnostics and raw YAML source without overwriting the file, and the server refuses to overwrite malformed or unsupported disk files.

## Person-only actions in the UI

Visual node editing, layout switching, **Move to…**, **Links**, **Export SVG**, **Export PNG**, **Reload from disk** and **Overwrite file** run only in the browser UI. If a person has unsaved edits in **Mindmap** while an agent modifies the same file on disk, their next autosave stops with a conflict banner so they can decide whether to reload disk changes or overwrite them.
