# Contracts — PlotFarms-Restaurent (Phase 0, contract pack v1)

Closes design §18.4 **B2** (contract pack for slice tools), the contract half of
**B4/B5**. Slice = design §18.11 ("one restaurant, web order → kitchen → bill").
Specs: `docs/money/money-gst-spec.md`, `docs/state-machines/state-machines.md`.

## Contents

| File | What |
|---|---|
| `schemas/*.schema.json` | JSON Schema draft 2020-12. `common`, `envelope`, `error`, `pagination`, `config`, plus `<tool>.request/response` for the 23 slice tools (51 schema files). |
| `types.d.ts` | TypeScript mirror of the schemas. Schema wins on disagreement. |
| `money.mjs` + `money.test.mjs` | Money/GST arithmetic + tests (worked examples E1–E9). |
| `state-machines.mjs` + `state-machine.test.mjs` | Order/payment/scheduled/reservation transition guards + tests. |
| `schema-validate.mjs` | Minimal dependency-free validator for contract tests. **Not** the production validator (subset of JSON Schema; see its header for supported keywords/limits). |
| `contract.test.mjs` | Example payloads (valid + invalid) against every schema; staff-schema cost-field absence; config locked-default violations. |

Run all tests (Node 24, no npm dependencies):

```sh
node --test packages/contracts/*.test.mjs   # from repo root; root npm test includes these
cd packages/contracts && npm test           # same suite via workspace package.json
```

## Slice tools

| Tool | Auth | Notes |
|---|---|---|
| `redeem_activation_code` | **Pre-auth** (only one) | Tenant from code record server-side; whitelist bundle only (no GSTIN/printer/staff/cost); rate-limited, audit-logged, never callable by agents. |
| `get_tenant_config` | Staff/demo session | Role-filtered operational config. Staff schema contains **no `owner_view` and no GSTIN field at all**. `config_version` check for refresh without new code. |
| `get_tenant_config_owner` | **Owner only** | Owner config split into its own tool/schema: branch GSTINs + discount policy. Staff token → `FORBIDDEN_SCOPE`. |
| `menu_browse` | **Guest allowed** | Selling prices only. OTP is required to *order*, not to browse. |
| `cart_quote` | Guest/customer/cashier | Server price truth; quote valid 10 min; discount only from owner/manager session. |
| `order_place` | Customer OTP / staff on behalf | Re-prices server-side; `PRICE_CHANGED` on stale quote; atomic slot capacity; price-at-booking honoured. |
| `order_accept` | Owner/manager/cashier | State-idempotent; scheduled accepted at booking; invoice issued at acceptance (GST on). |
| `order_status` | Own/assigned/role view | `view: full | chef | delivery` — chef price-free **and payment-free** (no `payment_state`), delivery address+phone+collect+state only (no customer name), by schema. |
| `get_available_slots` | Guest/customer/staff/demo | Defaults 30 min / advance 3 d / cut-off 60 min / capacity 20 orders / kitchen lead 30 min. Counts only. |
| `kot_list` | Owner/manager/cashier/chef | Design `kitchen_queue`. **Price-free by schema** — no `_paise` field exists. |
| `delivery_assigned_list` | Delivery (own) / owner/manager/cashier | Address + phone + collect amount + state only; **no customer name**, no line prices/cost/margin. `delivery_failed` included by default — access ends at delivered/returned/cancelled, not at a failed attempt. |
| `daily_sales` | **Owner only** | Cost/margin fields exist only here. A future manager/cashier sales variant must be a *separate* schema with those fields absent — never reuse this one for staff. |

| `order_queue` | Owner/manager/cashier | Counter worklist with selling totals; cost-free. Chef uses `kot_list`, delivery uses `delivery_assigned_list`. |
| `order_reject` | Owner/manager/cashier | Reason mandatory; prepaid auto-refund. |
| `order_cancel_request` | Customer in window / staff | After kitchen start parks as `pending_owner_approval` unless owner/confirmation token. |
| `order_kitchen_update` | Chef (own branch) / cashier/manager/owner | `preparing`/`ready` only; response price- and payment-free (chef-safe). |
| `order_assign_delivery` | Owner/manager/cashier | Manual assignment to same-tenant/branch delivery membership. |
| `order_delivery_update` | Assigned delivery / staff | `out_for_delivery`/`delivered`/`delivery_failed` (reason mandatory)/`returned`; response state+collect only, no customer name. |
| `payment_record` | Cashier/manager/owner / assigned delivery | Cash/UPI collection only (partial allowed). Online payment is provider-callback only, never hand-recorded. |
| `menu_item_create` / `menu_item_update` | Owner/manager | Selling price only; **no bought-price field exists** in either schema. Sensitive: confirmation token for agent-initiated calls. |
| `menu_item_availability_set` | Owner/manager/cashier/chef | Sold-out toggle; response price-free (chef-safe). |
| `create_staff_invite` | Owner (manager: non-manager roles) | Single-use invite bound to role+branch+phone; `invite_role` can never be `owner`; plaintext code returned once (`code_once`), stored as HMAC+prefix. |

