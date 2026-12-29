# core-mcp — Core platform + MCP server

The single business writer. Every order, price, stock, payment-record and
config change goes through Core invariants here; app/web/agents never write
tenant tables directly, and runtime agents hold no DB credential (§8.9).

**Phase 0 status:** hello HTTP server, Node built-ins only, zero deps.

```bash
node services/core-mcp/src/server.mjs     # PORT via CORE_MCP_PORT (8787)
curl localhost:8787/health
curl -X POST localhost:8787/mcp -d '{}'   # 501: tools arrive with contracts
```

## Decisions pinned here (ADR 0001)

- **Language/runtime:** TypeScript (strict) on Node LTS. `src/server.mjs` is
  the runnable Phase 0 form; `src/server.ts` is the same shape in TS to show
  the target. No TS compiler is installed on this VM, so the `.ts` file is
  **uncompiled/unrun** until the toolchain is pinned at Phase 0 exit.
- **MCP transport: Streamable HTTP** — one `POST /mcp` endpoint, JSON-RPC,
  stateless mode preferred (scale horizontally; tenant/branch/role resolved
  server-side from the caller's JWT + Core membership tables, never trusted
  from request arguments). stdio is rejected for a multi-tenant remote
  product; legacy SSE-only transport is not adopted. The official MCP
  TypeScript SDK is adopted when dependencies are pinned; Phase 0 does not
  hand-roll protocol handling beyond the honest 501 above.
- **Auth:** Supabase Auth phone-OTP JWTs verified server-side; tool scopes
  per role; bought-price/margin tools owner-admin only (§18.7).
- **Data:** hosted Supabase Postgres (ap-south-1), RLS enabled + forced.
  Core connects as the restricted **`core_app`** role (no `BYPASSRLS`, not
  table owner) and sets tenant/branch/actor/role claims per transaction
  with `SET LOCAL`; app/web/agent hold no DB credential and
  `anon`/`authenticated` have **no direct table grants** (security ADR
  D-SEC-1/D-SEC-2). The `service_role` key is **named background jobs
  only** (security ADR §3) — never request handling in this service.
  Migrations are plain SQL in `supabase/migrations/`.
