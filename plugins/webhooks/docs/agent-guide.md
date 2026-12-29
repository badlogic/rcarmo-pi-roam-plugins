# Webhooks: agent guide

How agents make, inspect, configure and test incoming webhooks, and what only people can do.

Webhooks are `rcarmo.webhooks.webhook` things. A webhook delivers only to the session it lives in. A session's own agents are Editors of things in their session, so they can make and manage webhooks there. Elsewhere, the agent's role on the webhook decides what it can do.

## Tools

Find webhooks with `pi__things__workspace__things({ kind: "rcarmo__webhooks__webhook" })` and open one with `pi__things__workspace__open({ thing })`.

| Tool | Needs | Does |
| --- | --- | --- |
| `rcarmo__webhooks__webhook__make({ workspace?, name, methods?, script?, model?, location?, enabled? })` | Make in a session | Makes a webhook. Answers `{ webhook }`. It is refused outside a session. |
| `rcarmo__webhooks__webhook__inspect({ webhook })` | Read | Answers `settings`, `rateLimit`, `address`, `urls` without the token, the last 50 invocations and the 30-day `total`. |
| `rcarmo__webhooks__webhook__configure({ webhook, methods?, script?, model?, location?, enabled? })` | Edit | Replaces only the given fields. A model must be offered to the session. `null` clears the model or folder. |
| `rcarmo__webhooks__webhook__token({ webhook })` | Edit | Reads the token from the vault. Answers `{ token, urls, bookmarkletUrls }`. |
| `rcarmo__webhooks__webhook__rotate_token({ webhook })` | Edit | Issues a new token. The old one stops working at once. |
| `rcarmo__webhooks__webhook__test({ webhook, request, script? })` | Edit | Runs the saved script, or `script` as a draft, on `{ method, query?, headers?, body? }`. Sends nothing. Answers `{ ok, prompt, value, output, error }`. |
| `rcarmo__webhooks__pane__open()` | Session | Opens the Webhooks side pane for everyone viewing the session. |
| `rcarmo__webhooks__pane__close()` | Session | Asks the session's pages to close their Webhooks tabs. Answers `{ requested: true }`; it cannot confirm a tab closed. |

There is no close tool for a webhook's own tab.

## People only

- Set a webhook's own rate limit. Agents have no tool for it, and its tick is for people only.
- Change the Pi-wide body size and rate limit in **Your preferences → Webhooks**. This needs a person at Admin of Pi.
- Copy URLs and bookmarklets from the clipboard actions on the webhook's page.

## Handling tokens

A token lets anyone invoke the webhook. Prefer asking a person to copy it from the webhook's page for their sender. If you use `token` or `rotate_token`, do not print the value in tool output or include it in files, messages or commits. Rotate it if it leaks.

## Scripts

A script is an async function body. It receives `request` and the `crypto.*` helpers listed in the README, with no network, files, timers, modules or tools. Return `{ prompt, ...data }` to send, or `null` to ignore. The prompt and data may be at most 24,000 characters together. Run `test` with the draft before saving it with `configure`.

## Requests

`GET` and `POST` go to `/x/rcarmo.webhooks/<webhook id>` with `Authorization: Bearer <token>` or `?token=`. Successful responses include `ok`, `sent`, `duplicate`, `invocationId` and `requestId`. Every missing or wrong token, and every unknown id, gets the same `401` unless the peer reached the failed-token limit. Rate limits answer `429` with `Retry-After` and `retryAfter`. See the [request status table](../README.md#requests) for other responses.
