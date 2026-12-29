# Changelog

## [0.1.0] - 2026-12-29

- Add the **Mindmap** session side pane (`rcarmo.mindmap`) for `.mindmap.yaml` and `.mindmap.yml` files while keeping general YAML files in **Files**.
- Support node creation, inline Markdown editing, deletion, sibling reordering, keyboard and drag-and-drop reparenting with cycle refusal, undo/redo, and labelled cross-references.
- Provide **Horizontal**, **Vertical**, **Radial** and **Force** layouts, zoom and fit controls, live light/dark theme updates without losing focus or drafts, and offline **Export SVG** and **Export PNG** downloads.
- Enforce machine **Read** / **Use** access, pre- and post-canonicalisation suffix checks, diagnostics with source fallback for malformed or inconsistent YAML, optimistic revision checks on save, and `rcarmo__mindmap__pane__open` / `rcarmo__mindmap__pane__close` tools.
