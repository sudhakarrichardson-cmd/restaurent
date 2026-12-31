# PA Connector plugin (PlotFarms Personal Assistant)

Inbound adapter that lets the PlotFarms Personal Assistant (PA) place
orders with a restaurant tenant, following the frozen App Interface v1
pattern used by the VegiStore/Textiles adapters. **Default OFF for every
tenant.** PA interprets and confirms with the customer; this app owns the
menu truth, pricing, GST, slots, invoicing and money. PA never collects
payment and never sees cost data.

Schemas: `packages/contracts/schemas/pa_inbound.request.schema.json`,
`pa_inbound.response.schema.json`. Implementation:
`services/core-mcp/src/pa-connector.mjs` + migration
`supabase/migrations/0004_pa_connector.sql` (RLS role `pa`).

## Connect a restaurant

```
npm run pa:register -- demo-dosa-house           # switch on, make app id + secret
npm run dev:core                                 # restart, so it reads the secret
npm run pa:register -- demo-dosa-house --check   # one signed request, as PA sends
```

It prints the app id and address; the secret goes only into `.env`. Real use also
needs a public https address and the same app id and secret entered on PA's side.
Neither exists yet, so no live registration has been done. A database on another
computer is refused unless you add `--server`.

## Endpoint and auth

```
POST /pa/inbound
x-pa-timestamp: <unix seconds>
x-pa-signature: sha256=<hex HMAC_SHA256(secret, "<timestamp>.<raw body>")>
Content-Type: application/json

{ "app_id": "demo-dosa-house-pa", "action": "check_availability", ... }
```

- `app_id` maps **server-side** to tenant + branch
  (`app.pa_resolve_app`); request fields can never assert tenant, branch
  or role. `app_id` is **unique across tenants** (unique index,
  migration 0006); a duplicate in legacy data is refused hard, never
  resolved to an arbitrary tenant. A configured `branch_id` that is
  invalid/inactive/another tenant's fails with `500 PA_INVALID_CONFIG`
  after HMAC — there is no silent fallback to another branch (fallback
  to the first active branch happens only when `branch_id` is unset).
- The shared secret lives only in a server env var. Config holds the env
  var **name** (`secret_env`, must match `PA_*`), never a value.
- Timestamp must be within ±5 minutes (replay window). `place_order` is
  additionally idempotent on `pa_request_id`.
- Unknown `app_id`, wrong secret, missing signature, duplicate `app_id`
  and missing/invalid secret config all return the same
  `401 PA_UNAUTHENTICATED` (no existence/config leak; operator detail
  goes to the server log only). Signature is verified **before**
  staleness, so only a caller who proved the secret can learn its
  timestamp was stale: `401 PA_TIMESTAMP_STALE`.
- Rate limit per `app_id` (`rate_limit_per_minute`, default 60, fixed
  1-minute window) → `429 RATE_LIMITED`. The limiter is in-process:
  a multi-instance deploy must move it to a shared store first.
- Responses use the standard envelope `{ ok, data } | { ok, error }`.

## Switch, config, plan gating (owner surface)

Public config (the switch; visible to owner in `get_tenant_config`):

```jsonc
"modules": {
  "pa_connector": {
    "enabled": false,                    // default OFF
    "capabilities": {                    // declared + enforced server-side
      "check_availability": true, "place_order": true,
      "order_status": true,
      "cancel": true,                    // cancel only if declared
      "scheduled_orders": true,          // false = ASAP only
      "delivery": true, "takeaway": true // false = that type refused
    },
    "cancel_window_minutes": 10
  }
}
```

Owner-only config (connection details; never guest/staff visible):

```jsonc
"pa_connector": {
  "app_id": "demo-dosa-house-pa",
  "secret_env": "PA_DEMO_SECRET",        // env var NAME only
  "branch_id": "<branch uuid>",          // optional; default first active
  "service_pincodes": ["524201"],        // optional; default delivery config
  "rate_limit_per_minute": 60
}
```

- Switch off → `403 MODULE_DISABLED` (design §12.9.3 name; checked
  **after** HMAC, so unauthenticated callers learn nothing), no
  menu/order data in the body.
- Capabilities are enforced, not just declared: `scheduled_orders`,
  `delivery` or `takeaway` set `false` (or the type absent from
  `order_types`, or the scheduled-orders module off) refuses that
  fulfilment in both `check_availability` and `place_order` with
  `403 PA_CAPABILITY_NOT_SUPPORTED`. Absent capability keys default to
  the restaurant's modules/order types; `cancel` defaults off.
- **Empty service area + enabled = invalid config:** if the effective
  pincodes (connector `service_pincodes` when set — an explicit `[]`
  counts as empty — else delivery config) are empty/malformed, every
  authenticated call fails `500 PA_INVALID_CONFIG` instead of offering
  the restaurant everywhere.
- Every **authenticated** call outcome (accepted/refused + reason code,
  including `check_availability` and `order_status`) is audit-logged
  (`pa.<action>`, source `pa`; no secret/customer/prices in detail).
  Pre-auth failures are not audited (tenant unproven).
- Malformed payloads (wrong types, non-object body, bad ids) are
  `400 VALIDATION_ERROR`, never 500.
