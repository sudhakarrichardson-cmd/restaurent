# Phase 0 close-out + vertical slice — backend

Status: backend slice built and tested locally (2026-12-28). "One
restaurant, web order → kitchen → bill" (§18.11) runs end-to-end against
real Postgres with forced RLS. No external signup, spending, or secrets
were used; hosted Supabase setup remains an owner STOP step (below).

## Run it (local demo, zero external services)

```bash
npm install
npm run dev:core        # in-process PGlite, migrations + demo seed, :8787
```

`dev:core` prints the fictional demo tenant (`demo-dosa-house`), role
phones, and one-time activation/staff-invite codes. All dev affordances —
demo seed, dev secret/pepper defaults, `devOtp`/`dev_otp` in
`POST /api/auth/otp/request` responses, wildcard CORS — require explicit
`ALLOW_DEV_AUTH=1` opt-in (the `dev:core`/`demo:seed`/`test` npm scripts
set it). `NODE_ENV` alone never enables them: a deploy that forgets
`NODE_ENV=production` still refuses dev defaults, returns no OTP, seeds
nothing, and serves CORS only for `CORE_CORS_ORIGINS` origins. In real
deployments the OTP code goes through the OTP provider, never the API.

Persistent local data instead of in-memory:

```bash
npm run demo:seed       # seeds node_modules/.cache/plotfarms-pglite (PGLITE_DATA_DIR to override)
PGLITE_DATA_DIR=$PWD/node_modules/.cache/plotfarms-pglite npm run dev:core
npm run demo:seed -- --force   # wipe + re-seed (fresh codes)
```

Demo phones (fictional): owner `+919000000011`, manager `…12`, cashier
`…13`, chef `…14`, delivery `…15`/`…16`, customer `…21`.

Example flow:

```bash
# guest menu
curl -s -X POST localhost:8787/api/tools/menu_browse \
  -H 'content-type: application/json' -d '{"tenantSlug":"demo-dosa-house"}'
# OTP login (devOtp in response, dev only)
curl -s -X POST localhost:8787/api/auth/otp/request \
  -H 'content-type: application/json' \
  -d '{"phone":"+919000000021","tenantSlug":"demo-dosa-house"}'
curl -s -X POST localhost:8787/api/auth/otp/verify \
  -H 'content-type: application/json' \
  -d '{"phone":"+919000000021","tenantSlug":"demo-dosa-house","code":"<devOtp>"}'
# -> { ok:true, data:{ token, role:"customer", ... } }
curl -s -X POST localhost:8787/api/tools/order_place \
  -H 'content-type: application/json' -H "authorization: Bearer <token>" \
  -H 'idempotency-key: demo-1' \
  -d '{"orderType":"takeaway","paymentMethod":"pay_at_counter",
       "lines":[{"itemId":"<id from menu_browse>","qty":1}]}'
```

## API surface

Envelope everywhere: `{ ok:true, data }` | `{ ok:false, error:{ code,
message, details? } }`.

| Route | Notes |
|---|---|
| `GET /health` | liveness |
| `POST /api/auth/otp/request` | `{phone, tenantSlug}` or `{phone, pending_activation_token}`; rate-limited (5/15 min per tenant+phone+purpose → `OTP_RATE_LIMITED`); `devOtp`/`dev_otp` only with `ALLOW_DEV_AUTH=1` |
| `POST /api/auth/otp/verify` | `{phone, tenantSlug, code}` (web: `otp` instead of `code`; Android: `{phone, otp, code, pending_activation_token}` completes activation) → HMAC-signed token (12h); wrong-code attempts are committed in their own transaction so the 5-attempt limit actually engages; role/tenant/branch resolved server-side; new customers auto-register |
| `POST /api/auth/activation/redeem` / tool `redeem_activation_code` | Direct `{code, phone, otp, deviceInstallationId}`, or Android code-only `{code}` → reserve + public bundle + 30-min `pending_activation_token` (no session/data access), completed by OTP verify. 16-char code, prefix+HMAC, OTP-bound to invited phone, mints membership + device credential + token; reuse → `ACTIVATION_CODE_USED`; prefix collisions retry on insert |
| `POST /api/tools/:tool` | Bearer token; guest tools (`get_tenant_config`, `menu_browse`, `cart_quote`, `get_available_slots`, `redeem_activation_code`) accept `tenantSlug` without a token; `Idempotency-Key` header supported |
| `GET /api/orders/:id/status` | polling status |
| `POST /mcp` | 501 — MCP Streamable HTTP transport is a later phase; tools are served over `/api/tools` now |

