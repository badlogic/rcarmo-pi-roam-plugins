# Syncthing

Open **Syncthing** from the session’s **+** menu to pair devices, share folders and keep earlier versions of files. Only a Pi owner can see or change this machine’s sync settings.

**Experimental.** Syncthing is off by default. Try it with a test folder before sharing files you rely on.

## Start the daemon

Install the [official Syncthing 2 binary](https://syncthing.net/downloads/) on the Unix host running Pi Roam. Put it in `~/.local/bin/syncthing` or on the server’s `PATH`, or set `PI_SYNCTHING_BIN` to its absolute path in the server environment. Tested with Syncthing 2.2.0 on Linux.

The plugin starts its own daemon when it loads. It keeps the identity, configuration and index in `rcarmo.syncthing` under Pi’s data directory. It does not import an existing installation or open a web console. The local API uses a private Unix socket. Leave a sync port free for the daemon. A second Syncthing instance can compete for the same ports.

The sync root defaults to `~/PiSync` on the server. To use another location, set `PI_SYNCTHING_ROOT` to a dedicated absolute path **before** adding folders. Keep it separate from Pi’s data directory. Choose a trusted directory that other accounts cannot modify. Changing the variable does not move existing folders.

**Your preferences → Syncthing → Edit settings** changes the shared device name, discovery, relays, port mapping and transfer limits. Local discovery starts on. Global discovery, relays and automatic port mapping start off. For devices on different networks, review those choices on both devices. Global discovery publishes device IDs and addresses to discovery servers. Relays forward encrypted traffic.

![A folder synced to a connected device, with controls to edit, pause or remove each.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/syncthing-pane.png)

## Pair devices

1. Open **Device ID** and choose **Copy device ID**, then enter the ID on the other device, or choose **Add device** and paste its ID here. On first run, both actions are shown in the pane.
2. In **Requests**, choose **Review device**. Verify the full ID with the person operating the other device before choosing **Pair device**. A device name alone is not proof of identity.
3. Accept the pairing on both devices. Pairing alone shares no files. **Dismiss** clears a request without blocking future requests.

If devices cannot discover each other, enter a **Direct address** when adding or editing a device, for example `tcp://studio.example.org:22000`. Use a reachable hostname or IP address and the remote sync port. **Sync listeners** in preferences shows local bindings. `0.0.0.0` means all IPv4 interfaces, not an address to give a peer.

## Share a folder

Choose **Share a folder**. Open **Browse directories** and choose **Use this directory**, or type a new path below the sync root. The path is on the Pi server, even if your session works on another machine. Select the devices and direction, then use **Choose versioning** to set retention. Select **Review changes** and check the full destination, recipients and retention before saving. Syncthing creates missing directories. The pane refuses overlapping sync folders.

For an incoming folder, choose **Review folder** and pick a destination. The offer supplies the folder ID, never a local path. Prefer a new empty directory. Existing files can merge, and remote changes can replace or delete files. A second offer for the same ID opens the existing folder. Password-protected encrypted offers cannot be accepted here.

- **Send and receive** propagates edits and deletions both ways.
- **Send only** publishes local changes and ignores incoming changes.
- **Receive only** accepts remote changes without publishing local edits. New incoming folders default to this mode.

To change recipients or versioning later, choose **Edit** beside a folder. **Pause** preserves the configuration. **Remove** stops synchronisation without deleting local files. Removing a device ends every share with it. Copies already sent stay on other devices.

## Keep earlier versions

Syncthing archives files replaced or deleted by **other devices**. Local edits do not create versions. Treat this as a recovery aid and keep separate backups.

- **Trash can** keeps the last copy, by default for 30 days.
- **Simple** limits both the number of copies per file and their age.
- **Staggered** keeps fewer copies as they age.
- **Off** stops archiving incoming changes.

Use 0 days for no age limit. Syncthing cleans up periodically. Recover archived files from `.stversions` in the folder on the server. The pane does not restore versions.

## Check synchronisation

The pane refreshes every 15 seconds while the page is visible. Check each recipient beside the folder for acceptance and progress. A folder can be up to date locally while waiting for a peer to accept or finish syncing. If a check fails, the pane shows its last successful results and blocks saves until refresh succeeds. If the daemon cannot start, check the executable, profile permissions, available ports and disk space. The plugin retries after 15 seconds. Manage binary upgrades yourself.

Closing a pane leaves syncing active. Unloading the plugin stops its daemon and retains the profile and files. An agent can open the pane or request closure of clean tabs. It cannot inspect folders, change settings or accept requests through the plugin.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.syncthing
```
