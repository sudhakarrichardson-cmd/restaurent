# PlotFarms-Restaurent — Security / Auth / RLS ADR (Phase 0, Blocker B3)

| Item | Detail |
|---|---|
| Status | Phase 0 spike deliverable — for reviewer gate; no production data, no provider signup, no real secrets in this document or repo |
| Date | 28 December 2026 |
| Design refs | Design §4.5 (activation), §8.9 (Supabase), §13.4 (RLS matrix), §13.6 (customer/order data), §18.4 B3, §18.7 (Rule 7 sensitive-data readers) |
| Locked inputs | Hosted Supabase, region `ap-south-1` (Mumbai); staff/owner phone-OTP only; customer browse-as-guest + OTP to order; bought-price/margin/supplier-rate **owner-admin only** on every surface; chef price-free; delivery assigned-only (address + collect); activation defaults per §4.5 (owner code 7 days, staff invite 72 h, reservation 30 min / max 3, lockout 5 fails → 15 min doubling) |
| Companion files | `supabase/migrations/0001_phase0_core.sql`, `supabase/tests/rls_isolation_test.sql`, `supabase/tests/run_rls_tests.sh` |

**Layman summary.** There is one locked building (the database) with a separate locked drawer per restaurant. Only our own backend service ("Core") holds a key to the building, and even Core must state, for every single request, *which restaurant, which branch, which person, and which role* it is acting for — the database then refuses to show or change anything outside that statement. The phone app, the website, the AI agents, and a leaked public key hold **no** database key at all. The owner's bought prices live in a separate drawer that only the owner role can open, on every surface: database, API, screens, exports, alerts, agent answers, agent memory, and uploaded invoice photos.

---

## 1. Decision summary

| # | Decision | Rationale |
|---|---|---|
| D-SEC-1 | Core connects to Postgres as a **restricted role `restaurent_core`** (no `BYPASSRLS`, not table owner, no superuser). Every request runs in a transaction that sets claims with `SET LOCAL` (§2). RLS is **enabled and forced** on every tenant table, so policies bind Core itself. | Closes B3: if Core used Supabase `service_role`, RLS would be decorative and isolation would rest on hand-written predicates. With `restaurent_core` + forced RLS, a missing `WHERE tenant_id = …` in Core code returns zero rows instead of another restaurant's data. |
| D-SEC-2 | **No direct table grants to app roles in v1.** Supabase `anon` and `authenticated` roles get **no** grants on any table or view in this schema; `PUBLIC` grants are revoked. App/web/agent reach data only through Core/MCP tools (and Core reads the role views in §5). | Direct PostgREST reads would bypass MCP audit, module/plan gating, B1b recency/branch predicates, and confirmation gates (§18.7). Revisit only with a named use case + per-table review. |
| D-SEC-3 | Supabase `service_role` key is used **only by named background jobs** (§3), never in request handling, never in app/web/agent, never in chat/repo. | `service_role` bypasses RLS by design; its blast radius must be a short, audited job list. |
| D-SEC-4 | Identity = phone OTP (§7). **Role/branch/admin-flag live only in Core membership tables**, resolved server-side per request (§6). JWT claims are never trusted for tenant, role, or bought-price scope. | §8.9 rule; a forged/stale claim must not mint owner or margin access. |
| D-SEC-5 | Config is split into **public / staff / owner views** (§5); the raw config row is owner-readable only. No JSON blob is ever returned whole to a lower audience. | B3: a `tenant_config` JSON grant to cashier cannot column-hide GSTIN/printer-host/plan fields. |
| D-SEC-6 | Activation/invite codes use a **non-secret lookup prefix + HMAC-with-pepper** storage (§9). Plaintext shown once, never stored, never logged, never accepted by the agent in chat. | B3: a per-code salt alone makes redemption lookup impossible; prefix + pepper fixes lookup without storing the secret. |
| D-SEC-7 | Sensitive agent actions use **propose → confirmation token → execute** (§10): token bound to actor + tool + payload hash + expiry, single-use. "Owner confirmed" is enforced server-side, not by prompt. | Closes the B2/B3 confirmation-replay gap. |
| D-SEC-8 | Bought-price/margin/supplier-rate controls are specified **per surface** (§11, Rule 7): DB, API/MCP, UI, export, alerts, agent, agent memory/embeddings, OCR/storage, offline cache, logs/errors, Realtime. | §13.4 five-layer rule + §18.7 mandatory controls. |
| D-SEC-9 | Support impersonation is **owner-approved, time-boxed, read-only by default, owner-visible, and never owner-role** (§12). No standing support access to tenant data. | H12 / §18.7 platform row. |

**Threat-model honesty.** RLS here protects against: Core bugs (missing predicates), compromised app/web/agent sessions, leaked anon/publishable keys, cross-tenant probing, and staff-role overreach. It does **not** protect against a fully compromised Core process or leaked `restaurent_core`/`service_role` credentials — whoever holds those can set arbitrary claims. Therefore those credentials live only in the backend secret store, are rotated on staff change/incident, and Core hosts are treated as the security perimeter (patching, no inbound DB port exposure beyond Supabase pooler, secret-leak scan in CI).

---

## 2. Restricted Core DB role + per-transaction claims

### 2.1 Roles