Tools: `get_tenant_config` (+`_owner` alias), `menu_browse`, `cart_quote`
(GST money spec via `packages/contracts` `quoteCart`), `get_available_slots`,
`order_place` (idempotency key + replay/conflict, atomic slot capacity →
`SLOT_FULL`/`SLOT_CLOSED`, scheduled + ASAP, price/address snapshots,
cash/UPI-on-delivery + pay-at-counter), `order_status`, `order_queue`,
`order_accept` (placed→accepted, scheduled_pending→scheduled),
`order_reject` (reason mandatory), `kot_list` (price-free),
`order_kitchen_update`, `order_assign_delivery`, `delivery_assigned_list`
(address + collect only), `order_delivery_update`, `payment_record`
(cash/UPI, partial allowed, overpay refused), `order_cancel_request`
(free-cancel window for customers; staff/owner paths per state machine),
`menu_item_create/update/availability_set` (owner; chef sold-out toggle),
`daily_sales` (owner only — staff refused 403), `create_staff_invite`
(owner/manager; never mints owner). Every write writes `audit_log`;
order state changes also append `order_status_history`.

Field naming: tool inputs/outputs are camelCase (`orderId`, `pricePaise`,
`lines:[{itemId, variantId, addonIds, qty}]`); snake_case aliases are
accepted for most inputs, as are the live client shapes (web
`fulfilment: delivery|pickup`, `items[]`, `customer{name,phone}`, `note`,
`paymentMethod:"cash"`; Android `order_id`/`to_state`/`idempotency_key`) —
covered by `tests/client-shape.test.mjs` in `npm test`. The nested
`quote` object keeps the contract pack's snake_case money fields verbatim
(`grand_total_paise`, …) — it is the exact `quoteCart` snapshot stored on
the order, so bill = quote.

Delivery pricing (slice): client-supplied `distanceKm` is **ignored** for
money and eligibility. Delivery is the server-configured flat charge
(`delivery.flat_charge_paise`) with `free_above_paise` threshold, and
eligibility is a server-side zone check against
`delivery.service_pincodes` / `delivery.service_areas` (address pincode
or area/city must match when configured; demo: `524201` / `Kavali`).
Distance bands stay in config for the future geocoded phase.

Concurrency/idempotency: order transitions lock the row (`FOR UPDATE`)
and conditional-update on the validated state; `payment_record` applies
the amount under the row lock via `app.record_payment_amount` (migration
`0003`), so concurrent collections cannot over-collect. The
`order_place` idempotency hash covers the full normalised payload (lines,
fulfilment, slot, payment, address + distance fields, customer, channel,
note), and a slot from another branch is refused.
`order_assign_delivery` is allowed only in
`accepted|preparing|ready|delivery_failed`. `menu_item_create/update`
reject any bought-price field (contract: selling price only; bought
price stays in owner-only `item_cost`).

## Database

- Migrations: `supabase/migrations/0001_phase0_core.sql` (Phase 0 spine)
  + `0002_vertical_slice.sql` (menu sessions/item-session links, variants,
  addons, slots, order snapshot columns, status history, customer
  addresses, OTP challenges, device credentials, idempotency records;
  chef/delivery views extended price-free; definer functions
  `reserve_slot`/`release_slot`/`apply_payment_state`/
  `resolve_*_by_phone`/`validate_delivery_member`)
  + `0003_reviewer_fixes.sql` (order `notes`, atomic
  `record_payment_amount`, slot branch enforcement, conditional
  chef/delivery state updates).
- Migration runner (`services/core-mcp/src/db.mjs` `migrate()`): tracked
  in `public.schema_migrations` (name + sha256 checksum, recorded in the
  same transaction as the migration); boot applies only unapplied files
  in order — never replays (replaying 0001 after 0002/0003 extended its
  views crashed persistent `PGLITE_DATA_DIR` restarts, 42P16). A
  pre-tracking DB (schema present, no tracking rows) is adopted via
  per-migration marker objects (`public.tenant`, `public.menu_session`,
  `app.record_payment_amount(uuid, bigint)`), prefix only, then the rest
  apply normally. Applied files are immutable: checksum mismatch fails
  boot (add a new migration, or wipe the local PGlite dir). New
  migrations: transactional DDL only, exactly one outer `BEGIN;`/`COMMIT;`
  pair (runner strips it and wraps body + tracking insert atomically).
  `schema_migrations` has no grants to `core_app`/`anon`/`authenticated`/
  PUBLIC. Regression tests: `tests/migrations.test.mjs`.
- Security model unchanged from 0001: Core connects as restricted
  `core_app` (NOBYPASSRLS), `SET LOCAL ROLE core_app` + `app.*` claims per
  transaction, RLS enabled + **forced** on every table, no grants to
  `anon`/`authenticated`/PUBLIC, no DELETE for `core_app`, bought price
  only in `item_cost` (owner-only), chef price-free view, delivery
  assigned-only view.
- Local/tests: **PGlite** (`@electric-sql/pglite` + pgcrypto contrib) —
  real Postgres WASM in-process, same SQL. Hosted/any Postgres: set
  `CORE_APP_DATABASE_URL` (or `DATABASE_URL`) and the `pg` driver is used
  with identical queries. Auto-migrate/auto-seed happen only for PGlite
  (or `RUN_MIGRATIONS=1`); a hosted `core_app` login has no DDL rights by
  design, so migrations run through the migration-owner path.

