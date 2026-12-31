# PlotFarms-Restaurent — Phase 0 Exit Report

Date: 2026-12-28. Design: `PlotFarms-Restaurent-Design.md` §18.9 (Phase 0
checklist), §18.11 (vertical slice), §6.2 (phases). Companion:
`docs/phase-0/wbs-re-estimate.md`.

**Verdict: Phase 0 is NOT yet at its §18.9 exit gate.** The contract/paper
half is done and tested; the proof half (RLS run, Flutter compile/print,
provider spike demos, CI run on GitHub, hello deploy) is unrun, mostly
because it needs owner STOP approvals, hardware, or a push. Full Phase 1
remains **not authorised**. This report states exactly what exists, what
was verified, what is blocked and why, and the authorisation ask for the
next step.

## 1. Deliverables inventory

Repo: `~/workspace/plotfarms-restaurent/` (GitHub
`sudhakarrichardson-cmd/restaurent` was empty; push authorised after tests +
reviewer PASS, no secrets — push not yet done at time of writing).

| Deliverable | Path | State |
|---|---|---|
| Repo README: locked defaults, structure, run commands, Phase 0 vs slice | `README.md` | Done |
| Stack/repo ADR (B1): TypeScript/Node, Flutter Android, monorepo, MCP Streamable HTTP, environments | `docs/adr/0001-stack-and-repo.md` | Done; hello verified locally |
| Security/auth/RLS ADR (B3): restricted `restaurent_core` role, per-transaction claims, no direct app grants, OTP/DLT options, phone normalisation, activation-code HMAC design, confirmation tokens, Rule-7 controls | `docs/security/security-auth-adr.md` | Done (design); spike proof unrun |
| Core SQL migration: 12 tables, RLS enabled+forced, grants (no DELETE, nothing to anon/authenticated, default-privileges revoke), composite tenant FKs, full order/payment enums + `orders.payment_state`, price-free chef / assigned-only delivery views, `item_cost` owner-only, SECURITY DEFINER chef/delivery/activation transition functions (`restaurent_definer`) | `supabase/migrations/0001_phase0_core.sql` | Written, **unrun** |
| RLS isolation test suite + disposable-DB runner (refuses hosted URLs) | `supabase/tests/rls_isolation_test.sql`, `supabase/tests/run_rls_tests.sh` | Written, **unrun** |
| Money/GST spec (B4): integer paise, inclusive-GST extraction, CGST/SGST odd-paise rule, calculation order, discounts, delivery, refunds/credit notes, worked examples E1–E9, CA open items | `docs/money/money-gst-spec.md` | Done; examples unit-tested; CA check pending |
| State machines: order / payment / scheduled-slot / reservation transition tables with actors, timeouts, cancel/refund interaction | `docs/state-machines/state-machines.md` | Done; guard-tested |
| Contract pack v1 (B2): JSON Schemas for 23 slice tools (incl. slice write tools + owner-only config tool) + envelope/typed-error/pagination/config (51 schema files), TypeScript types mirror, money + state-machine implementations, schema validator | `packages/contracts/` (`schemas/`, `types.d.ts`, `money.mjs`, `state-machines.mjs`, `schema-validate.mjs`, `README.md`) | Done; 63/63 tests pass |
| Provider spikes plan (B7): OTP/DLT, WhatsApp direct-vs-BSP, Telegram, payment, LLM, STT/TTS, FCM/geocoding/email, Bluetooth printer — options, lead times, STOP gates, owner decision list | `docs/providers/provider-spikes-plan.md` | Plan only; **no spike executed** |
| Telugu LLM eval set: 20 utterances, scoring rubric, automatic-fail rules | `docs/providers/telugu-llm-eval-set.md` | Done; not yet run against any model |
| CI: lint/typecheck stand-ins, unit = root `npm test` (smoke+contracts), contract job runs `node --test packages/contracts/*.test.mjs`, RLS job runs migration+isolation suite on `postgres:16` service container, secret-scan is a failing grep scan, deploy manual no-op | `.github/workflows/ci.yml` | Written, **unrun on GitHub** (first push is first proof) |
| CI/CD + observability plan: environments, migration runner, logging, error tracking, backups/PITR | `docs/operations/ci-cd-observability.md` | Plan only |
| Scaffold: core-mcp hello server (+ TS shape), agent/gateway hello stubs, customer-web hello, Flutter theme stub, 9 agent Skill definitions | `services/`, `apps/web/`, `apps/android/`, `skills/` | Hello-level only; Flutter **unrun** |
| WBS re-estimate + this exit report (§18.9 step 9) | `docs/phase-0/wbs-re-estimate.md`, `docs/phase-0/phase-0-exit-report.md` | Done; awaiting owner approval |
| UI style "Ruchi Counter" (§19) + mockups | Design doc §19, `ui-mockups/` in design folder | Owner-approved 2026-12-28 |

