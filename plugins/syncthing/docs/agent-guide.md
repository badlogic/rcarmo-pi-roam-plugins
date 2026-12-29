# Syncthing

Inspect and manage this Pi’s Syncthing daemon after the owner grants your session time-limited access. Significant changes wait for the owner’s approval in Inbox.

## Get access first

Every tool except the pane tools needs a grant for your session. Without one, calls are refused.

1. `rcarmo__syncthing__access__request({ scope, hours, why })` raises an Inbox review for the Pi owner. `scope: "inspect"` reads status, devices, folders, directories and retained versions. `scope: "operate"` also allows pauses, resumes, dismissals, device name and address edits, starting a stopped daemon and proposing reviewed changes. `hours` is 1 to 168. Explain the task in `why`.
2. `rcarmo__syncthing__operations__status({ operation, wait })` follows it. `wait` holds the call up to 50 seconds for a change. Statuses: `awaiting approval`, `applying`, `applied`, `refused`, `stale` or `failed`.
3. `rcarmo__syncthing__access__status({})` reads the current grant and when it ends. The owner can revoke it at any time.

Do not ask for more scope or time than the task needs. Do not ask the owner to approve in chat; reviews are answered in Inbox only.

## Inspect

- `rcarmo__syncthing__sync__overview({})`: this Pi’s ID and settings, paired devices and connections, pending pairing requests and folder offers, and folders with direction, recipients, retention and per-device progress. Folder paths are relative to `root`.
- `rcarmo__syncthing__sync__directories({ path })`: subdirectories and the entry count of a path below the sync root, `""` for the root. Hidden directories and links are refused.
- `rcarmo__syncthing__daemon__status({})`: `starting`, `running`, `stopped` or `unavailable`, and since when.
- `rcarmo__syncthing__versions__list({ folder, under })`: retained copies in the folder’s `.stversions`, with original path, archive time and size. At most 500 rows.

None of these read file contents.

## Change

Changes return `{ applied: true }` when they run at once, or `{ applied: false, operation }` when they wait for review. A review expires after 15 minutes. When the owner approves, the server checks the target again. If the device, folder, offer or destination changed, the status is `stale`: inspect again and propose a fresh change if it still makes sense.

- `rcarmo__syncthing__devices__change({ change })`
  - `pair` (full device ID) and `accept` (a pending request): review. Pairing shares no folders.
  - `edit` (name and optional `tcp://host:port` address), `dismiss`, `pause` and `resume`: at once.
  - `remove`: review. The review lists the shares it ends. Files stay on disk.
- `rcarmo__syncthing__folders__change({ change })`
  - `share` (a directory relative to the sync root) and `accept` (an offer, with `from` set to the offering device): review. The review shows the destination’s existing entries. Prefer an empty destination and `receiveonly` for offers.
  - `edit` with the folder’s full settings: relabelling, or keeping at least as much retention, runs at once. Adding or removing recipients, changing direction, or shortening, switching or disabling retention needs review.
  - `dismiss`, `pause` and `resume`: at once. `remove`: review. Files stay on disk.
- `rcarmo__syncthing__versions__restore({ folder, version, to })`: review. Copies one retained version to a new file, by default `name.restored-<time>.ext` beside the original. It never replaces an existing file.
- `rcarmo__syncthing__daemon__control({ action })`: `start` runs at once. `stop` and `restart` interrupt synchronisation and need review. Identity, configuration and files never change.

## Boundaries

- Only the Pi owner answers reviews, in Inbox. Do not ask them to type approvals in chat.
- The plugin manages one installed daemon. Do not install, upgrade or start another Syncthing, expose its API or paste device IDs, paths or keys into chat beyond what the task needs.
- Discovery, relays, port mapping and transfer limits are owner settings in **Your preferences → Syncthing**. There is no agent tool for them.
- Pending requests also reach the owner’s Inbox as reminders. The owner may handle them there instead of through you.

## Pane

- `rcarmo__syncthing__pane__open({})` asks the session to show the owner’s Syncthing pane and returns `opened: true`. It grants no access.
- `rcarmo__syncthing__pane__close({})` returns `requested: true`. Tabs with an open edit or save stay open.
