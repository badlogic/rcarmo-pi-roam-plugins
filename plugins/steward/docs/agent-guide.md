# Steward

A Steward wraps an upstream model provider in a place and exposes only a whitelist of its models there, optionally with an Auto model that routes among whitelisted models.

Agents may use the whitelisted models and Auto (when enabled) like any other model provider's models. Steward defines no agent tools; the shared `rcarmo.steward.masking` hook is a plugin-to-plugin contract for other plugins' server/worker code, not an agent-callable tool, and status is person-visible in Settings. Model ids are the original upstream ids, so usage aggregates with direct upstream use.

Only a person with the Configure tick can choose the upstream, edit the whitelist, order models, pick the router model or fallback, and hide or show the upstream in a place (Disable here in the upstream provider's Settings). Agents cannot change configuration. An empty whitelist exposes nothing; if no models are listed, tell the person to configure the steward in its Settings rather than trying another provider in that place. If Auto routing fails it uses the least powerful whitelisted model by default; the last routing decision is in the steward's Settings.
