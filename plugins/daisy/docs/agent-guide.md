# Check storage use with Daisy

When someone asks what is using space on a machine, scan it with Daisy and report the total, the method, and the largest entries. Daisy is read-only: it never deletes, moves or changes files.

## Find a target, then scan

Inspect `api("rcarmo__daisy")` in Code Mode. Call `rcarmo__daisy__storage__targets({})` first: it lists every machine in the session's workspace that implements the machine interface — This device, SSH hosts, Radius and Hydra machines, and future kinds — with access and last-seen status. Then call `rcarmo__daisy__storage__scan({ machine, root })` with a machine id from that list. `root` defaults to `~`, the machine account's home; pass an absolute path for anything else. Optional `depth` (1–12, default 6), `ignoreDefaults`, `extraIgnores` and `oneFileSystem` mirror the pane's controls.

Scanning requires **Work** access on the machine for the calling agent. Without it the scan is refused; do not work around the refusal with a shell. A machine whose status is `unavailable` may still scan — status is last-seen, not a probe — but a failed connection is reported as unreachable.

## Report the result honestly

Report `totalLabel`, `method` and `scannedAt` with the largest entries. `method: "du"` means allocated disk usage measured on the machine; `method: "walk"` means apparent file sizes from a bounded walk (Windows, or `du` unavailable). Pass on `warnings`, `truncated` and `skipped`: a partial scan understates the total. Capacity and free space are present only when `df` answered. Sizes below the scan depth fold into `(other)` segments, which the summary omits from `largest`.

## Pane and UI-only steps

`rcarmo__daisy__pane__open({})` shows the sunburst pane to everyone viewing the session; `rcarmo__daisy__pane__close({})` requests closure and returns `requested: true` without promising a tab closed. Choosing a machine and folder in the pane, reviewing a **Send to Agent** summary, and changing Daisy preferences are person-only steps in the UI. A person needs **Use** access to scan from the pane; **Read** access shows the last completed scan only.
