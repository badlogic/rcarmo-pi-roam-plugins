# Webhooks

Webhooks give a session an incoming URL that other services, scripts and bookmarklets can call to start work there. Each webhook is a thing in a session. Open it from the session's **Webhooks** pane to copy its address and token, set what it accepts, add an optional script and review its history.

[![A webhook's page showing its address with Copy URL, Copy URL with token and Copy bookmarklet, then its delivery settings.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-thing.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-thing.png)

## Create a webhook

Open **Webhooks** from the session menu and choose **New webhook**. You can also add one from the session's **New** menu, under **Configuration**. A webhook delivers only to the session it lives in. If you move it out of a session, it stops delivering and its page says so until you move it back.

New webhooks accept `POST` only and use the session's own model and folder. On the webhook's page you can:

- turn it off, or accept `GET` as well as `POST`;
- enforce a model the session offers, and a working folder;
- set its own rate limit, in requests per minute. Only people can change this; `0` applies only the Pi-wide limit.

The model and folder are set on the session's main conversation before each delivery and stay set afterwards. Deliveries to one conversation run one at a time. A prompt that arrives while the agent is busy waits as a follow-up.

## Copy the address and token

**Address** lists the webhook's URL once for this page's address and once for each host name in **Public address**. **Copy URL** copies an address without the token. With Edit on the webhook you also get:

- **Copy URL with token** adds `?token=` for clients that cannot set headers.
- **Copy bookmarklet** copies a bookmarklet that sends the current page's address, title and selection. Paste it as a new bookmark's URL.
- **Copy token** copies the key alone. Send it as `Authorization: Bearer <token>`.
- **Rotate token** issues a new token after you confirm. The old token, URLs and bookmarklets stop working at once.

The token is kept in Pi's vault. Anyone with it can invoke the webhook, so treat it as a password. Prefer the Bearer header: a token in a query string can appear in browser history and proxy logs. Copying needs the page to be open over `https` or on `localhost`; elsewhere the page says it could not copy.

## Requests

Send `GET` or `POST` to `/x/rcarmo.webhooks/<webhook id>`. Responses are JSON.

| Status | Meaning |
| --- | --- |
| `200` | Sent to the session, or a repeated delivery ID (`duplicate: true`). |
| `202` | The script returned no prompt. Nothing was sent. |
| `401` | No token, a wrong token, or no such webhook. These look the same. |
| `403` | The webhook is off. |
| `405` | The webhook doesn't accept this method. |
| `413` | The body is larger than the Pi-wide maximum. |
| `429` | A rate limit was reached. `Retry-After` gives the seconds to wait. |
| `502` | The script failed or the session could not take the prompt. |

A request without the right token never runs the script, reaches a model or enters the history. One client gets `429` after 30 refused tokens in a minute. Behind a reverse proxy, every client shares the proxy's address. Send `x-pi-delivery-id` or `Idempotency-Key` to make retries safe.

## Scripts

A script is optional JavaScript, edited with syntax highlighting. It runs in the code mode sandbox in the session's worker, for at most 10 seconds and 32 MiB, with no network, files, timers, modules or tools. It receives `request` with `method`, `path`, `query`, `headers`, `body`, `json`, `webhook` and `receivedAt`. The token, `Authorization`, `Cookie` and `Proxy-Authorization` are removed. It can call `crypto.hash`, `crypto.hmac`, `crypto.timingSafeEqual`, `crypto.randomUUID`, `crypto.randomBytes` and `crypto.encode`.

```js
const expected = await crypto.hmac({ key: "shared-secret", data: request.body });
if (!(await crypto.timingSafeEqual({ a: expected, b: request.headers["x-signature"] ?? "" }))) return null;
return { prompt: `Review the ${request.json.type} event.`, repository: request.json.repository?.full_name };
```

Return `{ prompt, ...data }` to send `prompt` with the other keys attached as JSON. Return `null` to ignore the request. The prompt and its data may be at most 24,000 characters; a longer result fails rather than being cut. Without a script, the method, query and body are sent as a framed prompt, with up to 16,000 characters of body.

[![The script editor with a highlighted draft, and a test result showing the prompt the draft returned.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-script.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-script.png)

**Insert example** fills an empty editor. **Test** runs the unsaved draft, or the saved script, on a sample request and shows the prompt, returned value and console output. Testing sends nothing to a model.

## Limits and history

**Your preferences → Webhooks** shows the Pi-wide limits: the largest request body (64 KiB by default, 1 KiB to 1 MiB) and requests per minute across all webhooks (60 by default). People at Admin of Pi can change them. Agents cannot.

The webhook's page lists its last 50 invocations from the past 30 days. The history keeps a short preview of each request body, so viewers of the webhook can read what senders send. It never holds tokens. It is removed with the webhook.

## How it works

The server checks the token and limits before the session's worker runs the script and submits the prompt.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Sender["Sender or bookmarklet"] --> Route["Webhook address"]
  subgraph Server["Pi server"]
    Route --> Token["Token check against vault"]
    Token --> Limits["Method, size and rate limits"]
    History["Invocation history"]
  end
  subgraph Worker["Session worker"]
    Script["Script in sandbox"]
    Submit["Model, folder and prompt"]
  end
  Limits --> Script
  Script --> Submit
  Submit --> History
```

## Who may do what

| Action | Viewer | Editor | Agents in the session |
| --- | --- | --- | --- |
| Read settings, script, address and history | Yes | Yes | Yes |
| Configure, copy or rotate the token, test | No | Yes | Yes |
| Set the webhook's rate limit | No | Yes | No |
| Change the Pi-wide limits | No | No (Admin of Pi only) | No |

A session's own agents are Editors of things in their session. [The agent guide](docs/agent-guide.md) lists their tools.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.webhooks
```