| DB role | Login? | Bypass RLS? | Grants | Used by |
|---|---|---|---|---|
| `restaurent_core` | Yes in deployed envs (password/secret from secret manager; migration creates it `NOLOGIN` and ops enables login — no credential in repo) | **No** | `SELECT/INSERT/UPDATE` on Phase-0 tables as listed in the migration; `SELECT` on role/config views; **no `DELETE` anywhere**, no DDL, no grant option | Core/MCP service request handling only |
| `anon`, `authenticated` (Supabase built-ins) | Supabase-managed | No | **None** on this schema (explicitly revoked) | Nothing in v1 (D-SEC-2). A leaked publishable/anon key yields permission-denied, tested in §13 |
| `service_role` (Supabase built-in) | Supabase-managed | **Yes (by design)** | Full | Named jobs only (§3) |
| Migration owner (`postgres` / Supabase admin) | Human/CI only, MFA | Yes | DDL | Migrations via CI/owner-approved run; never runtime |
| `PUBLIC` | — | — | Revoked on all tables/views/functions created here | — |

Rules: `restaurent_core` must never be made table owner (owners bypass RLS unless forced — we force anyway, defence in depth), never granted `BYPASSRLS`, and connection pooling must use **transaction pooling with claims reset per transaction** (Supabase pooler transaction mode + `SET LOCAL` only; session-level `SET` is forbidden in Core code and lint-checked — a leaked session claim across pooled requests would be a cross-tenant leak).

### 2.2 Claims (set by Core, per transaction)

Core verifies the caller's session first (§6), resolves membership, then opens **one transaction per tool call** and sets:

```sql
BEGIN;
SELECT set_config('app.tenant_id',  '<uuid>',  true);  -- true = SET LOCAL (txn-scoped)
SELECT set_config('app.branch_id',  '<uuid>',  true);  -- '' when owner-all-branches / tenant-level
SELECT set_config('app.actor_id',   '<uuid>',  true);  -- membership id (staff/owner) or customer id; '' for guest/preauth
SELECT set_config('app.actor_user_id','<uuid>',true);  -- Supabase Auth uid where applicable (membership resolution)
SELECT set_config('app.customer_id','<uuid>',  true);  -- customer sessions only
SELECT set_config('app.role',       'cashier', true);  -- owner|manager|cashier|chef|delivery|customer|guest|preauth|activation|auth_resolve
SELECT set_config('app.lookup_prefix','K7M4',  true);  -- preauth code redemption only, else ''
SELECT set_config('app.invite_role',  'cashier',true); -- activation only: role bound to redeemed code ('owner' only from owner_activation code)
-- ... tool SQL ...
COMMIT;  -- claims die with the transaction; pooler-safe
```

Claim rules:

1. **Fail closed.** Missing/empty tenant or role claim ⇒ policies match no rows (helpers return `NULL`, comparisons are false). There is no "no claim = see everything" path.
2. **Branch claim is mandatory for non-owner staff.** Policies use `app_branch_ok(branch_id)`: true only for `owner`, or when a non-empty branch claim equals the row branch. A manager/cashier/chef/delivery request that forgets the branch claim sees nothing, not all branches.
3. **Claims are Core-asserted, DB-enforced.** Core sets claims only from a verified session + membership row (§6); client-supplied tenant/branch/role fields in a tool payload are treated as *requests to validate against membership*, never copied into claims unchecked. Switching branch (multi-branch staff/owner) re-validates membership for that branch and starts a new transaction.
4. **One tenant per transaction.** Cross-tenant work (platform jobs) does not run as `restaurent_core`; it runs as a named `service_role` job (§3) or as separate per-tenant transactions.
5. **Pre-auth is a role, not an absence of role.** Code redemption runs as `role='preauth'` + `lookup_prefix` claim and can see exactly the one code row with that prefix (§9). Guest menu browse runs as `role='guest'` + tenant claim resolved from the public slug via a narrow `SECURITY DEFINER` resolver that returns only tenant id/slug/status (§5.3). OTP-to-order then upgrades the session to `role='customer'`.
6. **Audit actor comes from claims.** `audit_log` insert policy requires recorded `actor_id`/`actor_role` to match the claims exactly (branch must match the branch claim or be NULL; owner may audit any own-tenant branch), so Core cannot write an audit row impersonating another actor, role, or tenant.

### 2.3 RLS binding rules (from §13.4, applied in the migration)

