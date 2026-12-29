# PlotFarms-Restaurent — WBS Re-estimate (Phase 0, §18.9 step 9 / B6)

Date: 2026-12-28. Status: **estimate, not a commitment.** No pilot date or
pricing should be committed on these ranges alone; re-estimate again at the
vertical-slice demo (§18.11).

## Basis and assumptions

- **Unit:** dev-weeks, **one-developer equivalent**, including tests
  (error/boundary cases in the run, §6.3) and the reviewer gate (§6.4).
  A parallel agent crew compresses *calendar* time; it does not reduce the
  work, and coordination/review overhead grows with crew size.
- **Excluded from dev-weeks** (calendar lead times, §4 below): provider
  approvals (DLT, WhatsApp verification/templates, payment KYC), Play Store
  review, hardware procurement, pilot recruitment/feedback cycles, CA/legal
  review turnaround.
- **Reuse credited:** VegiStore/PA patterns (direct Bluetooth ESC/POS
  printing, Supabase shape, gateway shape, agent guardrails) and the Phase 0
  contract pack. Reuse helps patterns, not the domain build — menu/sessions/
  slots, five staff roles, GST, and multi-tenancy are new.
- **Scope as designed** (§6.2 + §18.11 + D19): offline sync, online payment,
  and the full owner console are **separate gated phases**, printer v1 is
  Bluetooth 80mm only, Android only, customers on web/WhatsApp/Telegram.
- Ranges are low = spikes/decisions land cleanly and first physical tests
  pass; high = one significant surprise per phase (printer variant, provider
  rejection round, RLS redesign in a corner, LLM eval iteration).

## 1. Bottom-up WBS by phase

### Phase 0 — contracts + spikes (§18.9)

Done so far (content equivalent, produced by a parallel crew — calendar time
was much shorter than the dev-week equivalent):

| Task | Dev-wks | Evidence |
|---|---|---|
| Stack/repo ADR + monorepo scaffold + hello services/web | 0.3–0.5 | `docs/adr/0001-stack-and-repo.md`, `README.md`, `apps/`, `services/`, `skills/` |
| Security/auth ADR + core SQL migration + RLS test suite *written* | 0.4–0.7 | `docs/security/security-auth-adr.md`, `supabase/migrations/0001_phase0_core.sql`, `supabase/tests/` |
| Money/GST spec + state machines + contract pack (23 slice tools, config schema) + 63 tests | 0.5–0.8 | `docs/money/`, `docs/state-machines/`, `packages/contracts/` |
| Provider spikes *plan* + Telugu LLM eval set (20 utterances) | 0.2–0.3 | `docs/providers/` |
| CI/observability skeleton + this re-estimate + exit report | 0.1–0.2 | `.github/workflows/ci.yml`, `docs/operations/`, `docs/phase-0/` |
| **Phase 0 done subtotal** | **1.5–2.5** | |

Remaining to honestly meet the §18.9 exit criteria:

| Task | Dev-wks | Why it is still open |
|---|---|---|
| Run RLS/isolation suite on a real Postgres + fix findings | 0.2–0.5 | SQL written but **unrun** — no Postgres/Supabase CLI on the VM |
| Pin TypeScript/ESLint, real CI jobs (contract + RLS + gitleaks), hello deploy to a dev environment | 0.4–0.7 | CI jobs are placeholders/notices; **CI unrun on GitHub**; no deploy exists |
| Execute provider spikes (engineering part): OTP send, WhatsApp sandbox + templates, payment sandbox + refund webhook, LLM Telugu eval, STT sample, FCM push, Flutter Bluetooth print | 1.2–2.0 | **Plan only** — no signups, no spending, nothing demoed (§18.9 step 6 unmet); each spike is STOP-gated on owner approval |
| CA GST sanity check iteration (spec §10 open items) | 0.1–0.2 | Worked examples are unit tests, but no CA has reviewed them |
| Reviewer gate on steps 1–9 + fixes | 0.1–0.1 | Gate runs after the above, not before |
| **Phase 0 remaining subtotal (full exit)** | **2.0–3.5** | |

**Phase 0 total, full exit: 3.5–6.0 dev-weeks** vs document 1–2 and
reviewer 2–3. The overrun is not paperwork: it is the unexecuted spike set
plus unrun verification (RLS, Flutter, CI). The reviewer range assumed
spikes demoed *inside* 2–3 weeks total; that did not happen because every
spike needs an owner STOP approval (account/KYC/credits/hardware) that has
not yet been given. See rescope R1 below for a cheaper honest exit.

### Vertical slice — "One restaurant, web order → kitchen → bill" (§18.11)

