# ADR 0001 — Stack, repo layout, MCP transport, environments

- Status: **Proposed for Phase 0 reviewer gate** (owner defaults approved
  2026-12-28; this ADR records them, it does not re-decide them)
- Date: 2026-12-28
- **Amended 2026-12-30:** the owner chose self-hosted Supabase on their own Dev
  and production VPS, shared with other apps, instead of hosted (D16). It wins
  over every mention of hosted Supabase below. See
  `docs/operations/self-hosted-supabase.md`.
- Design refs: §8 (architecture), §8.9 (Supabase), §10A.0 (agents),
  §18.8–18.11 (defaults, Phase 0, slice), §19 (Ruchi Counter)
- Scope: Phase 0 step 1 (§18.9). Security/auth mechanics (B3) and money/GST
  (B4) are separate ADRs/specs; this ADR only fixes where they will live.

## Context

One codebase serves many restaurants by configuration only. Locked
invariants: backend is the only writer; runtime agents act only through our
MCP tools with tenant/role scopes, confirmation gates, and audit; bought
price/margin is owner-admin only; chef sees no prices, delivery sees
address + collect amount only. Owner-approved defaults: hosted Supabase
ap-south-1 for pilot, Android-only v1, Bluetooth 80mm printer v1, offline +
online payment + full console as separate gated phases, Ruchi Counter UI.

## Decision

### Languages / frameworks

| Surface | Choice | Why |
|---|---|---|
| Backend services (core-mcp, agent, gateway) | **TypeScript (strict) on Node LTS** (pin current LTS at Phase 0 exit; scaffold verified on Node 24) | One language across backend + web; contract-pack types generate once and compile in app/web/backend (§18.9 step 4); MCP official SDK is TS-first |
| HTTP framework (core-mcp/gateway) | **Fastify-class** (pin Fastify at Phase 0 exit) | Schema-validated routes align with contract pack; low overhead; plugin model fits auth/tenant middleware. Phase 0 hello uses Node built-ins only — framework arrives with dependencies, not before |
| Customer web (+ minimal owner web) | **React + TypeScript + Vite** SPA/PWA | Shopfront must load fast on low-end phones/data; PWA install optional; tenant slug routing; same TS types as backend. SSR/SEO is not a v1 requirement (discovery is WhatsApp/QR/link, not search) |
| Android owner/staff app | **Flutter (Dart)**, Android only v1 | Owner-approved; reuses VegiStore Flutter + Bluetooth ESC/POS printing experience; one codebase if iOS comes later (D12). Ruchi Counter tokens as `ThemeExtension` + `ColorScheme` (§19.4) |
| Database / auth / realtime / storage | **Hosted Supabase, ap-south-1**: Postgres + RLS, phone-OTP Auth, Realtime (nudge, not truth), Storage (private buckets, signed URLs), pgvector Phase 2 opt-in | §8.9 decision; managed PITR/Auth/Realtime for pilot; portable SQL + repo migrations keep hosted<->self-hosted an ops move, not a rewrite |
| LLM / STT / TTS | Replaceable plugins (§12.5), provider after Phase 0 Telugu eval spike | Supabase does not choose the model; meter per tenant with graceful fallback |

### Repo: single monorepo, npm workspaces

```
apps/android/        Flutter (not an npm workspace)
apps/web/            React+Vite target; static hello in Phase 0
services/core-mcp/   Core + MCP server — only business writer
services/agent/      Orchestrator + 8 specialists (Phase 2)
services/gateway/    WhatsApp/Telegram webhooks, transport only (Phase 2)
skills/<agent>/      9 Skill behaviour packs (MCP-only guardrails)
packages/contracts/  Contract pack v1 (schemas, types, money/state guards, tests)
supabase/            Migrations + RLS isolation tests (Phase 0 core schema)
docs/adr/  docs/operations/  tests/  scripts/  .github/workflows/
```

