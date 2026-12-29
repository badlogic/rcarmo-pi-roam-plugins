# Restic

Browse encrypted Restic snapshots, back up configured paths and check repository integrity from Pi Roam. Each Restic repository is a Thing connected to a local path or cloud backend on a machine you choose. Run file backups on demand or on a schedule. It does not configure Pi Roam’s built-in Backup service or replace its recovery workflow.

![The Restic Snapshots pane with a snapshot’s source host, full ID, backed-up paths and tags expanded.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/restic-snapshots.png)

## Set up a repository

Install Restic 0.17 or later on a POSIX target machine and make it available on `PATH`. Pi Roam does not install it. Windows runs are not supported. Creating or editing a repository needs **Use** on its target machine. In workspace **Settings → Things**, add a **Restic repository**. Enter an absolute repository path on the machine or a backend address (`s3:`, `b2:`, `azure:`, `gs:`, `sftp:`, `rest:` or `rclone:`), and list the absolute paths to back up. Enter repository addresses without URL credentials, query strings or fragments.

Enter the repository password and any needed cloud environment variables, then select **Stage credential** and create the Thing. The draft handle is single-use and expires after 15 minutes. Pi seals the credential in `pi.secrets`. When a run starts, Pi writes the password in a private temporary directory on the target machine and removes it after the run. Use a target machine you trust. Cloud credentials go in the process environment. The pane and agent tools return structured results, without raw process output.

If the repository does not exist yet, open the repository Thing’s **Settings** and choose **Initialise repository…**. Changing the repository address or target machine clears the sealed credential, cached snapshots and history. Add a new credential for the new target.

## Run and verify backups

Open the Thing’s **Snapshots** pane. It shows the last 200 cached snapshots, when they were refreshed, and the most recent 20 runs. **Details** shows a snapshot’s full ID, timestamp, source host, paths and tags. Viewers can inspect the cache and history without starting a run.

**Run backup**, **Check repository** and **Refresh snapshots** require **Run backups** on the repository and **Use** on the target machine (**Work** for agents). One operation runs at a time per repository. The pane shows which operation is running and shows progress when Restic reports it. Run **Refresh snapshots** after a backup, initialisation or prune; these operations clear the cache before running, even if they fail.

## Schedule backups

In **Settings** in the repository Thing’s home workspace, enter a five-field cron expression and an IANA time zone such as `Europe/Lisbon`, then choose **Enable backup schedule**. Only a person with repository **Edit** and machine **Use** can enable it. Backups use the saved paths and credential configuration. The server checks that the same person still has both permissions in the original workspace before it runs a backup. Moving the repository out of that workspace, changing its settings or losing access stops scheduled backups until someone reviews and enables the schedule again.

Settings show the next firing and latest scheduled outcome. Editors can also see up to 20 scheduled attempts with the person ID that authorized each one. The Snapshots run history labels new runs as manual or scheduled. Missed backups are not replayed after downtime or restart. A firing is skipped rather than queued if another operation holds that repository or another scheduled Restic backup is in progress. For multiple repositories, choose different backup times. **Pause backup schedule** stops future firings and requests cancellation of its active run; cancellation cannot undo a backup that already finished on the machine. Scheduling does not initialise, check, prune or restore repositories.

## Prune and restore

Prune and restore are for people with **Prune and restore** permission. They apply only to the reviewed repository configuration; if another person changes its settings, review again.

- In the Thing’s **Settings**, choose **Review pruning…**. This runs a dry run for the whole repository, not just the configured backup paths. Review the saved retention counts and exact snapshot IDs, then type `prune`. The five-minute review is single-use and only the person who requested it can apply it. Restic removes only those IDs. Saving retention settings alone does not remove snapshots.
- In **Snapshots**, choose **Restore snapshot…** on the snapshot you want. Enter an absolute path for a new folder under an existing, canonical parent on the target machine, then type the displayed short ID. Existing folders, aliases and protected paths are refused. Check the restored files before moving them into place.

A local repository path must be canonical, not a symbolic alias. Backup sources cannot overlap that repository or contain the temporary password directory. Choose narrower source folders if either overlaps.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.restic
```