## Tests / checks

```bash
npm test          # contracts + smoke + vertical-slice integration (PGlite)
npm run test:rls  # RLS isolation SQL suite on PGlite (statement-by-statement)
npm run lint      # ESLint (pinned) + repo/secret sanity check
npm run typecheck # tsc strict on contracts types + core TS surface
```

Toolchain pinned exact in `package.json`/`package-lock.json`:
`typescript`, `eslint`, `@eslint/js`, `globals`, `@types/node` (dev);
`pg`, `@electric-sql/pglite` (runtime). ESLint/tsconfig live in
`scripts/` (`scripts/eslint.config.mjs`, `scripts/tsconfig.json`).
Runtime code is plain ESM `.mjs`; `services/core-mcp/src/types.ts` +
`server.ts` pin the TS surface typechecked against the contract pack —
full TS conversion of the runtime remains ADR 0001 follow-up work.

Integration coverage (`tests/vertical-slice.test.mjs`): envelope/auth
errors, guest vs owner config audiences, OTP wrong/expired, bill = quote
GST, full delivery flow with KOT price-free + delivery assigned-only
payload checks, daily_sales staff refusal, idempotency replay/conflict,
slot race for the last seat (`SLOT_FULL`) + cancel release, cancel
window, invalid transitions/mandatory reasons/overpay, cross-tenant
denial, activation/invite redeem + reuse, menu admin + snapshot freeze,
takeaway pickup + audit rows, direct RLS checks (chef base-table 0 rows,
`item_cost` owner-only, `anon` permission denied).

## Hosted Supabase — owner setup steps (STOP: not done, needs approval)

Nothing below has been done. No project was created and no keys exist.

1. Owner approves creating the hosted Supabase project (region
   **ap-south-1**, D16) and the plan/spend.
2. Create project; record project ref. Keep `service_role` key in the
   secret store for named background jobs only — never in app/web/agent
   or Core request handling.
3. Apply migrations as the migration owner (Supabase SQL editor / CLI /
   CI migration step): every file in `supabase/migrations/`, `0001` to
   `0008`, in order. Simplest: run Core once with
   `DATABASE_URL=<migration owner>` and `RUN_MIGRATIONS=1`. The owner need
   not be a superuser (hosted `postgres` is not one);
   `tests/hosted-roles.test.mjs` proves this on real Postgres 16. Verify role creation
   (`core_app`, `app_definer` NOLOGIN NOBYPASSRLS) succeeded; if hosted
   privileges reject parts, provision via the approved ops path with the
   same attributes — never weaken to `service_role` for requests.
4. Enable `core_app` login with a secret-store password; set
   `CORE_APP_DATABASE_URL` in Core's environment only.
5. Set Core secrets: `CORE_TOKEN_SECRET`, `ACTIVATION_CODE_PEPPER`
   (required — dev defaults exist only under explicit `ALLOW_DEV_AUTH=1`,
   which must never be set in a deployed environment),
   `NODE_ENV=production`, `CORE_CORS_ORIGINS` for the web origin,
   `CORE_TRUSTED_PROXIES` (number of proxies in front of Core, so request
   limits count real client addresses).
6. Run `DATABASE_URL=<disposable-or-staging> npm run test:rls` against a
   staging/disposable database (the suite seeds/deletes its own tenants;
   never point it at production data).
7. Provision the first real tenant (provisioning job / manual SQL as
   migration owner: tenant + branch + config + owner activation code),
   then the owner redeems the code in the app.
8. Login codes: set `LOGIN_CODE_SENDER=email` with `SMTP_HOST`,
   `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `EMAIL_FROM` in Core's
   secret store. **Without a sender nobody, staff included, can log in to
   a hosted Core** (`LOGIN_CODES_OFF`); a bad setting stops Core at
   startup. `whatsapp`, `msg91` and `message_central` are reserved names
   and not connected; SMS also needs DLT paperwork. Staff need an email
   saved (`staff_update {email}`, or typed at activation). A customer
   first created by a phone order has none, so cannot use email login
   until one is saved; there is no screen for that yet.

## Unrun / known gaps

- Hosted Supabase itself: unrun. The `pg` driver path, all migrations as a
  non-superuser owner and the RLS suite pass on a real Postgres 16.
- MCP Streamable HTTP transport (`POST /mcp`): 501 by design; agent
  runtime must use `/api/tools` until the MCP SDK phase.
- OTP delivery provider, WhatsApp/Telegram gateways, online payment,
  printing, offline sync, inventory/employee/reservations, wizard/billing:
  later gated phases, not in this slice.
- Flutter/Android compile: not on this VM (separate specialist/owner
  machine).
- `daily_sales` day boundary is UTC date for now; tenant-timezone
  business date is a follow-up.
- CORS is `*` only under `ALLOW_DEV_AUTH=1` (local demo); deployed
  environments must set `CORE_CORS_ORIGINS` (default: no CORS origins).