No feature code, no deploy, no provider signup, no spending, no real
secrets anywhere in the repo. `.env.example` contains placeholders only.

## 2. Tests run and results

| Suite | Command | Result |
|---|---|---|
| Root suite: scaffold smoke tests (core-mcp `/health`, `/mcp` honestly 501, 404 JSON, web hello) + contract pack | `npm test` | **67/67 pass** (4 smoke + 63 contract) |
| Contract pack: money/GST worked examples + exclusive-basis/duplicate-refund/credit-note cases, state-machine guards (incl. invalid transitions), contract schemas for 23 tools (valid + invalid payloads, staff-schema cost-field absence, typed error details, config locked-default violations) | `node --test packages/contracts/*.test.mjs` | **63/63 pass** (money 25, state-machine 21, contract 17) |
| Lint / typecheck stand-ins (syntax + JSON/YAML sanity; **not** ESLint/`tsc` — neither is pinned yet) | `npm run lint`, `npm run typecheck` | Pass (stand-in scope only) |
| Hello servers by hand | `curl localhost:8787/health` → 200; `POST /mcp` → 501 JSON-RPC error; web hello → 200 | Pass |

## 3. Unrun / blocked — why, and the owner commands that unblock

| Item | Why unrun | Unblock |
|---|---|---|
| **RLS/isolation suite** | No Postgres or Supabase CLI on the build VM. SQL is written, not proven; cross-tenant denial as anon/customer/staff/owner is designed, not demonstrated. | On a machine with Docker or Supabase CLI, disposable DB only: `docker run --rm -d --name pf-rls-test -e POSTGRES_PASSWORD=<local-test-only> -p 54329:5432 postgres:16` then `DATABASE_URL=postgres://postgres:<local-test-only>@localhost:54329/postgres supabase/tests/run_rls_tests.sh`, then `docker stop pf-rls-test`. Or `supabase start` + same script against the local stack. Never point it at hosted/production (script refuses `*.supabase.co`). |
| **Flutter app compile/analyse/test** | No Flutter/Dart SDK on VM; `apps/android/` is a theme stub, deliberately no `android/` folder. | Owner machine: `flutter --version`; `cd apps/android`; `flutter create --platforms=android --org com.plotfarms --project-name restaurent .` (keep repo `lib/main.dart` + `pubspec.yaml`); `flutter pub get && flutter analyze && flutter test && flutter run`. **Package-id gate (D1):** id is chosen once and cannot change after first store submission — no Play listing/signing enrolment/submission with a placeholder id; spike builds are debug/sideload only until final name approved. |
| **Bluetooth 80mm print spike** | Needs owner machine + Android phone + physical printer in one session. | Schedule the session (provider plan §9); debug/sideload build only, no Play Console/signing step. |
| **CI on GitHub** | Repo not yet pushed. Contract/RLS/secret-scan jobs now contain real commands (contract tests; RLS suite on `postgres:16` service container; failing grep secret scan) but **have never executed** — YAML is not evidence. | Push after reviewer PASS (already authorised, no secrets) and read the first run, especially the RLS job; pin TypeScript/ESLint so lint/typecheck stop being stand-ins. |
| **Hello deploy to dev environment** (§18.9 step 1) | No hosting/environment approved or created. | Owner approves hosting + dev/stage/prod shape (ADR 0001 / operations doc); deploy job is currently a manual no-op by design. |
| **Provider spikes** (OTP send, WhatsApp sandbox + template, payment sandbox + refund webhook, LLM Telugu eval, STT sample, FCM push) | Every spike crosses a STOP gate: account creation, KYC/identity documents, terms, card/bank, credits, or messages to real people. None approved yet; no signups or spending done. | Owner STOP approvals in §6 below; then execute per `docs/providers/provider-spikes-plan.md`. |
| **CA GST check** | Needs a CA engaged by the owner. | Hand `docs/money/money-gst-spec.md` §10 to a CA; fold answers back into spec + tests. |
| **TypeScript compilation** | No `tsc` pinned/installed; runnable code is plain `.mjs`, `server.ts` shows TS shape only. | Pin `typescript` + ESLint at Phase 0 exit (ADR 0001); CI typecheck becomes `tsc --noEmit` strict. |

