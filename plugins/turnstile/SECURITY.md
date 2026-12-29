# Turnstile security and recovery

Turnstile accepts sign-in requests only on registered direct HTTPS origins. The TLS proxy must preserve the browser’s Host and Origin and keep the clear-text backend private. A hostname allowlist is not a network access policy. Use only a proxy or tunnel you trust and verify the actual address and certificate in your browsers.

The provider binds each attempt to its browser and exact origin. Passkeys also bind to the relying-party hostname and require user verification. Codes are checked against one candidate and successful codes cannot be reused. Sign-in limits are per running instance and reset at restart; browsers behind some proxies may share a connection limit. Keep your normal network access controls and monitoring.

## Operator recovery

- Keep independent native owner sign-in through authenticated terminal access. Do not publish a gateway route that issues owner links to network callers. Turnstile does not add or require one.
- Verify a physical or synced passkey and, if enabled, fallback codes in a fresh browser before relying on them. Keep another signed-in window while testing.
- Back up Pi data and the vault key separately. Rehearse restoring them on an isolated Pi. If a restored snapshot may predate a credential revocation, use native owner recovery to pause Turnstile and re-enrol the affected methods before resuming.
- For a deliberately single-owner deployment, `PI_TURNSTILE_SINGLE_OWNER=1` skips the blank account step only while the sole enrolled account is the owner and has codes enabled. It defaults to off.

## Report a security issue

Contact the [maintainer](https://github.com/rcarmo) privately. Include the Pi Roam and Turnstile versions and what you observed. Do not include real credentials, sign-in links, QR codes, approvals or session tokens.

## Upgrades and stored data

Turnstile keeps passkeys, authenticator enrolments, sign-in names, issued sessions and its paused state in one stored document, and the authenticator secrets themselves in Pi's vault. Upgrading the plugin migrates that document in place: older data is converted when the new code first reads it, and data the new code cannot recognise makes Turnstile refuse to load rather than reset anything. Native owner sign-in stays available either way.

- **Never rename the stored identities.** The plugin name (`rcarmo.turnstile`), its credentials document, its vault anchor, the `turnstile` sign-in provider name and each account's subject are keys in stored rows. Renaming any of them does not move the data; it orphans the existing credentials and authenticator secrets.
- **Keep `PI_TURNSTILE_ORIGIN` set for legacy passkeys.** Passkeys enrolled before Turnstile stored a relying party migrate without one. They can still sign in at the host named by `PI_TURNSTILE_ORIGIN` and adopt that host on first successful use; until then they do not count as a usable factor for turning codes off or removing another passkey. Removing the setting before every legacy key has signed in once strands those keys.
- **Back up the document, the vault and the identity bindings together.** They are one credential store split across places: the document holds the vault references and account subjects, the vault holds the authenticator secrets, and Pi's identity bindings link each subject to a person. Restoring only some of them leaves enrolments that cannot sign in.
- **There is no downgrade past a stored-data change.** Once an upgrade has migrated the document, older Turnstile code refuses the newer data and fails closed; it does not convert it back. Going back means restoring the whole Pi from a copy taken before the upgrade, or fixing forward with a newer release. Versions that change no stored shape (such as 0.1.1 to 0.1.0) can be swapped freely.
