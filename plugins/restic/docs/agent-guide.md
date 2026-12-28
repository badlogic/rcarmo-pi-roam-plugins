# Restic repositories

List snapshots, run backups, and check integrity for encrypted Restic repositories whose credentials are sealed in pi.secrets. Prune and restore are people-only.

## Find a repository

Inspect `api("rcarmo__restic__repository")` in Code Mode. Find repository Things with `pi__things__workspace__things({ kind: "rcarmo__restic__repository" })` and pass a row's ID as `repository`. Open one for the person with `pi__things__workspace__open({ thing })`.

## What agents can do

- `rcarmo__restic__repository__snapshots({ repository })` lists snapshots by running restic on the repository's target machine.
- `rcarmo__restic__repository__backup({ repository })` backs up the configured paths and returns the structured run result.
- `rcarmo__restic__repository__check({ repository })` verifies repository integrity.

These need the Run backups tick on the repository and Work on its target machine. One run at a time per repository; a concurrent run is refused. Results are recorded in the repository's run history, which the person sees in the view.

## What only a person can do

Creating or editing a repository, staging or replacing its credential, initialising it, forgetting and pruning snapshots, and restoring are UI-only, editor-only actions. Never ask a person to paste a repository password or cloud credential into chat; direct them to the repository's Settings instead. If a run reports no sealed credential or an unreachable machine, say so and let the person fix it in Settings.