## 4. Rule-7 sensitive-data summary (bought price / margin / supplier rate)

Invariant: **owner-admin only** (admin = owner role only; no
manager-with-admin). Designed at every surface in
`docs/security/security-auth-adr.md` §11; what Phase 0 actually built vs
designed is stated per row — UI/export/agent surfaces do not exist yet, so
their controls are contract-level, not running code.

| Surface | Control | Phase 0 state |
|---|---|---|
| DB / RLS | Cost only in Class A `item_cost`; no cost column on `menu_item`/`orders`/`order_item`/`customer`; single owner-only policy; staff claims match zero rows read *and* write; no direct grants to anon/authenticated/PUBLIC, so no PostgREST path around it | SQL written, **unrun** |
| API / MCP contracts | Staff tool output schemas have **no cost fields at all** (schema-absent, `additionalProperties:false`), not nulls; KOT payload has no money fields; chef `order_status` is a distinct price-free schema; delivery schema is address + collect amount only; cost/margin fields exist only in owner-only `daily_sales`; error payloads never echo cost internals | Schemas + contract tests **passing** (cost-field absence asserted) |
| App / web UI | Privacy-by-component: chef components receive no price props; delivery receives address + collect only; no cost screen rendered for non-owner; tenant branding override limited to seed colour/logo | Designed (§19, ADR); no UI built yet |
| Exports | Per-role field schemas; cost columns owner-export only; manager/cashier exports exclude cost and bulk personal data; owner-session-bound short-lived download, audited | Designed; no export built yet (Phase 4) |
| Alerts / summaries | Role-variant server-generated content; no cost/margin in chat alerts by default (owner alert links into authenticated app); owner alerts only to verified individual endpoints | Designed; no alerts built yet |
| Agent answers | Margin answered only in owner-admin session, else refusal without confirming/denying; tool scope-denial is the real defence against prompt injection; confirmation tokens never widen scope | Designed (Skills + contracts); no agent runtime yet. Eval set cases 19–20 test margin-leak refusal; not yet run |
| Agent memory / embeddings | Memory partitioned by role class; cost tool results tagged `contains_cost` and refused by memory writer by construction; embeddings from menu/FAQ/policy only, tenant-filtered, never cost | Designed; pgvector deferred to Phase 2 |
| OCR / storage | Supplier-invoice images in owner-only private bucket; staff see quantity-only draft; short-lived signed URLs | Designed; no OCR/storage built yet |
| Offline cache | Cost never cached for staff; owner cost views online-only | Designed; offline is a gated phase, not built |
| Logs / errors / Realtime | Allow-list log redaction; schema-filtered errors; Realtime payloads are id+state nudges only | Designed; logging skeleton only |
| Pre-auth / demo | Public config whitelist excludes cost/GSTIN/secrets; `redeem_activation_code` returns branding/config bundle only; demo tenant fictional, read-only allow-list | Contract-tested for the redemption bundle; demo tenant not built |

**Controls 2–4 status (honest record, reviewer fix):** beyond the
schema-absent/RLS contract layer above, the remaining §18.7 controls —
per-role `export_data`/`customer_lookup` field schemas with rate limits
and per-lookup audit, confirmation-token execution wiring, and the
agent-answer/agent-memory/alert/OCR/offline-cache surface controls — are
**designed, not built**. No export, lookup, agent, alert, OCR, or offline
surface exists in Phase 0, so none of these controls has running-code or
test evidence. **Slice task:** per-role export/lookup contract schemas +
rate-limit/audit implementation must land before any export or customer
lookup tool ships (in the slice if such a tool enters it, otherwise as a
Phase-4 gate); confirmation-token table/wiring is a Phase-1 task
(security ADR §10/§14).

