# Changelog

## [0.1.0] - 2026-12-29

- Add Daisy: a storage sunburst pane that scans This device and every machine Pi Roam can connect to (SSH, Radius, Hydra and future machine kinds) with `du` on POSIX or a bounded walk elsewhere.
- Add read-only agent tools to list scan targets and summarise storage use, plus pane open and close.
- Extract the sunburst chart as a reusable shared component (`shared/sunburst`) with a pure layout API, adapted from rcarmo/daisy.