- RLS **enabled + forced** on every table; exactly **one permissive policy per table per command** (permissive policies OR together — a generic member policy beside an owner policy would let staff in through the generic one). Role differences are expressed *inside* the single policy predicate.
- **Grants before policies:** `restaurent_core` gets only the commands each table needs; no `DELETE` grant exists, so hard deletion is impossible from Core even if a policy were wrong. Lifecycle is status/soft-delete columns; anonymisation/archive are named jobs (§3).
- **Column hiding is done by table/view separation, never by RLS** (row policies cannot hide a column): bought price lives only in `item_cost` (Class A); chef/delivery read price-free/assigned-only **views** and have no `SELECT` policy on base `orders`/`order_item`/`payment`.
- **Views carry explicit claim predicates.** Postgres views run with the view owner's rights and can bypass base-table RLS, so every role/config view repeats the tenant/branch/role/assigned predicate in its own `WHERE` clause and is created `WITH (security_barrier = true)`. The isolation tests query the views as each role to prove this.
- **No policy subqueries on `membership`** (recursion/perf trap, B3): policies read claims only. The one deliberate exception is `customer` visibility for manager/cashier, which checks `EXISTS` an order in the claim branch (§13.4 B1b predicate); `orders` policies never reference `customer`, so there is no cycle. Index `(tenant_id, branch_id, customer_id)` supports it.
- New tenant tables must be classified (§13.4 class) in the same migration that creates them; CI fails on an unclassified table (Phase 0 exit task: add the catalog check query to CI).
- **Chef/delivery writes are SECURITY DEFINER transition functions, not direct UPDATE.** Chef/delivery have no base-table `SELECT` on `orders`/`menu_item` (price-free), so a direct `UPDATE ... WHERE id=…` matches **0 rows** (Postgres needs SELECT visibility for the WHERE clause) — and RLS could not limit which columns change anyway. `app.chef_update_order_state`, `app.delivery_update_order_state`, and `app.chef_set_item_availability` are owned by the **NOLOGIN `restaurent_definer`** role (never granted to `restaurent_core` or any login role), check tenant/branch/assignment claims + allowed transitions + mandatory reasons inside, and touch only state/availability columns. Same pattern for activation: preauth has **no direct UPDATE policy** on `activation_code`; reserve/redeem go through `app.reserve_activation_code` / `app.redeem_activation_code` (prefix claim + HMAC + expiry/status/reservation checks, status columns only), so a prefix holder cannot rewrite `invite_role`, tenant, or expiry.
- **Membership creation is bound to the redeemed code.** `membership_insert` under `role='activation'` requires the new membership's role to equal the `app.invite_role` claim (set by Core from the code row after HMAC verification), staff branch to equal the branch claim, and owner membership only with `invite_role='owner'` + branch NULL — which the `activation_code` CHECK allows only on `owner_activation` codes. A staff invite can never mint an owner, even if Core code is buggy.
- **Composite FKs keep references tenant-scoped.** Branch/customer/menu-item/order/membership references are composite `(tenant_id, …)` foreign keys (order lines/payments also branch-scoped to their order), so even a claim-confused Core write cannot point a row at another tenant's branch, customer, item, or order. `ALTER DEFAULT PRIVILEGES` revokes `anon`/`authenticated`/`PUBLIC` on future tables/sequences/functions created by the migration role.
- **What RLS does NOT enforce — Core-enforced column/transition limits (explicit).** RLS is row-level. For roles with direct UPDATE policies (owner/manager/cashier on orders/menu/payment, customer on own early-state orders and own customer row, manager/cashier B1b customer update), *which columns* may change and *which state transitions* are legal are enforced by Core: tool input schemas (`additionalProperties:false`), the shared state-machine guard, column allow-lists in Core update builders, confirmation tokens for sensitive changes, and audit. A Core bug there is bounded by tenant/branch/role row scope but could still, e.g., let a cashier-path write touch `total_paise` — that is why Core write paths are code-review + contract-test gated. Chef/delivery/preauth column limits **are** DB-enforced via the definer functions above. Customer self-update column limits (e.g. phone change needs OTP re-verification) are Core-enforced. Delivery payment-row updates (collection recording) are row-scoped by assignment; amount/method column discipline is Core-enforced via `payment_record`.
- **Delivery access window:** assigned-only view includes `ready`, `out_for_delivery`, and `delivery_failed` (rider must retry or return the food); access ends at `delivered`/`returned`/`cancelled`. No customer name in delivery schemas/views — address + phone + collect + state only.

---

## 3. Service-role: named jobs only

`service_role` (RLS-bypassing) may be used **only** by these named jobs, each with its own deployment identity/secret scope where the platform allows, structured audit logging (job name, tenant scope, rows touched), and no interactive/human use:

| Job | Why it needs bypass | Guardrails |
|---|---|---|
| Tenant provisioning (wizard/manual onboarding) | Creates tenant + first owner membership + activation code before any membership exists | Idempotent on signup id; audit row; code plaintext returned once to the issuing flow only |
| Customer anonymisation execution (§13.6.8) | Scrubs across tables incl. audit payload redaction (sole append-only exception) | Owner-confirmed request only; totals/GST unchanged test; job itself audit-logged without personal data |
| Archive/partition rollover + summary reconciliation | Cross-period maintenance | No content changes to history rows; reconciliation report to owner-visible log |
| Owner data export generation | Bulk read for the authenticated owner | Owner-session-bound download, short expiry (§11); export job re-checks owner membership at generation *and* download |
| Demo tenant reset/seed | Recreates fictional tenant | Demo tenant id allow-list hard-coded in job config; refuses any other tenant |
| Backup/restore verification | PITR drill | Restore into isolated env; re-apply anonymisation before any live use (§13.6.7) |
| Notification outbox dispatch | Sends queued WhatsApp/Telegram/push | Reads only outbox rows; message content already role-filtered at enqueue time (§11 alerts) |

Explicitly **not** service-role: request handling, agent tools, webhooks (webhook receivers verify signature, then call Core which runs as `restaurent_core` with system-actor claims scoped to the resolved tenant), Supabase MCP (dev/admin only, §8.9), support browsing. Any new bypass use needs an ADR amendment + reviewer gate.

---

## 4. No direct app-role grants in v1 — consequences

- App/web/agent hold **no DB credential** and make **no PostgREST table calls**. All reads/writes go through Core/MCP tools, which enforce module/plan gating, B1b recency, rate limits, confirmation tokens, and audit — none of which direct reads would.
- **Realtime** (Phase 1+): channels are tenant/branch-scoped, payloads are minimal nudges (order id + state), never prices-for-chef, never cost, never bulk customer data; clients re-read truth via MCP. If Realtime authorisation would require granting `authenticated` table access, use Core-issued channel tokens / broadcast-from-Core instead — do not punch a grant hole for Realtime convenience. *(Verify mechanism at Phase 1 spike.)*
- **Storage**: private buckets + short-lived signed URLs issued by Core after role check (§11 OCR/export). Menu photos may be public-read; everything else private. No bucket policy may reference bought-price data to a staff role.
- The anon-key leak test (§13) is a merge gate: with only the publishable key, every table/view in this schema returns permission-denied.