Naming note: `kot_list` = design §11 `kitchen_queue`, `daily_sales` = design
`report_sales` (owner variant). All other design §11 tools are Phase 2+ and get
schemas when their phase starts; they must follow the rules below.

## Common rules (binding on every tool, present and future)

1. **Envelope**: `{ok:true, request_id, data}` or
   `{ok:false, request_id, error:{code, message, retryable, details}}`.
2. **Tenancy from token, never client.** Client-supplied `tenant_id`/`branch_id`
   is only *checked*; mismatch = `TENANT_MISMATCH`. Sole exception:
   `redeem_activation_code` (tenant from code record). `NOT_FOUND` must not leak
   existence across tenants/roles.
3. **Money/time**: integer paise (`*_paise`), GST rates in basis points
   (`gst_rate_bp`, 500 = 5%), timestamps UTC ISO-8601, business date =
   tenant-local. See money spec.
4. **Sensitive data absent from schema, not nulled**: any payload reachable by
   cashier/chef/delivery/customer has bought price/margin/supplier rate and
   other customers' data *absent from its schema* (`additionalProperties:false`
   everywhere). KOT payloads contain no money fields at all.
5. **Pagination**: cursor + limit (default 20, max 100); cursors are opaque.
6. **State writes** reject illegal jumps with `STATE_CONFLICT` +
   `details.current_state`; repeating a completed transition returns current
   state (state-idempotent). See state-machines doc.

## Idempotency (locked: retention ≥ 90 days + in-flight lock)

- Every **write** tool requires `idempotency_key` (client UUID, or the
  deterministic key named for the tool, e.g. `accept:{order_id}`).
  Missing key on a write = `VALIDATION_ERROR`.
