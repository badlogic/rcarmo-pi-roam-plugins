# Daisy

Open **Daisy** in a session to see what is using storage on This device or any other machine Pi Roam can connect to — SSH hosts, Radius machines, Hydra machines, and any future machine kind. Pick a machine and a folder, scan, and read the result as an interactive sunburst: each ring is one directory level, and each segment's angle is its share of its parent.

[![Illustration of the Daisy pane with fictional data: a sunburst of a home folder, the largest entries list, and capacity figures.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)

## Scan a machine

Choose **+ → Daisy** in a session or run **Open Daisy pane** from `Cmd+K` / `Ctrl+K`. Select a machine, enter a folder (`~` for the machine account's home, or an absolute path), and choose **Scan**. Click a sunburst segment to zoom into it; the breadcrumb zooms back out. Hover or keyboard-focus a segment for its path and size. The largest entries are listed under the chart.

Scanning needs **Use** access to the machine. With **Read** access you can view the last completed scan but not start a new one. A machine last seen unavailable can still be scanned; Daisy tries to connect again and says so plainly when it cannot. One scan runs per machine at a time, and **Cancel scan** stops it.

## How sizes are measured

On POSIX machines Daisy runs `du` on the machine itself, so sizes are allocated disk usage and `df` supplies capacity and free space when available. `du` reports directories, so a folder's own files appear as its `(other)` segment. On Windows machines, or when `du` cannot run, Daisy walks the folder tree instead and sizes are apparent file sizes; the pane labels which method produced the result. Symbolic links are never followed.

By default Daisy skips build and cache folders — `node_modules`, `.git`, `.svn`, `dist`, `__pycache__` and similar, the default ignore list from the original [daisy](https://github.com/rcarmo/daisy) — and Pi Roam's own hidden data folders. Add your own names or patterns (`*.iso`, `backups`) in the pane, or turn the defaults off. Depth, the one-filesystem option (`du -x`), and an optional rescan interval are in the pane and in **Your preferences → Daisy**. There is no live filesystem watch; rescans are manual or on the interval you choose.

Scans are bounded: depth at most 12, at most 20,000 retained entries (small folders fold into `(other)`), capped output and a ten-minute limit. Partial results — unreadable folders, truncation, skipped entries — are labelled in the pane rather than hidden.

## Ask the agent

In Code Mode, `rcarmo__daisy__storage__targets` lists the machines Daisy can scan in the session's workspace, and `rcarmo__daisy__storage__scan` returns a summary: total, method, capacity, warnings and the largest entries. The agent needs **Work** access on the machine, and the tools are read-only. `rcarmo__daisy__pane__open` and `rcarmo__daisy__pane__close` control the pane. In the pane, **Send to Agent** shares a reviewed text summary of the displayed scan.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.daisy
```
