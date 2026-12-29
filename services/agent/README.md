# agent — Agent runtime (Phase 2)

Hosts the orchestrator + 8 specialist agents (§10A.0): order, owner,
kitchen, delivery, inventory, employee, support, reports. One agent
definition serves all tenants; per-tenant config switches agents/modules
and sets language/persona. Behaviour lives in `skills/`; truth lives only
behind MCP tools in `services/core-mcp`.

Hard rules (§8.9/§10A.0): no DB credential, no Supabase MCP, no plugin
secrets in the agent session; never invent price/stock/slot/ETA; owner
confirmation for price change/refund/PO-send/payroll/marketing/config;
bought price/margin owner-admin only; human handover when unsure.

**Phase 0 status:** hello stub only. LLM/STT/TTS stay replaceable plugins
(§12.5); provider choice follows the Phase 0 Telugu eval spike.
