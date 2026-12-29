# PlotFarms-Restaurent

Working name (final name/branding is open decision D1 — decide before first
store listing; avoid the "Restaurent" spelling in a public listing unless it
is a deliberate brand choice). One codebase, many restaurants: each tenant is
customised by **configuration only** (branding, modules, channels, menu
sessions, delivery/payment rules) — never by a code fork.

Design source of truth:
`~/workspace/your_files/plotfarms-restaurent-design/PlotFarms-Restaurent-Design.md`
(§8 architecture, §8.9 Supabase, §10A agents, §11 MCP tools, §18 readiness,
§19 "Ruchi Counter" UI). This repo is **Phase 0**: contracts + spikes +
scaffold. No feature code, no deploy, no real secrets yet.

## Locked defaults (owner-approved 2026-12-28)

- Hosted Supabase, region **ap-south-1** (Mumbai), for v1/pilot (D16).
- **Android only** in v1 (Flutter); iOS later (D12). Customers use web /
  WhatsApp / Telegram — there is no customer app.
- Backend **TypeScript on Node LTS**; agents reach data **only** through our
  MCP tools — never direct DB, never the Supabase MCP server, never a
  service-role key in app/web/agent (§8.9). Core itself connects as the
  restricted `core_app` role with per-transaction `SET LOCAL` claims
  under forced RLS; `anon`/`authenticated` have no direct table grants;
  `service_role` is named background jobs only (security ADR §3).
- Printer v1: **Bluetooth 80mm only**. Offline sync, online payment, and the
  full owner console are **separate gated phases**, not Phase 1 scope.
- UI: **Ruchi Counter** (§19) — Shopfront density for customers, Counter
  density for staff, Kitchen dark mode; tenant changes seed colour/logo only.
- Defaults D7/D9/D10/D14/D15 as recommended in §18.8 (slots, OTP-to-order,
  GST-inclusive, delivery shapes, activation-code lifetimes).

## Structure

```
apps/android/       Flutter owner/staff app (placeholder; SDK not on this VM)
apps/web/           Customer web (+ minimal owner web later) — static hello now
services/core-mcp/  Core + MCP server: the ONLY business writer to Supabase
services/agent/     Agent runtime: orchestrator + 8 specialists (Phase 2)
services/gateway/   WhatsApp/Telegram webhook gateway (Phase 2)
skills/             9 agent Skill definitions (behaviour packs, MCP-only)
packages/contracts/ Contract pack v1: schemas, types.d.ts, money/state guards + tests
supabase/           Core migration (RLS forced) + isolation test suite + runner
docs/               ADRs, security, money/GST, state machines, providers, operations, phase-0
.github/workflows/  CI (contract/RLS/secret-scan jobs real in YAML, unrun until push; deploy disabled)
tests/              Zero-dependency smoke tests (node:test)
scripts/            Zero-dependency checks (lint/typecheck stand-ins, see below)
```

## How to run (Phase 0 hello-worlds, zero dependencies)

Requires Node >= 20 (developed on Node 24). No `npm install` needed yet.

```bash
npm test                 # smoke tests + contract pack suite (packages/contracts/*.test.mjs)
npm run lint             # syntax + JSON/YAML sanity (scripts/check.mjs)
npm run typecheck        # see note below — syntax-only until tsc is pinned
npm run dev:core         # core-mcp hello server  -> http://localhost:8787/health
npm run dev:web          # static web hello       -> http://localhost:8080/
node services/agent/src/index.mjs     # agent hello stub
node services/gateway/src/index.mjs   # gateway hello stub
```

Android: Flutter SDK is **not installed on this VM**; `apps/android/` is an
unrun placeholder. Owner-machine commands are in `apps/android/README.md`.

TypeScript note: the backend target is TypeScript (strict), but no compiler
is installed here and Phase 0 pins no dependencies, so runnable code is
plain `.mjs` (Node built-ins only) and `services/core-mcp/src/server.ts`
shows the TS shape of the same server. Pinning `typescript` + ESLint and
switching `typecheck`/`lint` to the real tools is a Phase 0-exit task
(ADR 0001); until then those scripts honestly do syntax/sanity checks only.

## Phase 0 vs the first slice

- **Phase 0 (now, §18.9):** stack/security/money ADRs, contract pack, state
  machines, provider spikes, CI/observability skeleton, re-estimate,
  reviewer gate. Exit = PASS + slice authorised.
- **First slice (§18.11, after Phase 0):** "One restaurant, web order →
  kitchen → bill" — provisioning by config, activation code + OTP, menu/
  sessions, server-side `cart_quote` + GST, customer web ordering with
  scheduled slots, Android cashier/chef/delivery/owner views, Bluetooth
  80mm KOT+bill, cash/UPI-on-delivery, audit, RLS/isolation tests in CI.
  Deferred from the slice: WhatsApp/Telegram, agents/voice, online payment,
  inventory, employee, reservations, offline, wizard/billing, full console.

## Secrets

Never commit real secrets. `.env.example` lists placeholder **names** only;
real values live in the hosting provider's secret store / local `.env`
(git-ignored). `service_role` key: named background jobs only, never
request handling or app/web/agent. Core's DB login is the restricted
`core_app` role; the activation-code pepper lives only in Core's secret
store.
