# PlotFarms-Restaurent

Working name (final name/branding is open decision D1 — decide before first
store listing; avoid the "Restaurent" spelling in a public listing unless it
is a deliberate brand choice). One codebase, many restaurants: each tenant is
customised by **configuration only** (branding, modules, channels, menu
sessions, delivery/payment rules) — never by a code fork.

Design source of truth:
`~/workspace/your_files/plotfarms-restaurent-design/PlotFarms-Restaurent-Design.md`
(§8 architecture, §8.9 Supabase, §10A agents, §11 MCP tools, §18 readiness,
§19 "Ruchi Counter" UI). Status: **Phase 0 close-out + vertical slice
backend built** ("one restaurant, web order → kitchen → bill", §18.11) —
see `docs/phase-0/close-out-and-slice.md`. No deploy, no real secrets yet (owner STOP steps in that doc).

**Start here:** [set up and test on a Windows PC](docs/local-setup-windows.md).
Then the Dev server, then production:
[server guide](docs/operations/self-hosted-supabase.md).

## Locked defaults (owner-approved 2026-12-28)

- **Self-hosted Supabase** on the owner's Dev and production VPS, shared with
  other apps, in schemas of its own (owner, 2026-12-30; replaces D16). Setup,
  backups and security: `docs/operations/self-hosted-supabase.md`.
- **Android only** in v1 (Flutter); iOS later (D12). Customers use web /
  WhatsApp / Telegram — there is no customer app.
- Backend **TypeScript on Node LTS**; agents reach data **only** through our
  MCP tools — never direct DB, never the Supabase MCP server, never a
  service-role key in app/web/agent (§8.9). Core itself connects as the
  restricted `restaurent_core` role with per-transaction `SET LOCAL` claims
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
apps/android/       Flutter owner/staff app (owner, manager, cashier, chef, delivery)
apps/web/           Customer web (+ minimal owner web later) — static hello now
services/core-mcp/  Core tools API: the ONLY business writer (MCP transport later)
services/agent/     Agent runtime: orchestrator + 8 specialists (Phase 2)
services/gateway/   WhatsApp/Telegram webhook gateway (Phase 2)
skills/             9 agent Skill definitions (behaviour packs, MCP-only)
packages/contracts/ Contract pack v1: schemas, types.d.ts, money/state guards + tests
supabase/           Migrations 0001-0005 (RLS forced) + isolation test suite
docs/               ADRs, security, money/GST, state machines, providers, operations, phase-0
.github/workflows/  CI (contract/RLS/secret-scan jobs real in YAML, unrun until push; deploy disabled)
tests/              node:test smoke + vertical-slice integration (PGlite)
scripts/            RLS runner, demo seed, ESLint/tsconfig, sanity checks
```

## How to run (vertical slice, local)

Requires Node >= 20 (developed on Node 24).

```bash
npm install
npm run dev:core         # core API on in-process PGlite + demo seed -> :8787
                         # prints demo tenant slug, role phones, activation codes
npm run demo:seed        # persistent local PGlite seed (see close-out doc)
npm test                 # contracts + smoke + slice integration tests
npm run test:rls         # RLS isolation SQL suite on PGlite
npm run lint             # ESLint (pinned) + secret/sanity check
npm run typecheck        # tsc strict (contracts types + core TS surface)
npm run dev:web          # customer web app
npm run dev:chat         # chat gateway + local chat test page -> :8788
# Manual phone/walk-in order entry: owner/manager/cashier, web "Take
# order" after staff login + Android "Take Order" tab (docs/manual-orders.md)
PA_CONNECTOR_DEMO=1 npm run dev:core
                         # PA Connector plugin demo ON (default OFF per tenant;
                         # docs/pa-connector.md)
```

Backend runtime is plain ESM `.mjs`; `typescript` + `eslint` are pinned
devDeps and the TS surface (`services/core-mcp/src/types.ts`, `server.ts`)
is typechecked against `packages/contracts/types.d.ts`. With
`CORE_APP_DATABASE_URL`/`DATABASE_URL` set, Core uses the `pg` driver
against a real Postgres instead of local PGlite (identical SQL; setup is
an owner STOP step — `docs/operations/self-hosted-supabase.md`).

Android: see `apps/android/README.md`. CI builds an installable test APK
(artifact `staff-app-test-build`) on every pull request.

## Phase 0 vs the first slice

- **Phase 0 (§18.9):** stack/security/money ADRs, contract pack, state
  machines, provider spikes plan, CI/observability skeleton, re-estimate.
  Close-out: toolchain pinned, RLS suite green on PGlite.
- **First slice (§18.11):** backend done (activation + OTP, menu/sessions,
  server-side `cart_quote` + GST, scheduled slots, order lifecycle,
  KOT/delivery role views, cash/UPI-on-delivery, audit, RLS tests).
  Deferred: wizard/billing, full console.

- **Phase 1 (`0007_phase1_core.sql`):** GST invoices numbered at
  acceptance, owner settings and module switches (`config_update`), staff
  invites and suspension, activity list (`audit_list`), scheduled orders
  released to the kitchen, request limits, web ordering hardening, full
  staff app with Bluetooth printing. Not done: setup on the servers, a test
  on a physical printer.
- **Login codes (`0008_login_by_email.sql`):** `LOGIN_CODE_SENDER` picks
  who sends them: `email`, `whatsapp`, `msg91` or `message_central`. Only
  `email` is connected (any SMTP account). To try it locally with Zoho
  ZeptoMail, put these in a git-ignored `.env` file in this folder and run
  `npm run dev:core`:

  ```
  LOGIN_CODE_SENDER=email
  SMTP_HOST=smtp.zeptomail.com
  SMTP_PORT=465
  SMTP_USER=emailapikey
  SMTP_PASSWORD=
  EMAIL_FROM=
  DEMO_LOGIN_EMAIL=
  ```

  `SMTP_PASSWORD` is in ZeptoMail under the Agent's SMTP/API section, SMTP
  tab. `EMAIL_FROM` must be on a domain verified in ZeptoMail.
  `DEMO_LOGIN_EMAIL` is your own address, so the demo staff codes come to
  you. Port 587 also works. The phone number stays the identity;
  with email codes it is not itself verified. A code goes only to the
  email saved on the account.

- **Phase 2 (`0010_chat.sql`):** ordering and running the restaurant by chat,
  in Telugu and English: 9 agents that reach data only through Core's MCP
  endpoint, a WhatsApp/Telegram gateway, voice, human handover, PA
  registration command. See [docs/chat-and-agents.md](docs/chat-and-agents.md).
  Not done: a test with real WhatsApp, Telegram, speech or Claude accounts.
- **Phase 3 (`0011` to `0015`):** stock and purchase orders, attendance,
  shifts and tasks, table bookings, refunds with credit notes, reports, and
  orders taken without internet. Online payment works against a stand-in on a
  PC only; no payment company is connected. See
  [docs/restaurant-operations.md](docs/restaurant-operations.md).
- **Add-ons (`0016` to `0018`):** table orders with split bills and table QR
  codes, discounts with approval, UPI QR, day close, kitchen timers, pausing
  online orders, menu file, required choices, happy hours, coupons and points.
  Each one is off until the owner switches it on. See
  [docs/add-ons.md](docs/add-ons.md).

## Secrets

Never commit real secrets. `.env.example` lists placeholder **names** only;
real values live in the hosting provider's secret store / local `.env`
(git-ignored). `service_role` key: named background jobs only, never
request handling or app/web/agent. Core's DB login is the restricted
`restaurent_core` role; the activation-code pepper lives only in Core's secret
store.