| Task | Dev-wks |
|---|---|
| Core/MCP backend: 23 slice tools (contract count completed after this estimate; re-check weeks at slice authorisation — exit report §9), tenant/branch provisioning (admin script), config registry v1, activation code + staff invites + OTP login + device credential | 1.0–1.5 |
| DB completion for slice: menu variants/add-ons, atomic slot capacity, idempotency store (≥90 days + in-flight lock), audit; RLS/isolation/margin/idempotency/slot-race tests wired into CI | 0.5–0.8 |
| Customer web: guest browse, cart + server `cart_quote` (GST), ASAP + scheduled slot booking, OTP-to-order, order status (Ruchi Counter, Shopfront density) | 0.7–1.0 |
| Android app: activation first-run, cashier accept queue, chef KOT queue (price-free), delivery assigned view (address + collect only), owner menu/price edit + daily sales (Counter density, Kitchen dark mode) | 1.0–1.5 |
| Bluetooth 80mm KOT + bill printing, reprint/failure handling, physical print tests | 0.3–0.5 |
| Cash/UPI-on-delivery recording, cancellation in window, Realtime/polling status | 0.2–0.4 |
| End-to-end + error/boundary suite (§6.3 subset), reviewer gate, owner demo + fixes | 0.4–0.6 |
| **Slice subtotal** | **4.1–6.3** |

§18.11 said 3–5 dev-weeks *after Phase 0*. That holds only if the Phase 0
spikes (OTP, FCM, Bluetooth print) are actually executed first; with spikes
still unrun, budget **4–6.5**. Three surfaces (backend, web, Android) plus
printing is the floor — there is no single-surface shortcut that still
proves tenancy, RLS, activation, price truth, slots, and role privacy.

### Phase 1 completion (rest of §6.2 Phase 1, beyond the slice)

| Task | Dev-wks |
|---|---|
| Full config/module registry + plan-gating *mechanism* (tiers decided later, D6) | 0.4–0.7 |
| Menu import/editing depth, sessions/availability management, delivery assignment management | 0.5–0.8 |
| Minimal owner web (config/reports pages on customer-web stack; full console stays deferred, D19) | 0.4–0.7 |
| Reports beyond daily sales (basic), audit views, support/impersonation controls | 0.4–0.7 |
| Hardening: load at stated peak shape, error-boundary completion, reviewer gate | 0.3–0.6 |
| **Phase 1 completion subtotal** | **2.0–3.5** |

### Phase 2 — chat + customer/owner/staff agents

| Task | Dev-wks |
|---|---|
| WhatsApp gateway/plugin: shared number (deep-link slug + sticky binding + switch), own-number path, templates + 24-hour-window rules, delivery/status messages | 1.2–2.0 |
| Telegram gateway/plugin (shared bot, slug binding) | 0.4–0.7 |
| Agent runtime: orchestrator + 8 specialists (§10A.0), MCP-only tool access, confirmation-token flow, per-module switches, agent audit | 1.5–2.5 |
| Customer agent flows: discovery, ordering, repeat order, status/ETA, slot suggestion, feedback capture, human handover | 1.0–1.6 |
| Owner/staff agent flows: commands with confirmation, sales/pending queries, queue prompts/sequencing | 0.7–1.2 |
| Voice: Telugu/English STT + TTS integration, voice-note ordering, clarification behaviour | 0.8–1.4 |
| Agent evaluation set as regression gate (Telugu/English/Tenglish, guardrail cases: invented price, margin leak, unconfirmed sensitive action) + iteration | 0.8–1.3 |
| Alerts/digests, opt-in/out handling, cross-channel status | 0.4–0.7 |
| **Phase 2 subtotal** | **6.8–11.4** |

LLM behaviour iteration is not linear coding; the eval/iteration line is
where Phase 2 most often overruns. Provider *approval* time is excluded
(see §4).

### Phase 3 — operations modules (offline and online payment excluded; gated below)

| Task | Dev-wks |
|---|---|
| Inventory/purchase: stock in/out, low-stock alerts, purchase orders, owner-only bought price at every surface | 1.2–1.9 |
| Employee module: attendance, shifts, tasks (plug-and-play) | 0.8–1.3 |
| Table reservations module (plug-and-play) | 0.6–1.0 |
| Reports: scheduled-by-slot planning, sales/stock reports, basic exports | 0.8–1.3 |
| Agent flows for ops modules (low-stock → draft PO → owner confirm; reservation help) | 0.5–0.9 |
| Error/boundary tests + reviewer gate | 0.5–0.8 |
| **Phase 3 subtotal** | **4.4–7.2** |

### Offline sync — separate gated phase (D19)

| Task | Dev-wks |
|---|---|
| Local cache/DB, offline order capture + local bill numbers, offline Bluetooth print | 1.0–1.6 |
| Outbox sync, idempotent replay, conflict detection + owner conflict-review UI | 1.0–1.7 |
| Mode selection (both / online-only / offline) per restaurant, security of offline cache, lost-device residual handling | 0.4–0.7 |
| Sync/conflict test matrix (price changed meanwhile, two-device edit, long queue, slot now full) + reviewer gate | 0.6–1.0 |
| **Offline subtotal** | **3.0–5.0** |

