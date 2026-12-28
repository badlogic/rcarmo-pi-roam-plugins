# Restic

Manage an encrypted Restic backup repository from Pi Roam. Create a **Restic repository** in Settings → Things, point it at a repository (a local path on the target machine, or an `s3:`, `b2:`, `azure:`, `gs:`, `sftp:`, `rest:` or `rclone:` backend), choose the machine that runs `restic`, and seal the repository password — plus any cloud credentials — in pi.secrets. The repository view then browses snapshots and runs backups, checks, retention pruning, and restores on that machine.

[![Restic repository view with sample data: snapshot list, last backup and check status, retention policy, and backup, check, prune and restore actions.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/restic-repository.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/restic-repository.png)

The `restic` binary must already be installed on the target machine and reachable on its `PATH`. This plugin never installs it and never sends the password over the network: on each run the server writes it to a short-lived `0600` password file on the target machine, passes cloud credentials in the command environment, and deletes the file afterwards. Credentials never appear in command arguments, logs, or anything the browser or an agent can read.

## Set up a repository

An editor creates the repository. Enter the repository URI (embedded passwords in the URI are refused — stage credentials instead), pick the target machine, list the absolute paths to back up, set a retention policy, then stage the password and any cloud credentials as `KEY=value` lines (for example `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`). Staging holds the credential in server memory under a one-time handle; creating the repository seals it in pi.secrets.

If the repository does not exist yet, open its Settings afterwards, type `init`, and choose **Initialise repository**.

## Run and verify backups

Viewers can read the summary, cached snapshot list, and run history. Participants and editors — and agents, through the `rcarmo__restic__repository__snapshots`, `backup`, and `check` tools — can refresh the snapshot list, run a backup of the configured paths, and check repository integrity. Every run needs Use (people) or Work (agents) on the target machine, runs one at a time per repository, and is recorded in the run history with its outcome.

## Prune and restore

Pruning and restoring are editor-only and people-only; agents have no tool for them. **Forget and prune** applies the retention policy (`--keep-last`, `--keep-daily`, `--keep-weekly`, `--keep-monthly`) after you type `prune` to confirm; an empty policy is refused. **Restore** names one snapshot ID and an absolute target path, and asks you to type the snapshot ID to confirm. A non-empty target is refused unless you explicitly tick **Overwrite a non-empty target**, so a restore never silently overwrites files.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.restic
```