---

## 5. Config views: public / staff / owner

Config is stored once (`tenant_config`: `public_config`, `staff_config`, `owner_config` JSONB sections, validated against the config JSON-Schema with audience tags per field — H1) and read through three views. Base-table `SELECT` policy is owner-only; lower audiences can only reach their view, and each view returns **only its section** (schema-absent fields, not nulled fields).

| View | Who (claim role) | Contains (examples) | Never contains |
|---|---|---|---|
| `config_public_view` | `guest`, `preauth` (post-code), customer, any member | Display name, logo, theme, branch id/name list, enabled modules, session names/timings, language, currency, GST on/off + display mode, public WhatsApp/Telegram links, printer/offline *mode*, plan tier name, subscription banner flag, `config_version` (§4.5.2 whitelist) | GSTIN, printer host/IP/device names, staff names/phones/roles, channel secrets/refs, cost/margin, any order/customer/stock data |
| `config_staff_view` | manager, cashier, chef, delivery (+ owner) | Public section + operational settings: acceptance time limit, delivery radius/charge/min-order, slot settings, alert routing (role-level, no personal numbers of others), printer device *selection* for their branch | GSTIN (unless bill-printing legally requires it on the bill artifact — then Core renders it into the bill, staff config still excludes it), plan/billing details, cost fields, other branches' staff data |
| `config_owner_view` | owner only | Everything incl. GSTIN, plan/billing, channel routing metadata (secret *references* only, never secret values), module/plan state | Secret values themselves (those live in the secret store; DB holds references only) |

Field-audience rule: every new config field must declare `public|staff|owner` in the schema; undeclared fields default to **owner** (fail closed). The pre-auth activation bundle is exactly `config_public_view` for the code's tenant — nothing more (§4.5.5 rule 1).

### 5.3 Slug / tenant resolution for guests
Customer web slug → tenant id uses `restaurent_app.resolve_tenant_slug(slug)` (`SECURITY DEFINER`, returns id/slug/status only, `search_path` pinned, execute granted to `restaurent_core` only). It cannot enumerate tenants (exact-slug match, rate-limited in Core) and returns nothing for suspended/unknown slugs beyond a generic not-found.

---

## 6. JWT + membership resolution

1. **Authenticate.** Supabase Auth phone OTP (§7) issues a JWT. Core verifies signature via JWKS, `iss`, `aud`, `exp` on every request. The JWT proves *a phone number controlled an OTP at login* (`sub` = Auth user id). It proves nothing about tenant or role.
2. **Resolve membership.** First transaction of a session (and on tenant/branch switch): `role='auth_resolve'`, `actor_user_id = JWT sub`; `membership` policy allows reading **own rows only** (`user_id = actor_user_id`). Core selects the active membership for the requested tenant/branch. No membership ⇒ no access (except guest browse / activation flow). Suspended membership / revoked device ⇒ denied + audit.
3. **Bind claims.** Subsequent tool transactions set claims from the membership row (§2.2). Tenant/branch ids in the request must match a membership; owner may select any branch of their tenant, staff only their assigned branch(es).
4. **Customer sessions** resolve `customer` by `(tenant_id, phone_e164)` partial-unique index after OTP; claims `role='customer'`, `customer_id` = that row. A phone that is staff in one tenant and customer in another gets separate memberships/records — no cross-tenant identity merge. Telegram identity is **not** a phone: link only via OTP or verified contact-share, stored as a channel binding; username alone never authenticates (§13.6.2 assumption, B3).
5. **Device credential** (staff/owner app, §4.5.4): long random token, HMAC-hashed server-side, keystore-stored, checked alongside the session; revocation kills the device at next online request (`DEVICE_REVOKED`). Activation codes are never reused as credentials.
6. **Revocation & caching.** Membership/role changes and device revocation take effect on next request; any membership cache TTL ≤ 60 s and must be invalidated on role/device change. JWT expiry short (Supabase default session handling — *verify settings at spike*); refresh-token reuse detection on.
7. **Agent sessions** inherit exactly the human session's membership claims — the agent runtime holds no DB credential and no service key; it calls MCP tools with the session context, and MCP re-derives claims as above. There is no "agent role" with wider access.

---

## 7. OTP: provider options + India DLT (no signup in Phase 0)

> All provider facts below are **from knowledge, marked verify-at-spike**: pricing, India delivery rates, template rules, and Supabase Auth provider support change; the Phase 0 provider spike (B7) must confirm each cell with sandbox sends to real Indian numbers before commitment. **No account creation or spending is authorised by this ADR.**

### 7.1 Options comparison