Matches the reviewer's "offline alone is 3–5 weeks done safely" (§18.10).
It must not be smuggled in as "hardening" of an online-only build.

### Online payment — separate gated phase (D19)

| Task | Dev-wks |
|---|---|
| Payment plugin: order/payment-link creation, UPI intent/QR, signed idempotent webhooks | 0.6–1.0 |
| Refunds (incl. owner approval after kitchen start), credit notes, settlement reconciliation | 0.5–0.8 |
| Per-restaurant merchant onboarding/KYC checklist tooling, policy pages, fee-bearing display (D2) | 0.2–0.4 |
| Payment error/boundary tests (duplicate webhook, success-after-cancel, partial/split) + reviewer gate | 0.2–0.3 |
| **Online payment subtotal** | **1.5–2.5** |

### Phase 4 — onboarding, plans, pilot hardening

| Task | Dev-wks |
|---|---|
| Manual onboarding tooling/checklist incl. code issue/re-issue | 0.6–1.0 |
| Self-serve wizard (incl. activation-code issue screen) | 1.0–1.6 |
| Demo/sample-restaurant code + read-only demo tenant isolation | 0.4–0.7 |
| Trial/subscription/add-on gating + billing, downgrade/non-payment behaviour (data retained) | 0.8–1.3 |
| Export (customer/order CSV), anonymisation, archive/retention jobs (§13.6) | 0.7–1.1 |
| Backup/restore drill (PITR), load + security hardening | 0.6–1.0 |
| Pilot restaurant onboarding + fixes from real use | 1.0–2.0 |
| Play Store release (listing, signing, review cycles — engineering part only) | 0.3–0.5 |
| **Phase 4 subtotal** | **5.4–9.2** |

Pilot *duration* and feedback elapsed time are excluded (§4).

## 2. Totals and comparison

| | Document §6.2 | Reviewer §18.10 | This WBS |
|---|---|---|---|
| Phase 0 | 1–2 | 2–3 | 3.5–6.0 full exit (1.5–2.5 done + 2.0–3.5 remaining); 2.3–3.9 with rescope R1 |
| Phase 1 (slice + completion) | 5.5–9 | 10–16 | 6.1–9.8 |
| Phase 2 chat/agents/voice | 4–7 | 8–14 | 6.8–11.4 |
| Phase 3 ops (incl. offline + payment in both prior estimates) | 4–6 | 8–13 | 4.4–7.2 ops + 3.0–5.0 offline + 1.5–2.5 payment = 8.9–14.7 |
| Phase 4 onboarding/pilot | 3–5 | 5–9 | 5.4–9.2 |
| **Total v1** | **17.5–29** | **~33–55** | **~31–51** (29.2–48.6 remaining + 1.5–2.5 done) |

Reading of the comparison:

- The document estimate (17.5–29) is **not achievable** for the full v1
  scope as designed. It under-prices the Android five-role app, agent
  iteration, and offline sync, and it assumed Phase 0 spikes inside 1–2
  weeks.
- This WBS lands **inside the reviewer range (33–55)**, slightly below its
  low end, because the contract pack, money/state specs, and RLS SQL now
  exist and are tested at the contract level (63/63) — real de-risking the
  reviewer could not yet credit. It does **not** validate the low end until
  RLS runs green on Postgres and the Bluetooth/OTP spikes are demoed.
- Phase 0 is the one phase already over its reviewer range, entirely due to
  unexecuted STOP-gated spikes and unrun verification. That is a
  decision-latency cost, not a coding cost — and it recurs in every phase
  if provider approvals start late.

## 3. What Phase 0 actually completed vs §18.9 exit criteria

| §18.9 step | Exit criterion | Status |
|---|---|---|
| 1 Stack & repo ADR | ADR merged; hello-world deploy to dev | **Partial.** ADR written, hello services run locally (4/4 smoke tests). No deploy, no dev environment, nothing pushed/merged yet. |
| 2 Security/auth ADR | ADR + RLS spike proving cross-tenant denial as each role incl. anon | **Partial.** ADR + migration + 390-line RLS test suite written. **Unrun** — no Postgres on VM, so denial is designed, not proven. |
| 3 Money/GST spec | Signed examples become unit tests | **Mostly.** Spec + worked examples E1–E9 asserted in tests (part of 63/63). CA sanity check not done. |
| 4 Contract pack v1 | Generated types compile; contract tests stubbed | **Mostly.** 23 slice tools + config schema + types mirror + real contract tests passing. TypeScript compilation unrun (no `tsc` pinned). |
| 5 State machines | Table reviewed; invalid-transition tests listed | **Done at contract level.** Order/payment/scheduled/reservation machines + guard tests passing. |
| 6 Provider spikes | Each spike demoed or provider eliminated; lead times known | **Not done.** Plan + lead times + STOP gates written; **no spike executed**, no signups/spending. Lead times are researched, not experienced. |
| 7 Defaults locked | D16 + D7/D9/D10/D14/D15 recorded closed/defaulted | **Done** (owner-approved 2026-12-28; recorded in repo README/ADRs; design §7.3 update still pending). |
| 8 CI/CD + observability | Merge to main deploys to stage; RLS tests in CI | **Not done.** CI file exists with placeholder jobs and honest notices; **unrun on GitHub**; no stage, no deploy, gitleaks not enabled. |
| 9 Re-estimate + rescope | Owner-approved plan with ranges | **This document** — awaiting owner approval. Pilot/hardware procurement not started. |
| 10 Reviewer gate | PASS; slice authorised | **Not yet.** Gate runs on steps 1–9 as they actually stand, including the gaps above. |