Accepted residual (audited, not hidden): a manager who edits selling
prices and drafts purchase quantities may *infer* margins over time. The
system never confirms inferences; purchase-confirm with rates stays
owner-only and price/PO actions are audit-visible to the owner.

## 5. Decisions closed / defaulted

Owner-approved 2026-12-28 unless noted:

- **D18 — UI style "Ruchi Counter" approved** (§19 tokens/surfaces;
  Shopfront customer density, Counter staff density, Kitchen dark mode;
  tenant override seed colour/logo/cover/header only).
- **Phase 0 authorised** with recommended defaults; **full Phase 1 NOT
  authorised** — slice authorisation is the ask in §7.
- **D16 — Hosted Supabase, region ap-south-1 (Mumbai)**, for v1/pilot.
  Runtime agents use our MCP only; no Supabase MCP/SQL/service-role in
  app/web/agent; Supabase MCP is development/admin only (§8.9).
- **D19 (part) — Offline sync, online payment, and full owner console are
  separate gated phases**, not Phase 1 scope; **printer v1 = Bluetooth
  80mm only**; owner web in v1 is minimal config/reports pages or the
  Android app.
- **D7 — Scheduled defaults:** 30-min slots, 3-day advance, 60-min cut-off,
  capacity 20 orders/slot, kitchen lead 30 min, accept-at-booking,
  price-at-booking honoured. All configurable per branch.
- **D9 — Guest browse, OTP to order;** staff/owner phone OTP only, no
  passwords in v1; per-tenant blocked-customer list.
- **D10 — GST-inclusive pricing default,** per-line rounding half-up,
  CGST+SGST intra-state, GSTIN per branch, credit note on refund
  (CA confirmation still pending, §6).
- **D14 — Delivery charge shapes:** flat + free-above + distance-band
  (zones/pincode default in v1); manual assignment; scheduled capacity
  separate from ASAP.
- **D15 — Activation defaults** as §4.5 (7d/72h/30min/3 reservations/
  lockout; support re-issue = OTP to registered owner phone + audit) —
  except code length, see §6 item 8.
- **D17 defaults taken in ADRs:** TypeScript/Node backend, Flutter Android
  only (iOS later, D12), monorepo, MCP Streamable HTTP, restricted
  `restaurent_core` DB role with per-transaction claims, no direct app grants,
  idempotency retention ≥90 days + in-flight lock, confirmation tokens
  (5-min, single-use, actor+tool+payload bound).
- **D3 (part) proposed, not closed:** shared-WhatsApp routing by deep-link
  slug + sticky binding + switch command; direct Meta Cloud API with a
  fresh shared number recommended in the spikes plan. Needs owner
  confirmation with the STOP approvals below.

## 6. Decisions still needed (exact list)

Provider STOP approvals — nothing past these gates happens without the
owner's explicit go-ahead (`docs/providers/provider-spikes-plan.md` §10):

1. **Legal entity** for DLT + WhatsApp verification + payment (same or
   different; documents must name-match), and which existing PlotFarms
   WhatsApp assets (Textiles/VegiStore numbers, WABA) are reused vs a fresh
   portfolio/number.
2. **DLT:** header name (6 chars; interacts with final name D1 — hard to
   change), pay DLT entity fee **₹5,900/yr**, submit PAN/business/ID
   documents, create MSG91-class account + KYC, buy OTP credits
   (min pack ~₹1,250 + GST).
3. **WhatsApp:** direct Cloud API vs BSP; procure/register shared number
   (new SIM/number, not in daily personal/Business-app use); Meta business
   verification documents; add Meta billing payment method + GSTIN;
   submit templates for approval.