npm workspaces (not pnpm/turborepo yet): zero new tooling to learn, ships
with Node, enough for 4 JS packages. Revisit if build times or shared-package
count demand it. Phase 0 pins **no dependencies**: runnable code is plain
`.mjs` on Node built-ins so `npm test/lint/typecheck` work without
`npm install`. At Phase 0 exit, pin typescript + ESLint + Fastify + MCP SDK
+ Vite/React with a lockfile, and switch the same-named scripts/jobs to the
real tools (today `lint`/`typecheck` are honestly-labelled syntax/sanity
stand-ins — no tsc/ESLint exists on the build VM).

### MCP transport: Streamable HTTP, stateless-preferred

- One endpoint `POST /mcp` on core-mcp, JSON-RPC, official MCP TypeScript
  SDK once dependencies are pinned. Phase 0 returns an honest JSON-RPC 501
  (`-32601`) — no hand-rolled protocol, no fake tool results.
- **Stateless mode preferred**: any core-mcp instance can serve any call;
  tenant/branch/role are resolved server-side per call from the caller's
  Supabase JWT + Core membership tables, never trusted from tool arguments.
  Stateful sessions only if a tool demonstrably needs server-initiated
  streaming; Realtime/polling covers status push in the slice.
- Auth: Bearer JWT (phone-OTP) verified server-side; per-tool role scopes;
  idempotency keys, confirmation tokens, and audit per contract pack (§11).
  Agent runtime calls core-mcp over the private network / authenticated
  HTTPS; the agent session itself holds no DB credential or plugin secret.
- Supabase MCP is a **development/admin tool only** (§8.9) — never wired
  into the running product.

### Runtime topology

```
Customer web ─┐
Android app ──┼─ HTTPS ─> core-mcp ── restaurent_core + SET LOCAL claims ──> Supabase
WhatsApp/TG ──> gateway ─> agent ── MCP/HTTPS ──> core-mcp            (ap-south-1)
Owner web ────┘              │                                          Postgres+RLS (forced)
                             └─ LLM/STT/TTS plugins                     Auth/Realtime/
                                                                        Storage/pg_cron
```

- Channel webhooks land on **gateway** (signature verify, idempotency,
  tenant routing) so that logic lives in one TS codebase; Supabase Edge
  Functions are reserved for cron-triggered jobs (slot release, summaries,
  archive) if/when needed. Both paths call Core/MCP logic — neither writes
  tenant tables around invariants.
- Clients hold **no database credential and no direct table grants**:
  Supabase `anon`/`authenticated` roles get no grants on this schema
  (security ADR D-SEC-2), so a leaked publishable key reads nothing.
  Core connects as the restricted `restaurent_core` role (no `BYPASSRLS`, not
  table owner) and sets per-transaction claims with `SET LOCAL`
  (tenant/branch/actor/role); RLS is enabled **and forced**, so policies
  bind Core itself (D-SEC-1). The `service_role` key is used **only by
  named background jobs** (provisioning, anonymisation, archive, export,
  demo reset, backup verification, notification outbox — security ADR §3),
  never in request handling and never in app/web/agent.
- Hosting for the TS services is **not chosen in Phase 0** (no signups/
  spending authorised): any container/VM host in/near ap-south-1 works;
  services are stateless and read config from env (`.env.example` names).

### Environments

| Env | Supabase | Services | Data |
|---|---|---|---|
| local | Supabase CLI local stack (Docker) or dev project | `node`/`flutter run` on dev machine | Fictional seed only |
| dev | Hosted project (ap-south-1) | Manual deploy from branch | Fictional seed only |
| stage | Hosted project (ap-south-1) | Merge to main (once deploy is enabled) | Fictional seed; RLS/isolation suite |
| prod | Hosted project (ap-south-1), PITR tier | Tagged release, manual approval | Real tenants; backups + restore drill |

