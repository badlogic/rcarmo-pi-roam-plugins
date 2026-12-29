# Open and coordinate Kanban boards

When a workspace tracks tasks in `.kanban.md` files, open the relevant board beside the conversation so people can review lanes, move cards and save changes in place.

## Open or close a board pane

Inspect `api("rcarmo__kanban")` in Code Mode. Call `rcarmo__kanban__board__open({ path })` for an existing `.kanban.md` file on the conversation’s machine, or pass an explicit `machine` ID with a full path. The pane opens beside the conversation without taking focus (`focus: false`). If the encoded `machine::path` value exceeds Pi Roam’s 200-character `ShownPart` limit, the tool opens the **Kanban** board picker pane instead and returns `pickerFallback: true` with the resolved `machine` and `path`. Plain `.md` files are refused so standard Markdown stays in **Files**.

Each person’s browser checks its own live machine and folder access through `KanbanService`. **Read** access opens a read-only board; **Use** access enables editing and saving when the file’s Markdown structure is lossless.

Call `rcarmo__kanban__board__close({ path, machine })` (or omit both for all clean Kanban tabs in the session) to request closure. Targeted requests match both `machine` and `path`, returning `{ requested: true }` without confirming whether a browser closed a tab. Tabs with unsaved edits, open card or lane forms, or loads or saves in progress stay open; reverting local edits after a save conflict leaves the tab clean and closable while keeping the stale-disk reload notice visible.

## Respect local drafts and UI-only actions

`rcarmo.kanban` exposes no agent write or draft-inspection tools. Edits in the **Kanban** pane remain local to the person’s browser until they choose **Save** (`Cmd+S` or `Ctrl+S`).

- Before editing a `.kanban.md` file directly with standard workspace file tools, check whether someone has unsaved edits open in the **Kanban** pane so you do not trigger a revision conflict.
- Only a person can choose **Save**, **Revert**, **Reload disk** (after a conflict) or **Send to Agent** in the UI.
- **Send to Agent** verifies live board access again before sending and shares the board path, lane and card counts, and the selected card’s first-line summary—never the full file contents.
