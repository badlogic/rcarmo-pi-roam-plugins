# Flint

[![Flint showing Live preview with typed properties, a wikilink, a callout, an editable table and the status bar.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/flint-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/flint-pane.png)

Write Markdown vault notes in an Obsidian-style editor. Open a note from **Files**, or choose **+ → Flint** beside the conversation and search the vault by name or path.

Flint edits the Markdown source directly. Live preview conceals syntax away from the cursor, Source shows every character, and Reading renders the note. Opening and saving an untouched note does not rewrite its frontmatter, comments, quoting, wikilinks, callouts, footnotes, math, HTML or line endings.

## Write in three modes

- **Live preview** formats headings, emphasis, highlights, links, wikilinks, tags, tasks, quotes, callouts, tables, code and images around the cursor. Move onto a line to reveal and edit its Markdown.
- **Source** shows line numbers and the complete YAML or TOML header.
- **Reading** renders the note, including clickable wikilinks and tags. Press `Mod+Shift+E` to switch between Reading and Live preview. `Mod` means `Cmd` on macOS and `Ctrl` elsewhere.

Autosave is on by default and waits until you stop typing. Before each write, Flint checks the file hash. If another program changed the note, Flint keeps your draft and offers **Reload disk** or **Overwrite remote** instead of silently replacing the newer file. A deleted note is not recreated. Turn autosave off in **Your preferences → Flint** if you prefer **Save** (`Mod+S`) and **Revert**.

## Use Obsidian links and embeds

Wikilinks support aliases, headings and block references: `[[Note]]`, `[[Folder/Note|label]]`, `[[Note#Heading]]` and `[[Note#^block]]`. Click to open the target; `Mod+Click` opens it without moving focus where the host allows. If the note does not exist, Flint offers to create it.

Embeds use `![[Note]]` and `![[image.png]]`. Note embeds show a linked excerpt in Live preview and Reading. Inline tags such as `#project/active` are shown as pills; clicking one searches the vault. Highlights (`==text==`), comments (`%%text%%`), footnote references, inline math and trailing block IDs (`^block`) are recognised in Live preview and preserved in the source.

Use **Outline** to jump between headings, **Backlinks** to find notes linking to the current note, and **Find** to search note text across the vault. The status bar shows the cursor position and word and character counts.

## Edit properties

In Live preview and Reading, supported YAML frontmatter appears as typed properties above the note. Edit text, numbers, checkboxes, dates, datetimes, lists, tags, aliases and links in place. Add, rename, remove and reorder properties, or switch a property between text, number, checkbox, date, datetime, tags and list.

Property edits change only the affected YAML lines, preserving comments, quoting, order and line endings elsewhere. Nested maps, multiline values, anchors, duplicate keys and TOML remain available in Source rather than being rewritten by the property editor.

## Edit tables and code

Tables render as an editable grid in Live preview. Click a cell, move with `Tab`, `Shift+Tab` and `Enter`, and use the table controls to insert or delete rows and columns or change alignment. Moving forward from the last cell adds a row. Tables inside lists or quotes and tables over 4,096 cells stay in source form.

Fenced code keeps its language and info string. Live preview shows the language and a copy control; Source provides syntax highlighting. Use the slash menu or `Mod+Shift+T` to insert a table.

## Insert, resize and crop images

Choose **Insert image**, paste an image, or drag one into the note. By default the file is written beside the note; set an attachment folder in preferences to use a subfolder instead. Existing files are not overwritten.

Obsidian sizes are supported in both forms: `![[image.png|300]]`, `![[image.png|300x200]]` and `![alt|300](image.png)`. Drag the image corner in Live preview to update the size in the source. Use the crop control to adjust the crop rectangle, alt text and display width, then save a cropped copy or replace the original file. Cropping writes real image bytes through the same checked file service; if the write fails, Flint reports the error and leaves the source unchanged.

Remote image URLs are not fetched directly. Local and vault images up to 16 MiB are loaded through checked file access and shown with temporary browser URLs.

## Write with shortcuts and completion

- `Mod+B`, `Mod+I`, `Mod+Shift+X`, `Mod+Shift+H` and `Mod+E`: bold, italic, strikethrough, highlight and inline code.
- `Mod+K`: insert a wikilink or Markdown link, following your preference. `Mod+Shift+K`: Markdown link.
- `Mod+1` to `Mod+6`: heading levels.
- `Mod+Shift+8`, `Mod+Shift+7` and `Mod+Shift+9`: bullet list, numbered list and quote.
- `Mod+Enter`: toggle a task checkbox.
- `Mod+Shift+I`: insert an image.
- Type `/` for the insert menu, `[[` for note completion, `#` for tag completion and `> [!` for callout types.
- Pasting a URL over selected text turns the selection into a link. Brackets and quotes auto-pair, and lists continue on Enter.

Vim keybindings are optional. Enable **Vim** in the status bar or preferences; `:w` saves.

## Create notes

In the Flint pane, choose **New note** for a timestamped note or **Open today's daily note** for a `YYYY-MM-DD.md` note. Existing daily notes open instead of being replaced.

## Send a reference to the agent

In a session Flint pane, **Send to Agent** previews a file reference. In Source mode you can include a short selected excerpt. Flint never sends the whole buffer automatically, and it omits excerpts from common credential files. Review the preview before sending.

## Limits

Flint is an editor and metadata surface, not a complete Obsidian replacement. It does not provide graph view, canvas, bases, sync, themes, CSS snippets or an Obsidian plugin API. Live-preview math shows styled TeX rather than full typesetting, note embeds show excerpts rather than live transcluded editing, and custom callout types use the nearest built-in style. Property types are inferred from each file rather than stored in a vault-wide registry. Renaming a note does not yet rewrite links across the vault.

Notes up to 4 MiB can be edited. **Read** access gives a read-only view; editing and image writes require **Use** access to the machine and path.

## How it works

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Note["Markdown note"] --> Buffer["`**Flint buffer**
Raw source`"]
  Buffer --> Modes["Live preview, Source or Reading"]
  Buffer <--> Service["`**FlintService**
Access and hash checks`"]
  Service <--> Vault["Vault files and images"]
```

CodeMirror 6 edits the raw Markdown with cursor-aware decorations, the same broad model as Obsidian Live Preview. That keeps round-trip fidelity and avoids reserialising constructs Flint does not model. The server checks machine and path access for every read and write and confines paths to reachable vault locations.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.flint
```