| Option | How it fits | Strengths | Risks / verify-at-spike |
|---|---|---|---|
| **A. Supabase Auth phone OTP + custom Send-SMS hook → MSG91** *(recommended to spike first)* | Supabase Auth owns OTP generation/session/JWT; hook calls MSG91 to deliver in India | Keeps one identity system (§6); MSG91 is India-focused (DLT tooling, INR pricing, local support) | Verify: hook availability/limits on hosted plan, MSG91 OTP API + DLT template flow, per-SMS cost, delivery latency to Jio/Airtel/Vi/BSNL, fallback route |
| **B. Supabase Auth phone OTP with built-in provider (Twilio / MessageBird / Vonage)** | Zero custom code | Fastest spike; global coverage for later US launch | Verify: India DLT compliance path (sender ID/header, template registration through provider), per-SMS cost in India (often higher), OTP message wording control |
| **C. Twilio Verify (Core-managed OTP, custom session/JWT)** | Core generates/verifies via Verify API, issues own session | Mature fraud/rate-limit tooling, channel fallback (voice/WhatsApp OTP) | We own session/JWT security; Verify India pricing + DLT handling verify; more code = more audit surface |
| **D. MSG91 / 2Factor / Gupshup / Kaleyra OTP APIs directly (Core-managed)** | Core OTP + own session | India pricing/DLT familiarity | Same own-session burden as C; provider quality varies — sandbox delivery test mandatory |
| **E. WhatsApp OTP** (via BSP/Meta template) | OTP over WhatsApp instead of SMS | High open rates in India; avoids some SMS/DLT friction | Requires WhatsApp business setup + template approval (B7 lead time); not every staff phone is on WhatsApp; keep SMS fallback. Later option, not v1 sole channel |

**Recommendation:** spike **A** first (Supabase Auth + MSG91 hook), **B/Twilio** as fallback comparator; decide on measured delivery rate/latency/cost per successful OTP, DLT effort, and template-approval time. OTP policy regardless of provider: 6-digit code, 5-minute expiry, max 5 verify attempts, resend cooldown + per-phone/per-IP/per-device rate limits (OTP-bombing defence, M8), generic error messages (no account-existence oracle), OTP never logged, never accepted by the agent in chat/voice.

### 7.2 India DLT registration — steps & lead time (start early; B7 calendar risk)

Transactional/OTP SMS to Indian numbers requires DLT (Distributed Ledger Technology) registration under TRAI rules. Exact portal names/fees **verify-at-spike**; the shape is:

