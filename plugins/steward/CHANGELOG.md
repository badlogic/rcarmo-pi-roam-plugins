# Changelog

## [0.1.0] - 2026-12-29

- Steward Thing that wraps an upstream model provider in a place and exposes only a whitelist of its models, with the PowerToys dual-list editor, provider-level enforcement, and an empty whitelist exposing nothing.
- Folder-scope hiding through the host's Disable here on the upstream provider.
- Usage and telemetry attributed to the original upstream provider and model ids; shared masking hook for Subscriptions and other plugins.
- Requests are proxied server-side: upstream credentials, masked models and the router model never reach session or subagent code; the masking hook admits server-facet code only.
- Optional Auto routing among whitelisted models only, with a selectable low-cost router model, least-to-most-powerful ordering, and least-powerful fallback when routing fails.
