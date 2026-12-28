## [0.1.0] - 2026-12-28

- Add the Restic repository Thing (`rcarmo.restic.repository`): repository URI, target machine, backup paths, and retention policy, with the password and cloud credentials staged by a person and sealed in pi.secrets.
- Browse snapshots and run backups and integrity checks from the repository view or the `rcarmo__restic__repository__snapshots`, `backup`, and `check` agent tools; runs execute on the target machine with the password in a short-lived `0600` file and are recorded in a structured run history.
- Editor-only, people-only forget-and-prune by retention policy and targeted restore, each behind an explicit typed confirmation; restore refuses a non-empty target unless overwrite is explicitly confirmed.
