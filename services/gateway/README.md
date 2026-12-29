# gateway — Channel gateway (Phase 2)

WhatsApp (shared PlotFarms number + restaurant's own number) and Telegram
(shared + own bot) webhook receivers. Transport only: verify provider
signatures, dedupe/idempotent handling, resolve tenant routing (deep-link
slug + sticky binding, D3 mechanism), hand off to the agent runtime.
Gateways never write tenant tables and never quote prices themselves.

Supabase Edge Functions remain available for cron-triggered jobs; channel
webhooks land here so signature/idempotency/routing logic lives in one
TypeScript codebase with the rest of the backend (ADR 0001). Either way,
webhooks call Core/MCP logic — never tables directly around invariants.

**Phase 0 status:** hello stub only. BSP choice follows the Phase 0 spike;
template submission starts Phase 0/1 because approval lead time is external.
