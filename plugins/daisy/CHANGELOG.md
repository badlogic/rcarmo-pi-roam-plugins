# Changelog

## [0.1.0] - 2026-12-29

- Add Daisy: a storage sunburst pane that scans This device and every machine Pi Roam can connect to (SSH, Radius, Hydra and future machine kinds) with `du` on POSIX or a bounded walk elsewhere.
- Add read-only agent tools to list scan targets and summarise storage use, plus pane open and close.
- Extract the sunburst chart as a reusable shared component (`shared/sunburst`) with a pure layout API, adapted from rcarmo/daisy.
- Live updates: This device is watched for filesystem changes and rescanned automatically; remote machines poll on a shared, backoff-aware schedule while a pane is open and visible. One watcher or poller per machine, folder and options serves everyone looking.
- Multiplayer panes: presence chips show who is in the session and which segment they selected, with peer outlines on the chart; a shared view (machine, folder, zoom, selection) can be followed or presented, revision-checked and redacted per viewer by machine access.
- Segment consistency for agents: scans are snapshots with a `scanId`; `rcarmo__daisy__storage__segments` and `rcarmo__daisy__storage__segment` list and describe the same segment ids, paths and sizes the pane shows, with deltas against the previous snapshot. The pane can ask the agent about the selected segment.
- Pane segment explorer with search, sorting, copy-path, changed-segment highlighting and keyboard navigation.