- Server stores `(tenant_id, tool, idempotency_key) → request_hash + result`
  for **at least 90 days** (covers offline devices returning late and the
  scheduled advance window; design §11.1's 7-day default is superseded).
- Same key + same payload → stored result, no second effect.
- Same key + different payload → `IDEMPOTENCY_CONFLICT` (not retryable;
  client must use a new key).
- **In-flight lock**: while the first request with a key is still executing,
  a duplicate gets `IDEMPOTENCY_IN_PROGRESS` with `retryable:true` (retry
  with the *same* key after a short backoff) — never a second execution.
  Implementation: insert lock row first (unique constraint), execute, then
  store result on the row; a crashed execution leaves a lock that expires
  after a short TTL (default 2 min) so the retry can proceed safely.
- Keys are scoped per tenant+tool; the same UUID under another tenant/tool is
  a different key. Payment callbacks use the provider event id as the key.

## Confirmation-token flow (sensitive actions; design §10A guardrail 2, B2)

Sensitive writes — price/menu change, refund, purchase-order send, role/module/
config change, cancel after kitchen start, marketing send, anonymisation,
export — must not execute on an agent's say-so. Flow:

1. **Propose**: caller (agent/app) sends the intended write with
   `confirmation: "propose"` (or the tool's propose variant). Server validates
   scope + payload, computes before/after, and returns
   `{confirmation_token, summary, expires_at}` **without executing**.
2. **Human confirms** in UI/chat seeing the exact before/after summary.
3. **Execute**: caller repeats the identical write with
   `confirmation_token`. Server verifies the token is bound to
   **actor + tool + payload hash**, unexpired (**5 min**), and unused
   (single-use; consumed atomically with the write), then executes.
4. Errors: missing token where required → `CONFIRMATION_REQUIRED`;
   expired → `CONFIRMATION_EXPIRED` (re-propose); payload/actor/tool mismatch
   or reused token → `CONFIRMATION_MISMATCH`. All audit-logged with proposer,
   confirmer, summary and result.
5. A confirmation token never widens scope: if the actor lacks the scope, the
   propose step already fails with `FORBIDDEN_SCOPE`.

In the slice, `order_place` carries an optional `confirmation_token` (used when
an agent places on a customer's behalf after read-back confirmation); the
remaining sensitive tools arrive in later phases and must implement this flow.

## Versioning

- **Contract pack version** is `v1` (in every schema `$id`:
  `https://plotfarms.com/contracts/v1/...`). Additive changes (new optional
  field, new enum value in a *response*, new tool) stay in v1. Breaking
  changes (removed/renamed field, new required request field, narrowed enum,
  changed meaning) bump to `v2` with both versions served during migration.
- Clients must ignore unknown response fields; servers reject unknown request
  fields (`additionalProperties:false`) so typos fail loudly.
- **Config** carries `schema_version: 1` (shape) and a server-side
  `config_version` integer that increments on every config change (freshness).
  Activated apps refresh by `config_version` without a new activation code.
- Enum additions are breaking for strict clients that switch exhaustively;
  treat new order/payment states as a minor-version event and announce them.

## Error codes

`details` is a **closed, typed field set** (`error.schema.json`,
`additionalProperties:false`) — never free-form, so an error payload cannot
echo bought price/margin or another customer's data:
`STATE_CONFLICT` → `{current_state}`; `SLOT_FULL` → `{nearest_slots:[{slot_id,start_at}]}`;
`PRICE_CHANGED` → `{fresh_quote:{quote_id,grand_total_paise,quote_expires_at}}`
(selling-price summary only; client re-quotes for full lines);
`MIN_ORDER_NOT_MET` → `{minimum_order_paise, merchandise_total_paise}`;
`OUTSIDE_DELIVERY_AREA` → `{radius_km}`; validation → `{field}` (safe field
name only); rate limiting → `{retry_after_seconds}`. Adding a details field
is a contract change requiring the same Rule-7 review as a response field.

| Code | Retryable | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | no | Malformed/invalid input (incl. missing idempotency key, missing reason). |
| `UNAUTHENTICATED` | no | No/expired session; OTP login needed. |
| `OTP_REQUIRED` / `OTP_INVALID` | no | Order placement needs OTP-verified phone / wrong OTP. |
| `FORBIDDEN_SCOPE` | no | Role/scope may not do this (incl. staff asking for cost, cashier discount). |
| `TENANT_MISMATCH` | no | Client tenant/branch ≠ token tenant/branch. |
| `MODULE_DISABLED` | no | Plug-and-play module off or not in plan. |
| `NOT_FOUND` | no | Not found *or* not visible to caller (no existence leak). |
| `STATE_CONFLICT` | no | Illegal state transition; `details.current_state` given. |
| `OUT_OF_STOCK` | no | Item/variant unavailable at placement. |
| `SESSION_CLOSED` | no | Menu session not open for these items/slot. |
| `OUTSIDE_DELIVERY_AREA` | no | Address beyond branch radius/bands. |
| `MIN_ORDER_NOT_MET` | no | Post-discount merchandise below minimum. |
| `SLOT_FULL` | no | Slot at capacity (race loser); nearest slots in details. |
| `SLOT_CLOSED` | no | Slot past cut-off / blackout / beyond advance window. |
| `PRICE_CHANGED` | no | Quote expired or prices moved since quote; fresh quote in details. Never silently re-price a placed order. |
| `DISCOUNT_EXCEEDS_SUBTOTAL` / `DISCOUNT_CAP_EXCEEDED` | no | Discount guards (money spec §5). |
| `REFUND_EXCEEDS_PAID` / `REFUND_EXCEEDS_LINE` | no | Refund guards (money spec §7). |
| `PAYMENT_FAILED` | yes* | Provider declined/failed; *retry with a new attempt key. |
| `PRINTER_UNAVAILABLE` | yes | KOT/bill queued; order still proceeds. |
| `UPSTREAM_UNAVAILABLE` | yes | Provider/channel down. |
| `RATE_LIMITED` | yes | Includes activation-code lockout backoff. |
| `ACTIVATION_CODE_INVALID/EXPIRED/USED/REVOKED` | no | Code lifecycle errors; no tenant data leaked. |
| `DEVICE_REVOKED` | no | Device credential revoked; app must lock + wipe tenant cache. |
| `SUBSCRIPTION_SUSPENDED` | no | Grace ended; banner/status only. |
| `IDEMPOTENCY_CONFLICT` | no | Same key, different payload. |
| `IDEMPOTENCY_IN_PROGRESS` | yes | Same key currently executing; retry same key. |
| `CONFIRMATION_REQUIRED/EXPIRED/MISMATCH` | no | Confirmation-token flow errors (above). |
| `INTERNAL` | yes | Unexpected server error; safe to retry writes with same idempotency key. |

## Assumptions / open items

- Production JSON Schema validation must use a full validator (e.g. ajv in the
  backend stack decision); `schema-validate.mjs` is test-only.
- Cross-field config rules (GST on ⇒ branch GSTIN present; session end > start;
  delivery bands cover radius) are enforced server-side at save; JSON Schema
  alone cannot express them in this subset.
- `daily_sales` owner-only per Phase-0 task; design §11 also allows
  manager/cashier sales variants — those need separate cost-free schemas before
  use.
- Distance/geocoding provider (B7) undecided; schemas carry `distance_km`
  results, not provider specifics.
