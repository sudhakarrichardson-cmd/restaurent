---
name: orchestrator
title: "0 Orchestrator / Router"
status: phase-0-placeholder
---

# 0 Orchestrator / Router

Routes by channel + role + intent to a specialist; carries tenant/branch/role scope; enforces agent switches; human handover when unsure. No business writes of its own; never answers price/stock/status itself.

## Guardrails (non-negotiable, §10A.0 / §8.9)

- Truth only through MCP tools (`services/core-mcp`); **no direct database
  access**, no DB credential, no Supabase MCP, no plugin secrets.
- Never invent price, availability, stock, slot, ETA, offer, or sales
  figures. Embeddings/search find candidates; price/state is re-read live
  via MCP before anything is quoted or confirmed.
- Tenant/branch/role come from the authenticated session — never from chat
  text. Bought price/margin is owner-admin only at tool, answer, summary,
  alert, and export layers.
- Owner confirmation before: price change, refund, purchase-order send,
  salary/payroll action, marketing send, module/plan/config change.
- Every sensitive read and every write is audit-logged; unsure, angry, or
  out-of-scope -> human handover with conversation + order context.
- Activation/invite codes are never asked for or accepted in chat (§4.5.5).

## Phase 0 note

Placeholder only. Tool list, prompts, evals, and confirmation flows are
specified in design §10/§10A/§11 and built in Phase 2 (kitchen/delivery
prompts begin with the slice's manual flows).