- Plan gating: if owner config carries `plan_addons` (or `plan.addons`)
  and it does not contain `"pa_connector"` →
  `403 PA_PLAN_NOT_INCLUDED`. No addons configured = no plan gate.
- Owner display: `get_tenant_config` as owner returns both sections
  above (switch + app_id/secret_env name). There is no Android/web
  settings screen for it yet — config + this doc are the surface.

## Actions

### check_availability (read-only)

`{ order_type, address?: {pincode}, slot_id? | scheduled_for?, items: [{item_id|name, variant_id|variant_name?, addon_ids?, qty}] }`

Per item: `status` `available | partial | unavailable` (partial = item
available but requested variant/addon is not), `qty`, `rate_paise`,
`amount_paise`. Plus `availability` overall, `subtotal_paise`,
`delivery_paise`, `tax_paise`, `total_paise` (server price/GST truth via
the same quote path as ordering), `minimum_order_paise` /
`minimum_order_met`, and slot `status` `available | full | closed` when
a slot is asked about. Writes no order (the call itself is audit-logged).

### place_order (idempotent)

`{ pa_request_id (required), order_type: delivery|takeaway,
   customer: {name, phone}, address (delivery), items[],
   slot_id? | scheduled_for? (absent = ASAP), payment_method?, note? }`

Enters the **same order pipeline** as web: server price/GST quote,
delivery service-area pincode check (`OUTSIDE_SERVICE_AREA`), atomic
slot capacity reservation (`409 SLOT_FULL` / `SLOT_CLOSED`), then the
normal cashier accept → KOT → bill flow. Order row: `channel='pa'`,
audit `source=pa`, customer name/phone/address snapshotted per order.
Returns `app_order_id`, `order_number`, `status`, `status_text`,
`total_paise`, `scheduled_for`, `idempotent_replay`.
Duplicate `pa_request_id` returns the same order (`idempotent_replay:
true`); reusing it with a different payload → `409 IDEMPOTENCY_CONFLICT`.
Payment methods are collect-at-restaurant only (`cash_on_delivery`,
`upi_on_delivery`, `pay_at_counter`); PA never collects.

### order_status

`{ app_order_id }` or `{ pa_request_id }` → `status` (state machine
value) + `status_text` in plain words ("Your food is being prepared."),
items with selling rate/amount, `total_paise`, `payment_state`.
Orders not placed via PA (web/counter/WhatsApp) and other tenants'
orders read as `404 NOT_FOUND` — RLS role `pa` sees only
`channel='pa'` rows in its tenant+branch.

### cancel

Only when `capabilities.cancel` is declared **and** inside the cancel
window (`cancel_window_minutes`: ASAP = minutes since placed; scheduled
= minutes before slot start). Otherwise `403 PA_CANCEL_NOT_SUPPORTED` /
`409 PA_CANCEL_WINDOW_CLOSED`. Runs the same transition as customer
self-cancel (state machine, slot release, audit). Cancelling an
already-cancelled order is an idempotent replay.

## Rule 7 — cost data

PA responses are built field-by-field and **never** contain bought
price, margin, cost, supplier or customer history — absent from the
response schema, not nulled. RLS backs this: role `pa` has no
`item_cost` access (owner-only, unchanged) and no `customer` table
access at all (identity resolves via `app.pa_upsert_customer`, which
returns an id only).

## Enable / demo locally

Off (default) is what a fresh seed gives you. To demo ON:

```bash
PA_CONNECTOR_DEMO=1 npm run dev:core
# seeds demo tenant with modules.pa_connector.enabled=true,
# app_id=demo-dosa-house-pa, secret_env=PA_DEMO_SECRET.
# With ALLOW_DEV_AUTH=1 (dev:core sets it) and PA_DEMO_SECRET unset,
# the dev-only default secret applies. Set PA_DEMO_SECRET to override.
```

Or with a persistent seed: `npm run demo:seed -- --pa --force`, then
`PGLITE_DATA_DIR=<dir> npm run dev:core`.

Sign a request (Node):

```js
import { createHmac } from "node:crypto";
const body = JSON.stringify({
  app_id: "demo-dosa-house-pa", action: "check_availability",
  order_type: "delivery", address: { pincode: "524201" },
  items: [{ name: "Masala Dosa", qty: 2 }],
});
const ts = String(Math.floor(Date.now() / 1000));
const sig = createHmac("sha256", process.env.PA_DEMO_SECRET)
  .update(`${ts}.${body}`).digest("hex");
await fetch("http://localhost:8787/pa/inbound", {
  method: "POST",
  headers: { "content-type": "application/json",
             "x-pa-timestamp": ts, "x-pa-signature": `sha256=${sig}` },
  body,
});
```

Production enablement per tenant: set the secret in the server env
(`PA_<TENANT>_SECRET`), write owner config `pa_connector`
(app_id/secret_env/branch/service pincodes), add `"pa_connector"` to
plan addons if plan gating is in use, then flip
`modules.pa_connector.enabled` to `true`. No external signup is needed
for the connector itself; the PA side must be given the app_id + secret
through the secret store, never chat/repo.