4. **Payment:** model A (per-restaurant merchant, recommended) vs B
   (platform split); provider choice; whose entity/KYC for spike/pilot
   account; merchant account creation + PAN/Aadhaar/bank submission;
   live-mode activation and any real-money test (even ₹1); fee-bearing
   decision (D2: restaurant absorbs ~2% vs customer vs subscription).
5. **LLM:** provider/tier routing; account creation; payment method/credits
   (even small); DPA/data-terms acceptance; free-tier ban with customer
   data; no real conversation text to any provider until terms accepted
   (eval uses synthetic data only).
6. **STT/TTS:** provider account + credits; speaker recruitment/
   compensation and recording consent (recordings are personal data).
   Voice-cloning of any real person is out of scope.
7. **Smaller STOPs:** Firebase project under owner account + service-account
   key to secrets (FCM); geocoding account + billing card if radius mode is
   ever wanted (zones-only v1 needs none); email provider + DNS changes on
   plotfarms.com; Telegram production bot creation/token; second/third
   printer model procurement for the supported matrix (D13); Play Console /
   signing-key steps when store release comes.

Non-provider decisions:

8. **Activation code 16-char change approval:** security ADR §9 proposes
   16 characters (4-char public lookup prefix + ~54 secret bits + checksum)
   instead of §4.5.4's 12, because a 12-char code with a public prefix
   leaves only ~34 secret bits. QR path unaffected; cost is 4 more typed
   chars. Approve 16, or direct 12 with stricter lockout and lower margin.
9. **CA GST check:** engage a CA on money spec §10 (slabs/ITC, HSN/SAC,
   e-invoice applicability, delivery-charge tax character, composition
   scheme, place-of-supply, B2B GSTIN capture).
10. **Pilot restaurant (D4/D13):** identify one friendly single-branch
    restaurant by Phase 2; printer supply model, support channel/hours,
    training. Pilot + hardware procurement has not started.
11. **Final name/branding/domain (D1):** before first store listing;
    package id and slug namespace are chosen once; avoid the "Restaurent"
    spelling in a public listing unless deliberate. Also blocks DLT header
    and bot names.
12. **Pricing (D5) and plan tiers (D6):** subscription prices, trial
    (30 days Standard-equivalent, no card — recommended), per-order
    provider-cost allowances (WhatsApp/OTP/LLM/voice, measured in spikes);
    tier contents. Needed by Phase 4; gating *mechanism* is Phase 1.
13. **Data policy (D11):** 90-day post-cancellation export window, retention
    (hot 12 months), DPDP process, RPO ≤1h / RTO ≤4h via hosted PITR;
    counsel review before pilot.
14. **Agent defaults (D8):** proactive alerts opt-in digest, ETA ranges
    only, plain AI disclosure — confirm before Phase 2.
15. **Hosting/environments:** dev/stage/prod shape and spend for the hello
    deploy and hosted Supabase tier (tier cost vs subscription economics).

## 7. Recommended next step and authorisation ask

**Recommended: rescope R1 exit, then the vertical slice.** (WBS §5.)

1. **Close Phase 0 honestly (0.8–1.4 dev-weeks):** run RLS suite green on a
   disposable Postgres; push repo (already authorised) and make CI real
   (contract + RLS + gitleaks, pinned `tsc`/ESLint); Flutter hello +
   Bluetooth print spike on owner machine; start DLT + WhatsApp paperwork
   clocks (STOP approvals §6 items 1–3) so calendar lead times run during
   the slice; CA check sent out. Defer WhatsApp/payment/LLM/STT spike
   *execution* to their phases.
2. **Then build the vertical slice (§18.11), 4.1–6.3 dev-weeks:**
   "One restaurant, web order → kitchen → bill" — config provisioning,
   activation code + staff invites + OTP, menu/sessions, server
   `cart_quote` + GST, customer web ASAP + scheduled slots with atomic
   capacity, Android cashier/chef/delivery/owner views, Bluetooth 80mm
   price-free KOT + bill, cash/UPI recording, cancellation in window,
   audit, daily sales, RLS/isolation/margin/idempotency/slot-race tests in
   CI from day 1. Explicitly deferred: WhatsApp/Telegram, agents/voice,
   online payment, inventory/PO, employee, reservations, offline, wizard/
   billing/demo, console beyond minimal owner web, USB/LAN printing,
   pgvector, reports beyond daily sales, export/anonymisation jobs.
   Slice acceptance is the §18.11 owner-demoable script (fictional
   restaurant by config → code activation → scheduled web order → accept →
   price-free KOT → bill = quote incl. GST → delivery sees address +
   collect only → staff token refused on cost/report tools → slot race
   yields one `SLOT_FULL` → duplicate retry yields one order).