1. **Entity registration** on an operator DLT portal (e.g. Jio / Airtel / Vi / BSNL DLT platforms): business PAN, GSTIN (if any), authorised signatory, entity type. Obtain **Principal Entity (PE) ID**.
2. **Header (sender ID) registration**: 6-character alphabetic header for transactional/OTP traffic (e.g. a PlotFarms/product header — final name D1 affects this; choose a header that survives renaming or budget re-registration).
3. **Template registration**: OTP template text with variable placeholders (code, validity, brand), category per current TRAI/operator rules; obtain **Template ID**. Template wording changes = new registration — freeze OTP wording early, keep brand placeholder strategy in mind.
4. **PE–TM binding / consent**: bind entity to the telemarketer/aggregator (the OTP provider, e.g. MSG91/Twilio's India entity) on the DLT portal so they may send on our header/template.
5. **Provider configuration**: give provider PE ID, header, template ID; send test OTPs across operators; confirm delivery + correct header display; set up delivery-report webhooks and failure alerting.
6. **Ongoing**: template/header changes, entity detail updates, and provider switches each re-enter this pipeline — calendar time, not code time.

**Lead time planning figure:** budget **2 weeks** end-to-end for entity + header + template + binding + provider testing (typical first production SMS ~day 7–8), with a **2–4 week worst case** if document queries/rejection rounds occur *(estimate — verify-at-spike; operator queues vary and document mismatches restart clocks)*. This is the same figure as the provider spikes plan and WBS: 2-week budget, 2–4 week worst case. This is on the Phase 1 critical path for staff login, so DLT document collection starts in Phase 0 even though signup/spending needs owner approval. WhatsApp template approval (B7) is a parallel, separate lead time.

---

## 8. Phone normalisation (E.164)

One normaliser in Core, used at **every** entry point (OTP request, staff invite, customer identity, WhatsApp/Telegram linking, support lookup). Stored form is always E.164; display may mask/group but storage/comparison never uses display form.

Rules:
1. Strip spaces, hyphens, parentheses, dots. Reject empty, alphabetic (except leading `+`), or extension-bearing input.
2. `00` international prefix → `+`. Leading `+` ⇒ already international; validate country code + national length.
3. No `+`: apply tenant/platform default country (**IN** for v1). India: drop a single leading trunk `0`; a 10-digit mobile starting 6–9 ⇒ `+91` + digits. `91` + 10 digits (12 total, no plus) ⇒ `+91…`.
4. Validate final form against E.164 (`^\+[1-9]\d{7,14}$`) plus country-specific mobile rules where known (IN: `^\+91[6-9]\d{9}$`). Landlines rejected for OTP identity (staff/customer login), allowed only as a restaurant contact field, never as identity.
5. Uniqueness/comparison only on normalised form: `customer` partial-unique `(tenant_id, phone_e164)`, membership invite binding, OTP rate-limit keys. The same human typed five ways is one identity.
6. US later (L6): default-country becomes tenant config; `+1` numbers validated as NANP; no code fork — country rules are data/config in the normaliser.

| Input | Stored | Note |
|---|---|---|
| `98765 43210` | `+919876543210` | default IN |
| `09876543210` | `+919876543210` | trunk 0 dropped |
| `+91-98765-43210` | `+919876543210` | punctuation stripped |
| `919876543210` | `+919876543210` | country code without plus |
| `0091 9876543210` | `+919876543210` | `00` → `+` |
| `+1 (469) 555-0100` | `+14695550100` | explicit international (fictional example) |
| `040-23456789` | *rejected for OTP* | landline, not a mobile identity |
| `12345` | *rejected* | too short |

*(All numbers above are fictional examples.)*

---

## 9. Activation / invite codes: lookup prefix + HMAC pepper

Implements §4.5 (types, defaults, phone-binding, demo isolation unchanged) with the B3 lookup fix.

**Format (proposed change from §4.5.4 — owner/reviewer to confirm):** 16 characters in four groups of four, e.g. `K7M4-9QX2-P3RD-T8WN` *(fictional)*, 30-symbol no-lookalike alphabet **`23456789ABCDEFGHJKMNPQRSTVWXYZ`** (excludes `0/O`, `1/I/L`, `U`; the `lookup_prefix` CHECK and the `redeem_activation_code` request pattern enforce exactly this alphabet — an earlier `[A-Z2-9]` regex wrongly admitted lookalikes), last char = checksum over the rest (typos caught in-app, no server call). **Checksum:** `alphabet[Σ (index(char_i) × (i+1)) mod 30]` over the first 15 characters; it is typo detection only, not a security control — the server verifies format+checksum before lookup, then HMAC over the normalised full code (checksum included). Layout:

- **Lookup prefix** = first 4 chars (`K7M4`): non-secret, stored plaintext, unique-indexed. Redemption looks up the row by prefix — no table scan, no per-code-salt problem.
- **Secret part** = remaining 11 chars + checksum: ~54 bits from a CSPRNG (11 × log₂30), not sequential, not derived from tenant/name/phone.
- Why longer than §4.5's 12: with a 4-char public prefix, a 12-char code would leave only ~34 secret bits. 16 chars keeps the §4.5 entropy *after* exposing the prefix, at the cost of 4 more typed chars (QR path unaffected). If the owner prefers 12, compensate with stricter lockout and accept the lower margin — recorded as an open item (§14).

**Prefix collisions:** `lookup_prefix` is globally unique across all code rows (including expired/redeemed rows while retained, so an old code can never be confused with a new one). Issuance generates the full code from a CSPRNG and inserts; on unique-violation it **regenerates the whole code and retries** (bounded, e.g. 5 attempts, then alert) — never reuses or edits a prefix to force a fit. With 30⁴ ≈ 810k prefixes, collisions become likely only at large live-code counts; the retry loop, not prefix reuse, is the answer, and prefix length is revisited before live codes approach that scale.

**Storage:** row stores `lookup_prefix`, `code_hmac = HMAC-SHA256(pepper, normalised_full_code)`, `pepper_version`, type, tenant, role/branch/invited-phone binding, issuer, expiry, status, attempt/reservation counters. **Pepper** is a server-side secret in the secret manager/KMS (never in DB, repo, app, or chat); DB leak alone therefore does not enable offline code guessing. Verification: fetch by prefix → constant-time HMAC compare → expiry/status/rate-limit checks. **Pepper rotation:** new codes use new version; old codes verify against their recorded version until expiry (max 7 days, so rotation completes quickly); dual-verify window documented in runbook.

**Redemption hardening (§4.5.5):** rate-limit per device/IP/prefix with escalating lockout (5 fails → 15 min, doubling); unknown/expired/used/revoked messages helpful but reveal no tenant data beyond the public bundle a valid code returns; reservation bound to device installation (30 min, max 3 reservations); code consumed only on successful OTP binding; staff invite OTP must match invited phone (default) or membership held pending owner approval (no-phone fallback); owner code OTP must match registered owner phone; every issue/reserve/redeem/fail/revoke/regenerate audit-logged by code id/type, never value. Demo code: reusable, read-only `demo:read` session, demo tenant only, named read-tool allow-list (§4.5.3). Restaurant code: reusable identifier, still requires owner OTP every new device, settings show metadata + Regenerate only.

---

## 10. Agent confirmation tokens (propose → confirm → execute)

Sensitive actions (price change, item add/delete, refund, PO send, salary, module/plan change, bulk message, export, anonymisation execution — §2.2.13 FR-AGT-13b) require a server-enforced confirmation, for agent **and** UI-initiated flows alike (one mechanism, no agent-only back door):

1. **Propose.** Actor (via agent or UI) calls the tool in `propose` mode with the exact payload. Core validates role/scope, computes before → after diff, stores a confirmation record: `token_id`, `actor_membership_id`, `tenant/branch`, `tool`, `payload_hash = SHA-256(canonical_json(payload))`, diff summary, `expires_at` (default 5 minutes), `status=pending`, idempotency key. Returns an opaque single-use token + human-readable diff for display/read-back in the actor's language.
2. **Confirm.** The human explicitly confirms in UI/chat. The agent may *present* the diff; it cannot confirm on the human's behalf — confirmation must arrive as a distinct user action bound to the authenticated session.
3. **Execute.** Client presents token + payload. Core re-checks, in one transaction: token exists, `status=pending`, not expired, actor == token actor, tool matches, `payload_hash` matches the presented payload (any edit ⇒ new proposal), role still authorised, and current state still matches the diff's "before" (optimistic check; stale ⇒ refuse + re-propose). Then executes the write, marks token `consumed`, writes audit linking proposal → confirmation → execution.
4. **Single-use & replay-proof.** Consumed/expired/revoked tokens can never execute again; token values are random, HMAC-hashed at rest (Class C table, no app-role access), never logged. Confirmation for one tool/payload/actor authorises nothing else.
5. **No confirmation, no write.** MCP write tools for sensitive actions reject calls without a valid token — prompt instructions are not the control; the tool is.

Phase 0 deliverable is this design; the `agent_confirmation_token` table lands with the contract pack (B2) in Phase 1 migration, Class C, same claim/RLS pattern.

---

## 11. Bought-price / margin / supplier-rate controls at every surface (Rule 7)

Invariant: **owner-admin only** (admin flag = owner role only, A3/D-A). Manager-with-admin is not designed. Every surface below is a named test case (§6.3/§18.7); UI hiding is always the last layer, never the only one.

| Surface | Control |
|---|---|
| **DB / RLS** | Cost only in Class A tables (`item_cost` now; `supplier_rate`, purchase bought-price columns, recipe/food-cost later). **No cost column exists** on `menu_item`, `stock_item`, `order_item`, `orders`, `customer`. Single owner-only policy on `item_cost`; staff claims match zero rows for read *and* write (tested). No direct app grants (§4) so there is no PostgREST path around it. |
| **API / MCP** | Cost tools (`item_cost_*`, `report_cost_margin`, purchase-confirm with rates) require owner scope; staff tool **output schemas have no cost fields at all** (schema-absent, not null) — including the slice write tools (`order_reject`, `order_cancel_request`, `order_kitchen_update`, `order_assign_delivery`, `order_delivery_update`, `payment_record`, `menu_item_create/update`, `menu_item_availability_set`, `create_staff_invite`, `order_queue`). Error `details` is a **closed typed field set** (`additionalProperties:false`, named fields only), so errors cannot echo cost/margin. Owner config is a separate owner-only tool (`get_tenant_config_owner`); the staff `get_tenant_config` schema contains no `owner_view`/GSTIN. Chef `order_status` is price- **and payment-free**; delivery schemas carry address+phone+collect+state, no customer name. `export_data`/`customer_lookup` per-role field schemas + rate limits + per-lookup audit (§18.7) are **designed, not built** — explicit slice/Phase-4 task, not Phase 0 evidence. |
| **App / web UI** | No cost screen/field/component rendered for non-owner (privacy-by-component, §19); chef components have no price props; delivery components receive address + collect only. Owner daily-summary print is a distinct server-rendered variant — staff prints cannot include cost sections. |
| **Exports** | Field-level export schemas per role: cost columns only in owner export; manager/cashier exports exclude cost **and** bulk personal data. Delivery via owner-session-bound download, short-lived link (minutes), export audited (who/when/what); forwarded links die with expiry/session. Accounting export cost columns owner-only (§12.8). |
| **Alerts / summaries** | Role-variant content generated server-side: staff/manager alerts carry quantities/sales only. **No cost/margin figures in chat alerts by default** — owner alert links into the authenticated app instead (chat history/provider logs persist). Owner alerts only to verified individual endpoints, never group chats/shared numbers. |
| **Agent answers** | Margin questions answered only in an owner-admin session; otherwise polite refusal without confirming/denying values. Tool scope-denial is the real defence (prompt-injection via feedback/menu text cannot widen tool scope). Chef/delivery agent output inherits price-free/assigned-only schemas. |
| **Agent memory / embeddings** | Memory partitioned by role class; owner-session memory never surfaces in staff sessions. **Cost data excluded from memory writes by construction**: MCP tool results are tagged (`contains_cost`), and the memory writer refuses tagged content — not left to an LLM summariser's discretion. Embeddings built only from menu/FAQ/policy text, tenant-filtered, never cost, scrubbed on anonymisation (§8.9/§13.6.8). |
| **OCR / storage buckets** | Supplier-invoice images contain bought prices ⇒ **owner-only private bucket**; staff who upload a photo see only a quantity-only draft (rates redacted/absent in their schema), owner confirms rates. Signed URLs short-lived + role-checked at issue; no public bucket for invoices/exports/bills with cost. |
| **Offline cache** | Cost never cached for staff; owner cost views online-only; customer cache minimised (branch orders, not full customer DB); encrypted cache + session expiry (§15.2/15.5). Lost offline device cannot be wiped — accepted residual, stated in pilot onboarding. |
| **Logs / errors / Realtime** | Structured logs redact cost/personal fields by allow-list; error responses schema-filtered per role; Realtime payloads are id+state nudges only (§4). Conversation logs to LLM provider under DPA/retention terms (B7/H10), minimised, never containing cost tool results for staff sessions. |
| **Pre-auth / demo** | Public config whitelist excludes cost/GSTIN/secrets (§5); demo tenant fictional data, read-only allow-list, no path to real tenant (§4.5.3). |

Inference residual (accepted, audited): a manager who edits selling prices and drafts purchase quantities may *infer* margins over time. The system does not confirm inferences; purchase-confirm with rates stays owner-only, and price/PO actions are audit-visible to the owner.

---

## 12. Impersonation / platform support controls

- **No standing access.** Support staff have no routine read access to tenant customer/order/cost data; Supabase dashboard/DB access is named individuals + MFA, least-privilege, reviewed quarterly.
- **Owner-approved:** impersonation/support session requires explicit owner approval in-app (or, if owner locked out, the §4.5 support re-issue procedure: OTP to registered owner phone + recorded reason). Approval screen states who, why, scope, duration.
- **Time-boxed:** default 30 minutes, hard expiry, owner can revoke instantly; session banner visible in owner audit/activity.
- **Read-only by default; never owner role.** Support session claims carry `role` = the *minimum* needed (never `owner`), so `item_cost`/margin/export/anonymisation remain unreachable even during support. Writes need separate owner confirmation per action (§10 mechanism).
- **Owner-visible audit:** every impersonation start/end/action writes `audit_log` rows the owner can review; support cannot delete or alter audit (no `DELETE`/`UPDATE` grant exists).
- **Break-glass:** platform emergency (data corruption, security incident) requires two-person authorisation, reason recorded before access where feasible, owner notified after, post-incident review. Break-glass still does not grant margin access unless the incident itself is about cost data and the owner is notified.
- Supabase MCP / AI assistant: development crew only, read-only where possible, destructive SQL human-approved, never runtime agents, never live customer-data browsing (§8.9). Credential separation enforced + secret-leak scan in CI.

---

## 13. Verification (spike tests)

`supabase/tests/rls_isolation_test.sql` seeds two tenants and asserts, as `restaurent_core` with per-role claims (owner/manager/cashier/chef/delivery/customer/guest/preauth/activation) and as `anon` (82 `assert_eq` checks + 33 PASS/FAIL exception/row-count blocks at last edit; **still unrun** — no Postgres on the build VM, first run is CI's `postgres:16` service container after push):

- catalog: RLS enabled+forced everywhere; no `anon`/`authenticated`/`PUBLIC` table grants; chef/delivery views carry no price/cost/total columns; definer functions owned by NOLOGIN `restaurent_definer`, `restaurent_core` not a member;
- composite FKs reject cross-tenant branch/order references even bypassing RLS; `staff_invite` cannot carry `invite_role='owner'`; lookalike-alphabet prefixes rejected; full order/payment enum vocabulary accepted, old payment vocabulary rejected;
- cross-tenant denial per role (orders, menu, customers, config views, chef/delivery views);
- chef sees KOT view rows with **no price columns** and zero base-order rows; direct chef/delivery `UPDATE` on orders/menu matches **0 rows**; chef KOT transition (accepted→preparing→ready, idempotent repeat) and sold-out toggle succeed via definer functions; illegal/other-branch/cross-tenant attempts denied;
- delivery sees only own assigned orders in `ready`/`out_for_delivery`/`delivery_failed`; assigned transition flow ready→out→failed (reason mandatory, access kept)→retry→delivered (access ends) succeeds via definer function; unassigned function call denied;
- staff (manager/cashier/chef/delivery/customer/guest) read **zero** `item_cost` rows and cannot insert cost; owner reads/writes own-tenant cost only;
- customer sees own orders only; guest browses menu/public config but no orders/cost/staff-or-owner config;
- `anon` gets permission-denied on tables/views **and** definer functions; audit insert requires actor/role matching claims, audit read owner-only, audit update denied;
- preauth code lookup sees exactly the prefix-matched row, wrong prefix sees nothing, direct preauth UPDATE matches 0 rows (cannot rewrite status/`invite_role`); reserve/redeem via definer functions: wrong HMAC denied, device-bound, second redeem denied;
- activation membership binding: staff invite creates matching staff membership, cannot mint owner or insert into another branch; owner code creates owner membership;
- manager/cashier customer visibility **and update** follow the B1b branch-order predicate; customer insert requires a branch claim for manager/cashier.

Run instructions and current run status are in the test script header and the Phase 0 report. **These tests must run green in CI against a disposable Postgres/Supabase local stack before Phase 1 feature code** (§18.9 step 2/8) — an unrun RLS test is not evidence.

---

## 14. Open items / verify-at-spike

1. OTP provider choice (A vs B, §7.1) + DLT entity/header/template start — needs owner approval for signup/spend; documents can be collected now.
2. Activation code length 16 vs 12 chars (§9) — owner/reviewer decision; QR unaffected.
3. Supabase hosted specifics on `ap-south-1`: pooler transaction mode + `SET LOCAL` behaviour, Auth session/JWT settings, Send-SMS hook limits, Realtime authorisation without table grants, PITR tier/cost vs subscription economics (D16 economics check).
4. Confirmation-token table + tool wiring with contract pack B2 (Phase 1).
5. Cashier history recency window (suggested 90 days) enforced in MCP, not RLS — contract-pack decision; `customer_lookup` rate limit/audit values.
6. Device-credential + session lifetimes, membership cache invalidation mechanics in chosen stack (B1 ADR).
7. Legal/DPDP wording, retention, provider DPAs (D11/H10) — counsel before pilot; mechanisms here are designed to support it.
8. CI catalog check: fail build on unclassified tenant table / missing forced RLS / stray `anon`/`authenticated`/`PUBLIC` grant.
9. Hosted-Supabase verification of migration mechanics: role creation (`restaurent_core`, `restaurent_definer`), `ALTER FUNCTION … OWNER TO restaurent_definer`, default-privileges role, and role-view ownership (views run with owner rights + claim predicates; confirm the migration owner cannot leak rows if it lacks BYPASSRLS — if it can be neither, transfer views to `restaurent_definer` with matching select policies).
10. System-actor claims for timers/provider callbacks (auto-accept, slot release, payment callback): no `system` RLS role exists yet; slice must design it tenant/branch-scoped before those flows write.
11. Per-role `export_data` / `customer_lookup` field schemas, rate limits, and per-lookup audit (§18.7 controls): designed here, **not built**; slice/Phase-4 task with its own contract schemas and tests.

## 15. Consequences

- Core is the only writer and the security perimeter; its code review + claim-setting helper are security-critical. A single shared `withClaims(session, fn)` wrapper must be the only way tool handlers touch the DB (lint-enforced).
- Slight per-request cost (membership lookup + transaction claims) buys database-enforced isolation that survives Core predicate bugs — the right trade at pilot scale (H11 targets).
- No-direct-grants means no quick PostgREST/Realtime table shortcuts later without an ADR amendment — deliberate friction protecting §18.7 controls.