Honest summary: Phase 0 produced the *paper and contract* half of the exit
criteria to a high standard (ADRs, schemas, money/state specs, RLS SQL,
58 passing contract tests) and **none of the *proof* half** (RLS run,
Flutter compile/print, provider spike demos, CI run, deploy). The slice
must not be authorised on the assumption that the proof half is done.

## 4. Calendar lead times (outside dev-weeks; start clocks early)

From `docs/providers/provider-spikes-plan.md` §1 (researched 2026-12-28,
re-check before committing). All start only after owner STOP approvals.

| Clock | Budget | Needed by |
|---|---|---|
| WhatsApp: Meta business verification + shared-number provisioning + template approval | **2–4 weeks** (verification up to 14 business days; templates up to 24 h/round) | Phase 2 |
| OTP/SMS: India DLT entity + header + templates | **2 weeks budget, 2–4 weeks worst case** (first production SMS ~day 7–8 typical) | Slice (auth) — **start first** |
| Payment merchant KYC + activation, per restaurant | **1–2 weeks** incl. policy pages | Online-payment phase; repeats per restaurant |
| LLM provider DPA / zero-data-retention, if required | Days to **weeks** [U] | Before pilot customer data flows |
| STT speaker recording set | 2–4 days elapsed (people scheduling) | Phase 2 voice |
| Flutter Bluetooth printer spike | 1–2 days once owner machine + printer + phone scheduled | Slice |
| Play Store review + listing (incl. final name D1, package id chosen once) | Days to ~2 weeks per cycle [U] | Phase 4 |
| Pilot recruitment + feedback cycles | **4–8 weeks elapsed** [U], overlapping Phase 4 | Pilot |
| CA GST review, counsel DPDP/data-policy review (D11) | Owner-paced [U] | Before pilot |

If the DLT and WhatsApp clocks start only when their phases start, elapsed
time — not dev-weeks — becomes the delivery date. Starting paperwork in
parallel with the slice is the single cheapest schedule protection.

## 5. Rescope recommendations

- **R1 — Cheaper honest Phase 0 exit (recommended).** Exit Phase 0 on
  slice-critical proof only: RLS suite run green, CI real jobs green on
  GitHub, Flutter hello + Bluetooth print spike, OTP spike (or DLT clock
  started), FCM spike. Defer WhatsApp/payment/LLM/STT spike *execution* to
  the start of their phases, but start their *paperwork clocks* now.
  Phase 0 remaining drops from 2.0–3.5 to **0.8–1.4 dev-weeks**; deferred
  spike engineering (1.2–2.1) moves into Phase 2/payment estimates, which
  already carry adapter work — net total saving is small, but the slice is
  unblocked weeks earlier and no spike is run before its decisions exist.
- **R2 — Pilot-ready rescoped v1 (recommended target).** Defer employee and
  reservations modules to post-pilot add-ons (−1.4–2.3), offline sync to its
  gated phase after pilot unless the pilot's connectivity demands it
  (−3.0–5.0 from v1), self-serve wizard to manual onboarding only for pilot
  (−0.7–1.1), voice to Phase 2b after text chat proves out (−0.8–1.4),
  own-number WhatsApp to shared-number only at pilot (−0.4–0.7).
  **Rescoped remaining: ~23–38 dev-weeks** to a pilot-ready product, vs
  29.2–48.6 for full v1. Nothing deferred is deleted from the design;
  module gating makes each a config-enabled addition later.
- **R3 — Do not rescope** tenancy/RLS, bought-price controls, slot
  atomicity, idempotency, or the reviewer gate. Retrofitting any of these
  costs more than building them in the slice (§18.12).
- **R4 — Re-estimate at slice demo.** The slice converts the three biggest
  unknowns (RLS proof, Android/print reality, OTP delivery) from ranges
  into facts. Commit pilot dates/pricing only after that.