3. **Re-estimate at slice demo** before committing pilot dates or pricing.
   Full v1 as designed: **~31–51 dev-weeks total** (29.2–48.6 remaining);
   pilot-ready rescoped v1 (WBS R2): **~23–38 dev-weeks remaining**.
   Document estimate 17.5–29 is not achievable for full scope; reviewer
   33–55 remains the honest planning band.

**Authorisation ask (owner):** approve (a) R1 Phase 0 close-out including
the §6 STOP approvals needed to start DLT/WhatsApp clocks and run the
OTP/FCM/printer spikes, (b) the 16-char activation code, and (c) the
vertical slice scope above — each phase after the slice still needs its
own go-ahead, and production deployment, provider contracts, and pricing
are not approved by approving the slice.

## 8. Risks

- **Unproven RLS (highest near-term):** the entire tenancy/margin safety
  story rests on SQL that has never executed. If the first run surfaces a
  design-level flaw (view predicate, claim binding, hosted-Supabase role
  privileges), slice estimates move. Run it before authorising slice build.
- **Decision latency as schedule risk:** Phase 0 already overran its
  reviewer range purely on unapproved STOP gates. DLT (2-week budget, 2–4-week worst case) and WhatsApp
  (2–4 wks) clocks dominate elapsed time if started late.
- **Estimate risk:** committing pilot/pricing on 17.5–29 weeks would repeat
  the exact failure §18.10 warned about. Plan on 33–55 (full) or 23–38
  remaining (rescoped), re-estimate at slice demo.
- **Printer/hardware variability (R5):** one BT802-class unit proven in
  VegiStore; supported-matrix breadth, OEM Android battery-kill of FCM,
  and physical print reliability are untested for this app.
- **Agent invention / margin leak (R2/R9):** mitigated by contract design
  (schema-absent cost fields, confirmation tokens, eval automatic-fails)
  but unproven until Phase 2 evals run; LLM Telugu quality/cost is still
  an unrun eval set.
- **Scope creep (R10):** console, iOS, USB/LAN printing, pgvector, and
  "agent everywhere" must stay deferred until the slice proves the spine;
  offline/payment must enter as gated phases with specs, not hardening.
- **Name/header lock-in:** DLT header, package id, slug namespace, and bot
  names are chosen once and interact with undecided D1; registering them
  under a working name creates re-registration cost.
- **Pilot dependency:** no pilot restaurant identified; Phase 4 estimates
  assume a friendly single-branch pilot and 4–8 weeks of feedback elapsed
  time. A late or unrepresentative pilot invalidates pricing inputs (D5).

## 9. Reviewer PASS-WITH-FIXES — fixes applied 2026-12-28 + remaining known issues

Fixes applied after the Phase 0 reviewer verdict (no push, no secrets):

- **Security-model contradiction removed:** ADR 0001, operations doc,
  core-mcp README, root README now match the security ADR — restricted
  `restaurent_core` role + per-transaction `SET LOCAL` claims, forced RLS, no
  direct `anon`/`authenticated` table grants, `service_role` named
  background jobs only. `.env.example` labels jobs-only service role and
  adds `CORE_APP_DATABASE_URL`, `MIGRATION_DATABASE_URL`, activation
  pepper names.
- **CI made real in YAML (still unrun):** contract job runs
  `node --test packages/contracts/*.test.mjs`; root `npm test` includes
  contract tests (67/67 locally); RLS job uses a `postgres:16` service
  container + `run_rls_tests.sh`; secret-scan is a grep scan that fails
  on live-key shapes (verified locally: clean on repo, flags a planted
  fake). First GitHub push is the first actual CI/RLS proof.
