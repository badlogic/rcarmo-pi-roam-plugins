# Mindmap

Open `.mindmap.yaml` and `.mindmap.yml` files in the **Mindmap** session pane to inspect and edit node trees and cross-references while keeping the source in YAML.

[![Mindmap session pane showing an architecture mind map in horizontal layout with Markdown node formatting, layout controls and a dashed cross-reference link.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/mindmap-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/mindmap-pane.png)

## Open a mind map

Choose **Mindmap** from a session pane’s **+** menu, run **Open mind map**, or enter a `.mindmap.yaml` or `.mindmap.yml` path in the top bar. Opening a target that already has a **Mindmap** tab in the area focuses that tab instead of creating a duplicate.

General `.yaml` and `.yml` files keep their normal **Files** viewers. Selecting a non-mindmap file in the **Mindmap** path bar opens it in **Files**. At any time, choose **YAML source** to inspect the current YAML in a selectable pane or **Open in Files** to open the underlying file in **Files**.

## Edit nodes, layouts and cross-references

- Press `Tab` and `Shift+Tab` to move keyboard focus into and out of the tree without modifying the file. Inside the tree, press the arrow keys to move between nodes; if a focused node sits outside the visible viewport, the canvas pans to keep it in view.
- Select **Add child** (`Ctrl+Enter` / `Cmd+Enter`) or **Add sibling** (`Shift+Enter`) to insert nodes, **Edit node** (`Enter`, `F2`, or double-click) to edit Markdown text (`Enter` applies, `Shift+Enter` adds a line break, `Escape` cancels), and **Delete node** (`Delete` or `Backspace`) to remove a branch and its incident cross-references.
- Press `Alt+Left` to promote a node one level, `Alt+Up` or `Alt+Down` to reorder siblings, `Space` to collapse or expand a branch, and `Ctrl+Z` / `Ctrl+Shift+Z` (or **Undo** and **Redo**) to step through edit history. `Ctrl+X`, `Ctrl+C` and `Ctrl+V` cut, copy and paste subtrees with fresh node IDs while preserving collapsed branches and subtree cross-references.
- Drag a node onto another node or open **Move to…** from the toolbar to reparent it with the pointer or keyboard. Reparenting refuses moves that would place a node inside its own subtree, and cancelled pointer gestures (`Escape` or `pointercancel`) leave the map unchanged. Dragging a node onto empty canvas stores manual coordinates; **Reset positions** clears manual overrides.
- Hold `Ctrl` (or `Cmd`) and drag between two nodes, or open **Links** in the toolbar, to add, label or remove directed cross-references drawn as dashed arcs distinct from parent-child connectors.
- Switch between **Horizontal**, **Vertical**, **Radial** and **Force** in the layout control. Adjust the viewport with **−**, **+**, mouse-wheel zoom and **Fit to view** without changing the saved node hierarchy.
- Node cards render Markdown formatting through Elanor’s Markdown renderer. Raw HTML tags display as plain text and Markdown images appear as labelled links without fetching external URLs.

## Export

Open **Export** and choose **Export SVG** or **Export PNG** to download the current map in the active light or dark scheme (`<name>-mindmap.svg` or `<name>-mindmap.png`, capped at 4,096 pixels per side). Exports run in the browser and never write to the workspace.

## How Mindmap reads and saves YAML

The server checks live workspace and machine permissions on each read and save, validates both the requested path and the canonical path after resolving symbolic links, and serialises saves per target inside the server facet.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Env["`**Session machine**
.mindmap.yaml / .yml`"]
  subgraph Worker["Session worker"]
    Tools["`**rcarmo__mindmap**
pane__open · pane__close`"]
  end
  subgraph Server["Server"]
    Svc["`**MindmapService**
RBAC · revision check`"]
  end
  subgraph Browser["Browser"]
    Pane["Mindmap pane"]
    Export["SVG and PNG download"]
  end
  Tools --> Pane
  Env <--> Svc
  Svc <--> Pane
  Pane --> Export
```

Mindmap accepts UTF-8 files up to 2 MiB (both raw and serialised) containing up to 2,000 nodes, 2,000 cross-references, 64 levels of nesting, and finite node coordinates within `±100,000`. It reads and round-trips both YAML mind map forms: canonical document envelopes (`version: 1`, `layout`, `root` with `id: root` and `text`, and optional `links`) and root-node shorthand files (`title` or `text` with `children`), preserving exact source coordinates, `collapsed: false`, verbatim `image` strings, `---` / `...` document markers, a leading UTF-8 byte-order mark, and `\r\n` or `\n` line endings. YAML parsing uses `yaml` (ISC licence).

Readers with machine **Read** access open maps in **Read-only** mode and can expand or collapse branches locally, switch layouts locally, inspect **YAML source** and export SVG or PNG. Saving requires machine **Use** access. Valid edits autosave sequentially against a SHA-256 revision bound to the canonical path and raw bytes. `ExecutionEnv.writeFile` has no kernel-level compare-and-swap, so an external process can still write between the revision re-read and `writeFile`.

When a file has syntax errors, unsupported properties, duplicate node IDs, cross-references to undeclared node IDs, or YAML constructs that would be lost on re-serialisation (`#` comments, `%YAML` / `%TAG` directives, `&` anchors, `*` aliases, explicit `!` tags or multi-document streams), **Mindmap** displays line-numbered diagnostics alongside the escaped YAML source and **Open in Files** without writing over the file. On a stale revision conflict, removed target or write refusal, the pane keeps the local draft in memory, confirms before **Reload from disk**, disables **Overwrite file** if the external disk file is malformed, and blocks agent close requests while any edit, link draft or write remains active.

In Code Mode, `rcarmo__mindmap__pane__open` opens the **Mindmap** side pane in the background without taking focus (reusing a matching tab’s canonical route when present, or opening the path picker with `pickerFallback: true` when the encoded target exceeds Pi Roam’s 200-character `Shows` limit). `rcarmo__mindmap__pane__close` requests closing clean **Mindmap** tabs (all tabs in the session or those matching `machine` and `path`), returning `{ requested: true }`.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.mindmap
```
