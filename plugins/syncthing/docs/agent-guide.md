# Syncthing pane

Open the session pane for a Pi owner to manage this server’s Syncthing daemon. Agents can request layout changes only.

- `rcarmo__syncthing__pane__open({})` asks the session to show Syncthing and returns `opened: true`. It starts no daemon and grants no access.
- `rcarmo__syncthing__pane__close({})` returns `requested: true`. Each receiving area decides whether it can close its matching tabs. The request skips open edits and saves. It cannot confirm closure or stop sync.

The plugin starts an isolated Syncthing 2 daemon on load. If it is unavailable, ask the operator to check the binary and profile permissions. Do not start a second copy, expose the API or paste keys, identities or paths into chat.

Only a Pi owner can inspect status, copy the local ID, verify and pair devices, pick server directories, accept shares, edit versioning or remove a folder in the pane. Ask them to verify the full peer ID independently, review the full destination, recipients, direction and retention before saving. Prefer an empty destination for incoming folders. Removal leaves files on disk. Versioning covers incoming changes only.

The owner can also set a trusted peer’s direct TCP address in the pane. The owner changes discovery, relays, port mapping and bandwidth in **Your preferences → Syncthing**. These changes apply to the daemon across sessions. There is no agent tool for these operations or for sending a snapshot.