- **Chef/delivery UPDATE 0-rows fixed by design:** SECURITY DEFINER
  transition functions (`chef_update_order_state`,
  `delivery_update_order_state`, `chef_set_item_availability`, plus
  activation `reserve/redeem_activation_code`) owned by NOLOGIN
  `restaurent_definer`, claim + allowed-transition + reason checks inside;
  direct chef/delivery/preauth UPDATE policies removed. RLS suite gained
  positive-update assertions (assigned delivery flow incl.
  `delivery_failed` access kept then ended at delivered, chef KOT flow,
  unassigned/other-branch/cross-tenant denials).
- **DB enums aligned to contracts:** full 15 order states (incl.
  `delivery_failed`/`returned`/`void`/`no_show`), channel incl.
  `android_app`, payment vocabulary = payment state machine on both
  `payment.state` and new `orders.payment_state`.
- **Contract pack completed for slice write tools:** `order_reject`,
  `order_cancel_request`, `order_kitchen_update`, `order_assign_delivery`,
  `order_delivery_update`, `payment_record`, `menu_item_create`,
  `menu_item_update`, `menu_item_availability_set`, `create_staff_invite`,
  `order_queue` (request+response, staff cost-free, chef price/payment-free)
  + `types.d.ts` + contract-test examples. 23 tools, 51 schema files.
- **RLS hardening:** membership insert bound to invite role/branch
  (staff invite cannot mint owner); preauth activation UPDATE removed
  (definer reserve/redeem only); customer insert/update B1b predicates;
  audit insert actor/role must match claims; composite tenant FKs
  (branch/customer/item/order/membership); `ALTER DEFAULT PRIVILEGES`
  revokes app roles; Core-enforced column/transition limits documented
  explicitly in security ADR §2.3. Denial tests added for each.
- **Rule-7 schema holes closed:** error `details` is a closed typed
  field set (no free-form cost echo); owner config split into
  owner-only `get_tenant_config_owner` (staff schema has no
  `owner_view`/GSTIN); chef `order_status` has no `payment_state`;
  delivery schemas/views have no `customer_name` (address+phone+collect
  +state); `delivery_failed` keeps assigned access until
  delivered/returned/cancelled.
- **Medium fixes:** stale scaffold text/structure in README/ADR
  (incl. `packages/`, `supabase/`); security ADR test claims match the
  suite (82 assert_eq + 33 PASS blocks, unrun); activation alphabet is
  exactly the 30-symbol no-lookalike set in DB CHECK + contract pattern,
  checksum algorithm + prefix-collision retry documented; Flutter
  package-id gate on D1 stated in Android README/operations/exit
  report; `money.mjs` duplicate refund `line_index` merged,
  `credit_note_required` only when `invoice_issued`, exclusive-mode
  discount/totals on a consistent gross basis (tests added); DLT lead
  time consistent everywhere (2-week budget, 2–4-week worst case);
  `.gitignore` adds `*.jks`/`*.keystore`/`google-services.json`/
  `.supabase/`.

Remaining known issues (not fixed, not hidden):

1. **SQL + CI still unrun.** No Postgres/Docker/Flutter/tsc on the build
   VM. Migration, RLS suite, and CI jobs are written and locally
   reviewed only; first push + CI run (especially RLS job) may surface
   SQL/hosted-Supabase mechanics issues (role creation, function-owner
   change, default-privileges role, view ownership — security ADR §14).
2. **Controls 2–4 designed, not built** (§4 above): per-role
   export/lookup schemas+rate-limit+audit is a slice/Phase-4 task;
   confirmation-token wiring Phase 1; agent/alert/OCR/offline controls
   await those surfaces. System-actor RLS claims for timers/callbacks
   still to design in the slice.
3. **WBS estimate predates the completed contract pack:** slice backend
   line was estimated around 11 tools; contracts now cover 23. Re-check
   the slice estimate at authorisation (implementation work, not schema
   count, dominates, but the number should be re-stated honestly).
4. Unchanged Phase 0 gaps: provider spikes unexecuted (STOP gates), CA
   GST check pending, activation 16-char approval pending, D1 final
   name/package-id/DLT header pending, hosting/deploy not approved,
   TypeScript compilation unrun, Bluetooth print spike unrun.