Separate Supabase project per environment; migrations are plain SQL in the
repo, applied by the migration runner in CI order dev -> stage -> prod
(docs/operations/ci-cd-observability.md). No environment exists yet — Phase 0
creates none and spends nothing.

## Alternatives considered

- **Polyrepo per service/app** — rejected: contract types, tokens, and
  config schema must change atomically across surfaces; one small team.
- **pnpm + Turborepo now** — deferred: real benefits at scale, but Phase 0
  needs zero-install hello-worlds; npm workspaces keep the door open.
- **Next.js for customer web** — rejected for v1: SSR/SEO not required,
  adds a server tier to operate; Vite SPA/PWA is cheaper on low-end phones.
  Revisit if search discovery becomes a requirement.
- **Kotlin/native Android** — rejected: owner-approved Flutter; VegiStore
  printing/app experience transfers; iOS-later option preserved.
- **Python backend** — rejected: splits contract types across languages,
  MCP SDK + web sharing weaker; team pattern is TypeScript/Supabase.
- **MCP over stdio** — rejected: local-process transport, wrong for a
  multi-tenant remote product with per-call auth/scopes.
- **Legacy MCP SSE transport** — rejected: superseded by Streamable HTTP.
- **Self-hosted Supabase on PlotFarms VPS for pilot** — rejected per D16
  default: hosted gives managed PITR/Auth/Realtime and least ops for pilot;
  portable SQL keeps exit real. Revisit on cost/control at scale.
- **Agents calling Supabase/Postgres directly** — rejected absolutely
  (§8.9): breaks scopes, confirmation gates, audit, margin boundary.

## Consequences

- Positive: one language/types pipeline; invariants enforced in exactly one
  writer; stateless services scale horizontally; tenant customisation stays
  data, never code; exit from hosted Supabase is an ops move.
- Costs/risks: TS toolchain pinning is Phase 0-exit work (until then
  typecheck is a stand-in and `server.ts` is uncompiled); Flutter cannot be
  built on this VM (owner-machine builds; CI Android job added when the
  project is generated); hosted Supabase tier cost must be validated
  against subscription economics before prices publish (D5/D16).
- Follow-ups: security/auth ADR (B3), money/GST spec (B4) and contract
  pack (B2) landed in Phase 0 (see exit report); provider spike execution
  (B7), hosting choice + deploy enablement remain gated.

## Hello-world verification (2026-12-28, this VM: Node v24.22.1, no Flutter/Dart/tsc)

```
$ npm test   # smoke tests + contract pack suite
✔ core-mcp GET /health
✔ core-mcp POST /mcp is honestly not implemented yet
✔ core-mcp unknown route is 404 JSON
✔ web hello page serves Ruchi Counter placeholder
ℹ tests 67, pass 67, fail 0   (4 smoke + 63 contract-pack, 2026-12-28 reviewer fixes)

$ npm run lint       -> lint(sanity stand-in): OK (files scanned)
$ npm run typecheck  -> typecheck(syntax-only stand-in): OK

$ CORE_MCP_PORT=8787 node services/core-mcp/src/server.mjs &
$ curl localhost:8787/health
{"status":"ok","service":"core-mcp","phase":"phase-0-hello","version":"0.0.0"}  HTTP 200
$ curl -X POST localhost:8787/mcp -d '{}'
{"jsonrpc":"2.0","id":null,"error":{"code":-32601,"message":"MCP tools not implemented in Phase 0 scaffold"}}  HTTP 501

$ WEB_PORT=8080 node apps/web/server.mjs &
$ curl localhost:8080/   -> HTTP 200, <title>PlotFarms-Restaurent — Phase 0 hello</title>

$ node services/agent/src/index.mjs    -> structured JSON hello log
$ node services/gateway/src/index.mjs  -> structured JSON hello log
```

Unrun: Flutter app (no SDK on VM — owner-machine commands in
`apps/android/README.md`), TypeScript compilation (no tsc), anything
Supabase/provider/store related (no signups authorised in Phase 0 scaffold).
