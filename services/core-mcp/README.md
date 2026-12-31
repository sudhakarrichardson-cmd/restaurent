# core-mcp — Core platform + MCP server

The single business writer. Every order, price, stock, payment-record and
config change goes through Core invariants here; app/web/agents never write
tenant tables directly, and runtime agents hold no DB credential (§8.9).

**Status:** vertical-slice tools API (see
`docs/phase-0/close-out-and-slice.md` for the full surface + demo).

```bash
npm run dev:core          # PGlite + migrations + demo seed, :8787
curl localhost:8787/health
curl -X POST localhost:8787/api/tools/menu_browse \
  -H 'content-type: application/json' -d '{"tenantSlug":"demo-dosa-house"}'
curl -X POST localhost:8787/mcp -d '{}'   # 501: MCP transport is a later phase
```

Layout: `src/server.mjs` (HTTP + envelope), `src/tools.mjs` (tool
implementations, one RLS-claims transaction each),
`src/pa-connector.mjs` (PA Connector plugin: `POST /pa/inbound`, HMAC
auth, default OFF per tenant — `docs/pa-connector.md`), `src/auth.mjs` (OTP,
signed tokens, activation codes), `src/db.mjs` (PGlite local / `pg`
hosted, same SQL), `src/seed.mjs` (fictional demo tenant), `src/types.ts`
+ `src/server.ts` (typechecked TS surface).

## Decisions pinned here (ADR 0001)

- **Language/runtime:** TypeScript (strict) on Node LTS is the target;
  the slice runtime is plain ESM `.mjs` with `typescript` + `eslint`
  pinned at Phase 0 close-out (`npm run typecheck`/`lint`). Full TS
  conversion of the runtime is follow-up work.
- **MCP transport: Streamable HTTP** — one `POST /mcp` endpoint, JSON-RPC,
  stateless mode preferred (scale horizontally; tenant/branch/role resolved
  server-side from the caller's JWT + Core membership tables, never trusted
  from request arguments). stdio is rejected for a multi-tenant remote
  product; legacy SSE-only transport is not adopted. The official MCP
  TypeScript SDK is adopted when dependencies are pinned; Phase 0 does not
  hand-roll protocol handling beyond the honest 501 above.
- **Auth:** phone OTP (HMAC-stored challenges) → Core-signed bearer token;
  tenant/branch/role resolved server-side from membership/customer tables,
  never from request arguments; bought-price/margin owner-only (§18.7).
  Supabase Auth JWT verification replaces the Core token when Supabase
  Auth is adopted.
- **Data:** self-hosted Supabase Postgres, schemas `restaurent` and
  `restaurent_app`, RLS enabled + forced.
  Core connects as the restricted **`restaurent_core`** role (no `BYPASSRLS`, not
  table owner) and sets tenant/branch/actor/role claims per transaction
  with `SET LOCAL`; app/web/agent hold no DB credential and
  `anon`/`authenticated` have **no direct table grants** (security ADR
  D-SEC-1/D-SEC-2). The `service_role` key is **named background jobs
  only** (security ADR §3) — never request handling in this service.
  Migrations are plain SQL in `supabase/migrations/`, applied by
  `db.mjs` `migrate()` with `restaurent.schema_migrations` tracking (only
  unapplied files run; pre-tracking DBs adopted via marker objects;
  applied files immutable — see `docs/phase-0/close-out-and-slice.md`).
