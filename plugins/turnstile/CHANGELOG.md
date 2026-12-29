# Changelog

## [0.1.2] - 2026-12-29

- Harden stored credentials across upgrades: unknown fields in old data no longer lock Turnstile out, a future stored field cannot be dropped by the first write after migration, and a legacy passkey that has not yet proved its host no longer counts as the last usable factor. Deleting people now attempts every authenticator-secret removal and reports failures together. No stored-data shape changes; this version can be downgraded to 0.1.1 or 0.1.0.

## [0.1.1] - 2026-12-29

- Add **Sign in with Turnstile** to Pi Roam’s **Signed out** screen on registered direct HTTPS addresses. The link is hidden when Turnstile is off or paused. Native owner recovery stays available.

## [0.1.0] - 2026-12-28

- First public release. Add passkeys and authenticator-code sign-in to existing Pi Roam accounts from direct, registered HTTPS addresses.
- Manage methods and owner approvals in Preferences. Emergency pause finishes ending Turnstile sessions before it allows sign-in to resume.
