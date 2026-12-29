# Steward

Wrap an upstream model provider in a place, hide the upstream there, and expose only a whitelist of its models. Usage and telemetry are attributed to the original upstream provider and model ids. An optional Auto model routes among whitelisted models only.

![Illustration of Steward Settings with Available and Whitelisted model lists, model order and router model](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/steward-settings.png)

## How it works

Make a Steward in the place (folder) whose scope you want to limit, choose an already-defined upstream provider, and whitelist models with a dual-list editor like PowerToys' (searchable Available and Whitelisted panes, Select visible, up to 512 models, saved models kept when the upstream is unavailable). Then hide the upstream provider in that place with Disable here in its Settings, from that place. Sessions in that place and below then see only the steward and its whitelist; other places are unaffected. Several stewards can wrap different upstreams, each with its own whitelist.

Enforcement is at provider level, not picker filtering: non-whitelisted models are not listed, have no definition, and are rejected if requested directly. An empty whitelist exposes nothing (fail closed), unlike PowerToys' personal allowlist where empty means all shown, because a folder policy that silently exposes everything would defeat the point.

Credentials stay with the upstream provider. The steward never copies or logs them; each request's auth is delegated from the upstream at request time and goes only to the session worker in memory.

Only pi-ai built-in provider kinds, the compatible endpoint, and Radius models can be wrapped, because their request code can be delegated to. Other plugins' provider kinds keep their request code behind their own registration and are refused rather than faked. A steward cannot wrap itself or another steward.

## Auto routing

Enable Auto to expose a virtual Auto model that chooses among whitelisted models only, ordered least to most powerful in Settings with the shared model-order component. Heuristics decide clear cases; an optional very-low-cost router model (pick one, or take the cheapest suggested by pricing metadata) classifies uncertain tasks with a closed-enum answer. The router model need not be whitelisted and is never listed in pickers; it is reachable only for routing. The choice is stable within a session for prompt-cache reuse.

If routing fails for any reason (classifier error, timeout, invalid answer, router model unavailable), Auto uses the least powerful model by default. That is deliberate and can mean lower quality on hard tasks; reorder the models or pick another fallback in Settings to change it. Both the routed model and the router model report usage under their original upstream ids, and the last routing decision is shown in Settings.

## Masking hook

Other plugins can read what each steward masks through the shared `rcarmo.steward.masking` contract: steward, place, upstream, exposed, masked and unavailable model ids, config revision and state, live as configuration changes. Subscriptions can use it to show usage via a steward masking an upstream.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Upstream["Upstream provider"] --> Meta["Steward whitelist"]
  Meta --> Session["Sessions in this place"]
  Meta --> Hook["Masking hook"]
```

## Limits

Hiding uses the host's Disable here, so it applies from the place where you hide the upstream and below; it does not remove the upstream from places above or beside it, and people who can configure that place can show it again. Typed image and classifier models can be whitelisted and listed but are not usable through chat dispatch. This plugin is untested in a live Pi Roam instance.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.steward
```
