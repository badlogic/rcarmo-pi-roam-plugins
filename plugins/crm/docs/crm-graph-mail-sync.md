# CRM Graph mail sync

Use this workflow to register selected Outlook correspondence in the CRM. The server invokes an operator-configured token provider, downloads original MIME from Microsoft Graph and stores no token values.

## Safety model

- Begin with `rcarmo__crm__archive__graph_sync({ archive, request: {} })`.
- Review the selected count, rule totals and message preview before exporting.
- Set a conservative `maxMessages`; the sync fails closed if rules match more.
- `apply=true` downloads original RFC 822 MIME, writes an idempotent manifest,
  imports the `.eml` files through the existing parser, and records identities.
- Do not put access or refresh tokens in configuration. Use `$ENV` or a
  local executable that writes only an access token to stdout.
- The manifest stores Graph ImmutableId, Internet Message-ID, conversation ID,
  ETag, source folder and SHA-256. MIME remains the CRM source of record.
- Selection rules are additive. A message may belong to several named scopes.
- Empty-subject and event/meeting response messages are excluded.
- Run `triage`, `duplicates`, `messages`, and `orgs` as previews after import.
  Apply only changes the user has reviewed.

## Configuration

Ask the server operator to create `graph.json` at the archive’s **Graph configuration** path in Settings. Find `archive` with `pi__things__workspace__things({ kind: "rcarmo__crm__archive" })`. The agent cannot choose a config file or token provider.

```json
{
  "version": 1,
  "since": "2026-09-01",
  "outputDir": "export",
  "folders": ["sentitems", "inbox"],
  "identities": ["me@example.com"],
  "maxMessages": 250,
  "auth": {
    "token": "$M365_GRAPH_TOKEN"
  },
  "rules": [
    {
      "name": "career",
      "addresses": ["person@example.com"]
    },
    {
      "name": "customer",
      "domains": ["customer.example"]
    },
    {
      "name": "project-alpha",
      "subjectIncludes": ["Project Alpha", "Alpha review"]
    }
  ]
}
```

`outputDir` resolves inside the archive’s Graph folder. `folders` accepts `sentitems`, `inbox` or both. Use `$ENV` or `!executable` for `auth.token`; the executable supplies the token on stdout and runs without shell expansion. The legacy `auth.tokenEnv` and `auth.tokenCommand` array are also supported, with the environment variable taking precedence when set.

## Workflow

1. Preview:

   ```text
   await tools.rcarmo__crm__archive__graph_sync({ archive, request: {} })
   ```

2. Check the selected total, per-rule counts and preview. Narrow rules if the
   result contains unrelated mail.

3. Export and import:

   ```text
   await tools.rcarmo__crm__archive__graph_sync({ archive, request: { apply: true } })
   ```

4. Check `export.failed` and `import.total.failed`. Both must be zero.

5. Preview reconciliation:

   ```text
   rcarmo__crm__archive__triage
   rcarmo__crm__archive__duplicates
   rcarmo__crm__archive__messages
   rcarmo__crm__archive__orgs
   ```

6. Use `brief`, `thread`, `roster`, `due`, and `next` for relationship work.

A repeated sync is safe. Existing Graph IDs with checksum-matched `.eml` files are
skipped, and the CRM also deduplicates on MIME SHA-256 and Message-ID.
