# PlotFarms-Restaurent — Provider Spikes Plan (Phase 0, B7)

**Date:** 2026-12-28 · **Status:** PLAN ONLY — no spike has been run externally, no account created, no money spent, no real key used.
**Design refs:** §12 (plugin interfaces), §18.4 B7, §18.8 (D2/D3/D8/D11), §8.9 (Supabase), §18.9 step 6.
**Locked inputs (owner, 2026-12-28):** hosted Supabase `ap-south-1`; shared WhatsApp number first via `wa.me` deep-link slug + sticky binding + explicit switch, restaurant's own number later; printer = Bluetooth 80 mm only in v1; Android only; Telugu + English voice; offline / online-payment / console are separate gated phases.

## 0. How to read this plan — STOP gates

Every provider below has steps a developer can do with **no account and no money** (read docs, write adapter against a fake/mock, prepare template text, prepare KYC document checklist) and steps that are **STOP — owner approval required** because they create an account, submit KYC/identity documents, accept terms, add a card/bank, buy credits, register a business entity, or send messages to real people. Nothing past a STOP gate happens on a developer's word.

Evidence labels: **[S]** = sourced from web research on 2026-12-28 (source + date in §11); **[U]** = unverified estimate / must re-check at spike time. Prices change quarterly (WhatsApp) or by promotion (payments, LLM); treat every number here as a planning figure, not a quote.

**Architecture rule for all providers (§12):** each provider sits behind its plugin interface; secrets are server-side `secret_ref` only; webhook receivers verify signature, are idempotent, and call Core/MCP — never write tables directly; a provider outage degrades to a typed error + fallback, never blocks the order transaction.

## 1. Summary — spike order by lead time (long pole first)

Lead time = calendar time from owner saying "go" to usable-in-pilot, dominated by external approvals, not coding. Start the top rows in Phase 0 week 1 even though their features land in Phase 2–3.

| # | Spike | External lead time [S/U] | Feature phase | Why it is ordered here |
|---|---|---|---|---|
| 1 | WhatsApp: Meta business verification + shared-number provisioning + template approval | Verification up to **14 business days** [S]; templates up to **24 h** each round [S]; display-name/quality ramp extra [U] | Phase 2 | Longest single approval; shared number is the front door for all chat ordering |
| 2 | OTP/SMS: India DLT entity + header + template registration | Entity 24–72 h to 2–5 business days, header 24 h–7 days, template 24–48 h; first production SMS ~**day 7–8** typical, budget **2 weeks**, worst case **2–4 weeks** with document queries [S] | Phase 1 (auth) | OTP gates owner/staff/customer login (D9); DLT cannot be rushed |
| 3 | Payment: merchant KYC + activation (per-restaurant model, §5) | Razorpay-class approval typically **2–7 working days**; Cashfree-class 24–48 working hours once documents/website in order [S]; budget **1–2 weeks** incl. website-policy pages | Phase 3 (spike Phase 0) | KYC + live-website requirements surprise teams; refund webhook must be proven before money phase |
| 4 | LLM Telugu eval (20 utterances, companion file) | No approval; account + credits only. Eval itself 2–3 dev-days [U] | Phase 2 | Decides agent quality/cost; result can change provider choice, so run before Phase 2 design locks |
| 5 | STT/TTS Telugu sample (§7) | No approval; account + small credits. Recording set 2–4 days incl. speakers [U] | Phase 2 | Voice is headline; speaker recordings need real people scheduled |
| 6 | Flutter Bluetooth printer spike (§9) | No approval; needs owner machine + physical 80 mm BT printer + Android phone. 1–2 days once hardware in hand [U] | Phase 1 | VM has no Flutter/hardware — unrun until owner-machine session; printer variability is risk R5 |
| 7 | Geocoding/distance | Account + billing card for Google/Ola; same day [U]. Zone-list fallback needs no provider | Phase 1 (zones) / later (radius) | H3 default (zones/pincode) unblocks Phase 1 without any provider |
| 8 | FCM push | Firebase project same day, no cost [S]; Play/FCM config is the work | Phase 1 | Free and fast; risk is Android OEM battery-kill behaviour, tested on real phones |
| 9 | Email (transactional) | Same day; DNS (SPF/DKIM/DMARC) propagation hours [U] | Phase 1–4 | Needed for Supabase Auth email fallback, exports, subscription invoices; no long pole |

**Parallelism:** rows 1–3 are paperwork clocks — start all three in Phase 0 week 1 (after owner STOP approvals). Rows 4–6 are engineering spikes that run while paperwork waits. Rows 7–9 are half-day setups folded into Phase 1.

---

## 2. OTP / SMS — India DLT

**Need:** phone-OTP login for owner/staff (activation binding §4.5) and customer OTP-to-order (D9 default), via Supabase Auth (§8.9). Supabase Auth supports native SMS providers (Twilio/Textlocal-class) and a **Send SMS Auth Hook** (Edge Function) for other providers [S] — the hook is how an India provider plugs in without forking auth.

### Options

| Option | India OTP cost [S] | DLT needed | Supabase fit | Notes |
|---|---|---|---|---|
| **MSG91-class (India aggregator)** | ₹0.25/OTP at 5,000 pack → ₹0.20 at 27,000 → ~₹0.16–0.18 high volume, +18% GST (read 24–28 Dec 2026) | Yes, own entity/header/template | Auth Hook → REST API | INR billing + GST invoice; also offers WhatsApp OTP + voice failover [S]; DLT helpdesk experienced |
| Fast2SMS-class (budget India) | ₹0.25 → ₹0.11 at very large recharge + GST [S] | Yes on DLT route; no-DLT route ~₹7/msg from random number [S] | Auth Hook | Cheapest at volume; support/DLT guidance thinner [U] |
| Textlocal-class | ₹0.20–0.295 [S] | Yes | Native Supabase config [S] | Native config saves hook code; verify current India entity/pricing [U] |
| Twilio (international route) | $0.0832/SMS to India (~₹7.70); Verify ~$0.1332/verified OTP (~₹12.37) [S] | No on international route; yes on domestic | Native Supabase config | ~30× India price; unbranded sender; only as emergency fallback |
| WhatsApp authentication template (later) | ₹0.115/msg India + GST [S] | No (Meta template instead) | Custom hook | Cheaper than SMS and high open rate, but needs WhatsApp number live first — Phase 2+ failover, not v1 primary |

**DLT facts [S]:** TRAI TCCCPR requires Principal Entity registration on one operator DLT portal (Jio TrueConnect / Airtel / Vi VILPOWER / BSNL), a 6-character alphabetic header (sender ID), and pre-approved content templates with typed variables (`{#numeric#}` etc.), ≥30% fixed text, whitelisted URLs; category suffixes `-T/-S/-P/-G` appended by operators since 2025. Entity fee ₹5,000 + GST ≈ **₹5,900/year**, one operator only. Documents: PAN, business proof (GST/Udyam/Shop Act/trade licence — sole proprietor acceptable), authorised-person ID + authorisation letter; name must match exactly across documents (mismatch = commonest rejection). OTP on transactional/service route delivers 24/7 incl. DND numbers.

### Recommended first spike
MSG91-class via Supabase Send SMS Auth Hook, with **our own DLT entity** (PlotFarms/ShineSmart entity — owner decides which legal entity, see decisions). One header (6 chars, brand-derived, e.g. final name dependent — D1 interaction: header is hard to change, so pick a name that survives rebrand or accept re-registration), two templates: login OTP, order/status OTP if needed. Keep provider behind the hook so Fast2SMS-class swap is config.

### Sandbox steps
No-account (do now): draft template texts (≤160 chars, typed variables, brand name, expiry line); write Auth Hook against a mock; rate-limit/abuse design (per-phone, per-IP, resend cooldown, OTP bombing = M8); E.164 normalisation tests (+91 variants, B3).
**STOP — owner approval:** (1) choose legal entity + header name; (2) pay DLT entity fee ₹5,900/yr; (3) submit PAN/business/ID documents to operator portal; (4) create MSG91-class account + KYC; (5) buy OTP credits (min pack ~₹1,250 + GST [S]); (6) add provider key to Supabase secrets (server-side only).

### Lead time / cost questions / exit / decision
- **Lead time:** budget **2 weeks** calendar from document submission (typical 7–8 days [S]); worst case **2–4 weeks** if queries/rejection add rounds. Same figure in security ADR §7.2 and WBS. Start Phase 0 week 1.
- **Cost model questions:** OTPs per order (customer OTP once per device/session vs per order — design choice, big multiplier); staff logins/day; resend rate; DLT fee amortised per tenant (platform cost, not per restaurant — one entity/header for all tenants? Confirm template can carry restaurant name as variable [U]); GST input credit.
- **Exit criteria:** OTP delivered to Jio/Airtel/Vi/BSNL test numbers <30 s p95 [U target]; hook rejects bad signature; rate limits proven; cost per 1,000 OTPs measured; fallback (voice/WhatsApp OTP) decision recorded.
- **Decision needed:** entity + header + provider — **Phase 0, before coding auth** (B3). D1 final name interaction flagged.

---

## 3. WhatsApp — Meta Cloud API direct vs BSP

**Need (§12.1, locked):** shared PlotFarms number first — customer enters via `wa.me/<shared>?text=<slug>` deep link/QR per restaurant → sticky tenant binding → explicit switch command to change restaurant; unbound first message gets restaurant-picker, never a guess. Own number per restaurant later (Standard+ per §18.8 D3). Outbound: free-form inside 24 h customer-service window; approved **templates** outside it (order confirmed/ready/delivered, bill PDF, slot reminder).

### Facts that shape the design [S]
- Meta bills **per delivered message** since 1 Jul 2025. India list rates eff. 1 Oct 2026 (unchanged 1 Jan 2027): **marketing ₹0.8631, utility ₹0.115, authentication ₹0.115, service ₹0.115**, +18% GST. First **1,000 service messages/month/number free**, then charged — so chatty agent replies now cost money; design for fewer, denser messages (buttons/lists, one summary message).
- Template review up to **24 h**; appeal decision within 24 h. Meta can reclassify utility→marketing (price jump) — keep utility templates strictly transactional, no offers inside.
- New business portfolio: **250 unique customers/24 h** template limit, 2 numbers, 250 templates. Business verification (up to **14 business days**) qualifies for 2,000/day, 20 numbers, 6,000 templates; then automatic scale-up (10k/100k/unlimited) within 6 h of qualifying with high quality rating. Limits are portfolio-wide since Oct 2025.
- A number registered to Cloud API cannot simultaneously be used in the WhatsApp Business app on a phone [U — verify at spike; this is why own-number migration needs a fresh number or a planned cutover, cf. VegiStore/Textiles number lesson].

### Options

| Option | Platform fee [S] | India msg rates [S] | What we get / give up |
|---|---|---|---|
| **Meta Cloud API direct** | ₹0 | Meta list (utility/service ₹0.115) | Full control, no markup, our gateway (§12.1) is the product anyway; we own verification, template submission, quality-rating monitoring, support |
| Gupshup-class BSP | ₹0 pay-as-you-go wallet [S] | ~₹1.15 marketing all-in; utility ~₹0.145 [S] | Partner-led verification can be minutes–hours [S]; onboarding help; markup ~26% on utility; another vendor in message path + data terms to review |
| Interakt/AiSensy/WATI-class BSP | ₹1,500–3,799/mo plans [S] | Marketing ₹0.95–1.09; utility ₹0.14–0.16 [S] | Built for merchant marketing/inbox UI we don't need (our agent + console is the UI); per-seat plans fit badly with multi-tenant platform model [U] |

### Recommended first spike
**Meta Cloud API direct** on one shared number, because the gateway/agent is core product (§12.1), volumes per restaurant are utility/service (₹0.115) not marketing, and BSP inbox features duplicate our console. Keep BSP as fallback if verification stalls >2 weeks or quality/support becomes a burden — the plugin interface (§12.1) makes BSP a transport swap. Spike scope: test number → webhook receive → slug binding → sticky/switch → template send (utility: order status) → bill PDF document → delivery-status callbacks → 24 h window expiry behaviour.

**Template set to submit early (Phase 0/1, English + Telugu variants):** order_confirmed, order_ready_pickup, order_out_for_delivery, order_delivered_bill (document), slot_reminder, payment_link, restaurant_picker/help, otp_authentication (later). Each: category discipline (utility), sample values, no promotional wording.

### Sandbox steps
No-account (do now): gateway webhook handler + signature verification against recorded payload fixtures; slug-binding state machine tests (bind/switch/expire/unbound-picker); template copy drafting (EN+TE); message-budget design (≤N service msgs/order target).
**STOP — owner approval:** (1) create/choose Meta Business portfolio + legal entity for verification; (2) submit business verification documents; (3) procure/register the shared phone number (new SIM/number — must not be a number in daily personal/Business-app use); (4) add payment method to Meta billing (INR billing, GSTIN for ITC); (5) submit templates for approval; (6) any BSP account/plan if fallback chosen. Note existing PlotFarms WhatsApp assets (Textiles/VegiStore numbers, WABA) — owner decides reuse vs fresh portfolio; do not assume reuse.

### Lead time / cost questions / exit / decision
- **Lead time:** test-number spike same day after account; production shared number **2–4 weeks** budget (verification up to 14 business days [S] + template rounds + display-name approval [U]). Own-number per restaurant later: each needs number + display name + template set — productise as onboarding checklist, days per restaurant [U].
- **Cost model questions:** service msgs per order (agent chattiness) after 1,000 free/number/month — shared number exhausts free allowance across all tenants, so per-order cost ≈ (service+utility msgs) × ₹0.115 × 1.18; who bears it (platform in subscription vs per-tenant allowance, D5/D6); marketing templates excluded from v1? (recommend yes); template reclassification risk.
- **Exit criteria:** end-to-end slug→order-status template→bill PDF on real phones; binding switch + expiry proven; duplicate webhook dedupe; 24 h expiry → template fallback; quality rating visible; per-order message cost measured.
- **Decision needed:** direct vs BSP + shared number procurement + entity — **Phase 0** (D3); own-number process/pricing — before Phase 2 exit.

---

## 4. Telegram (note — not a B7 long pole)
Shared bot with `t.me/<bot>?start=<slug>` binding mirrors WhatsApp (§12.2); no per-message fee, no template approval, bot creation is minutes. **STOP:** creating the production bot / using its token (server-side secret only). Spike alongside WhatsApp gateway; it is also the zero-cost channel for owner/staff alerts. Decision: none blocking; bot name follows D1.

---

## 5. Payment — Razorpay/Cashfree-class (UPI, refunds, KYC, fees)

**Need (§12.3, gated phase):** online payment (UPI-first) + refunds for delivery/pickup/scheduled orders; cash/UPI-at-counter recorded without plugin. Amount always from server order total; signed webhook is truth, browser redirect is not [S].

### The decision that matters most: whose merchant account?
| Model | Money flow | Consequences |
|---|---|---|
| **A. Per-restaurant merchant account (recommended v1)** | Customer pays restaurant's own Razorpay/Cashfree account; settlement to restaurant bank | Restaurant does KYC once at onboarding; PlotFarms never holds customer money (no PA/marketplace liability); platform subscription billed separately; per-tenant provider config (§12.3 already designs this) |
| B. Platform collects + split (Route/Easy Split) | Customer pays PlotFarms; split to restaurants | Razorpay Route now gated by RBI PA guidelines: domestic turnover >₹40 lakh or export >₹5 lakh (FY25/FY26) + payer-payee transparency [S] — a new platform likely **does not qualify**; Cashfree Easy Split publishes no turnover threshold, enabled per account via manager, ~0.2% split fee [S]. Adds refund-funding, holds, reconciliation, tax/TCS questions [U]. Defer until scale/turnover justifies |

### Options (standard published rates, Sep–Dec 2026 [S])
| | Razorpay-class | Cashfree-class |
|---|---|---|
| Domestic rate | 2% + 18% GST on fee, incl. UPI platform fee (zero MDR on UPI is statutory; gateway platform fee is separate) | 1.95% + GST |
| Setup/AMC | ₹0 / ₹0; KYC processing ₹199 + tax may apply | ₹0 / ₹0 |
| Settlement | T+2 working days standard | T+2 bank working days; T+1 on request/offer |
| New-merchant offer | 0% platform fee 90 days or first ₹5 lakh (accounts activated ≥1 Jul 2026) | 0% on first ₹20 lakh (sign-ups to 31 Mar 2027) — verify eligibility per restaurant |
| Activation | Typically 2–7 working days [S] | 24–48 working hours once docs/website in order [S] |
| KYC docs | PAN, bank account+IFSC, business proof (GST/Udyam as applicable), live website/app with terms/privacy/refund/contact pages | Similar; sole proprietor: PAN + bank in owner name + Aadhaar verification |
| Refunds | API + webhook status; refund to source; fees on refunded txn per terms [U — confirm] | Same class [U — confirm] |

Also note: a Sep–Oct 2026 government/NPCI change on UPI MDR above ₹2,000 was announced then deferred to a date "to be notified" [S] — re-check at spike; do not bake MDR assumptions into pricing. UPI QR at counter can be cheaper (e.g. 0.99% class [S]) — relevant to pay-at-counter, not online checkout.

### Recommended first spike
Sandbox spike on **one** provider (pick by pilot restaurant's existing account if any; else Cashfree-class for activation speed + T+1, Razorpay-class equally acceptable — interface §12.3 keeps both possible). Prove: create order/payment link → UPI intent/QR → success/failure webhook (signature verify, idempotent, duplicate = no-op) → partial refund → refund webhook → `refund_pending` until confirmed (§14.4) → settlement reconciliation report row matched to order. Test-mode keys only in spike.

### Sandbox steps
No-account (do now): webhook handler + signature/idempotency tests with fixtures; payment state machine vs order state (delivered-unpaid COD ageing, partial/split cash+UPI — B4); policy pages draft (terms/privacy/refund/contact) for the platform site — activation blocker if missing [S].
**STOP — owner approval:** (1) provider choice + whose entity/KYC for the spike/pilot account; (2) creating merchant account, submitting PAN/Aadhaar/bank documents; (3) live-mode activation + any real-money test transaction (even ₹1); (4) fee-bearing decision (restaurant absorbs ~2% vs passed to customer vs in subscription — D2); (5) split-model (Route/Easy Split) enablement if ever chosen.

### Lead time / cost questions / exit / decision
- **Lead time:** sandbox spike 2–3 dev-days [U]; live activation **1–2 weeks** budget per restaurant incl. policy pages + document queries. Per-restaurant onboarding must include KYC checklist (days, not minutes — set expectation in wizard §9.2).
- **Cost model questions:** fee on ₹300 average order ≈ ₹6 + GST — who bears (D2); refund fee retention; settlement delay vs restaurant cash flow (T+1 worth it?); offer eligibility per restaurant (new-merchant offers are per merchant — a real onboarding saving); subscription collection rail separate (UPI mandate/card/manual, H8).
- **Exit criteria:** webhook-truth proven incl. duplicate/out-of-order events; refund full+partial to source with status callbacks; reconciliation export matched; failure leaves order payable (retry/pay-later); no card data touches our servers (hosted checkout/link).
- **Decision needed:** model A vs B + provider + fee bearing — **spike Phase 0, decide before Phase 3** (D2). Recommendation: A now, B revisited post-pilot.

---

## 6. LLM — Telugu quality, cost, data terms

**Need (§10A, H2):** customer concierge + owner/staff assistants; LLM understands, MCP tools are truth; deterministic confirmation for orders; no invented price/availability; margin/bought-price never to non-owner roles (§18.7). Provider is replaceable behind agent runtime.

### Options (planning ranges, Dec 2026 [S] — model names/prices churn monthly, re-check at spike)
| Class | Indicative price $/1M tokens in/out [S] | Data terms [S] | Fit |
|---|---|---|---|
| Small/fast tier (Flash-Lite / Luna / Haiku-class) | ~$0.10–0.25 / $0.40–1.50 | Paid API: no training on API data (Google paid tier; OpenAI no unless opt-in, abuse logs ≤30 days, ZDR by approval; Anthropic no by default) | Routing, intent/entity extraction, menu Q&A — likely 80% of calls |
| Everyday agent tier (Flash / Terra / Sonnet-class) | ~$0.75–2 / $3.75–10 (some intro prices double Jan 2027 [S]) | As above; free tiers may train + human review — **never use free tier with customer data** | Multi-turn ordering, complaint handling, owner summaries |
| Sarvam LLM (India) | Introductory INR pricing to end-2026, 2027 price unpublished [S] | India-hosted story [U — verify DPA/retention] | Telugu/Indic specialisation claim; evaluate on same eval set; price uncertainty |
| Self-hosted open model | GPU/hosting cost, ops burden | Full control | Not v1 (B8 ops); revisit if volume/privacy demands |

**Telugu reality check:** no vendor publishes a trustworthy Telugu restaurant-ordering benchmark [U] — that is exactly why the companion eval set exists. Tokeniser efficiency for Telugu script also varies (cost per utterance differs by provider) — measure tokens/utterance in spike, not just $/1M.

### Recommended first spike
Run companion **20-utterance eval** (`telugu-llm-eval-set.md`) on 2 candidates: one small/fast + one everyday tier (same vendor first, to isolate tier effect), plus Sarvam-class if account approved. Fixed system prompt + fake menu fixture with known prices; score intent/entities/forbidden outcomes per rubric. Also measure latency p50/p95 and cost/order-conversation (assume 6–10 turns [U]).

### Sandbox steps
No-account (do now): eval harness + fixtures + scoring sheet; prompt-injection cases (menu text/feedback asking for margin — tool-scope denial is defence, §18.7); cost-metering design per tenant (H2).
**STOP — owner approval:** (1) creating LLM provider account(s); (2) adding payment method/buying credits (even small); (3) sending any real customer/owner conversation text to a provider (eval uses synthetic data only until DPA/terms accepted); (4) accepting DPA/data-processing terms; (5) zero-data-retention / region-pinning requests (may need enterprise tier).

### Lead time / cost questions / exit / decision
- **Lead time:** account same day; eval 2–3 dev-days; DPA/ZDR negotiation weeks if required [U] — start paper early if pilot customers' data will flow.
- **Cost model questions:** tokens per order conversation in Telugu script vs transliteration; caching (menu/system prompt prefix) discount; per-tenant allowance + graceful fallback to buttons when exhausted (D5/D6); price-change exposure (intro pricing ending); INR billing/GST vs USD card.
- **Exit criteria:** eval pass threshold met (companion file); zero forbidden outcomes (invented price, margin leak) across runs; cost/order and latency measured; fallback behaviour when LLM down = deterministic buttons/text (H2).
- **Decision needed:** provider + tier routing — **before Phase 2 build** (D8); data-terms acceptance — before pilot (D11/H10).

---

## 7. STT / TTS — Telugu voice

**Need (§12.5):** voice-note ordering on WhatsApp/Telegram + voice replies; Telugu + English + code-mix ("rendu chicken biryani, spicy ga, 7 ki delivery"); low confidence → clarify with best guess, never order from unconfirmed guess. Voice needs internet in v1.

### Options
| Option | Telugu | Price [S] | Notes |
|---|---|---|---|
| **Sarvam Saaras (STT) + Bulbul (TTS)** | STT 22 Indian languages incl. Telugu, code-mix, auto language ID; TTS Telugu among 10 Indian languages + Indian English | STT ₹0.49/min pay-as-you-go (₹100 free credits on signup); TTS Bulbul V4 Flash ₹2/1,000 chars, V3 ₹3/1,000 [S, read 8–28 Dec 2026] | India vendor, INR billing; claims trained on 1M+ hours Indian audio [S — vendor claim, unverified]; GST treatment to confirm |
| Google Cloud STT (Chirp family) + TTS | `te-IN` STT (chirp/chirp_2/chirp_3/long/short); TTS `te-IN` Standard + Chirp 3 HD voices | STT ~$0.016/min standard, ~$0.003–0.004/min batch; TTS Standard ~$4/1M chars, Chirp HD ~$30/1M, monthly free allowances [S] | One third-party Telugu benchmark (5 Dec 2026) put Chirp 3 lowest CER 2.8% [S — single benchmark, unverified for our use]; needs GCP billing account; region/endpoint constraints for chirp_3 |
| Azure Speech | `te-IN` STT/TTS [S] | STT ~$1/hr standard, less batch [S] | Strong Indian-language investment claim [U]; another cloud account |
| Whisper-class self/API | Telugu weak in small models (FLEURS WER ~98% small [S]); large-v3 better [U] | Cheap per minute | Not recommended as primary Telugu STT without eval proof |

### STT Telugu sample plan (recording set)
- **Speakers:** 8–12 volunteers: mix of men/women, ages ~20–60, Kavali/Nellore-area Telugu + at least 2 other Telugu dialects, 2 English-dominant code-mixers. Consent recorded; synthetic orders only, no real customer data. **STOP:** recruiting/compensating speakers is owner-approved; recordings are personal data — store access-controlled, delete after eval or keep with consent (D11).
- **Utterances:** the 20 eval utterances (companion file) spoken naturally (not read robotically) + 10 free-form orders. Each speaker: quiet room set + noise set.
- **Noise conditions:** (a) quiet indoor; (b) restaurant/kitchen background (fan, vessels, other voices); (c) street/traffic; (d) WhatsApp voice-note compression (record via WhatsApp to self, export) — this is the real channel, test it as-is; (e) low-end Android mic at arm's length.
- **Measure:** (1) **Intent accuracy** — does downstream extraction get intent + items + qty + slot right (the metric that matters); (2) entity error rate (item/qty/time wrong = order-breaking); (3) WER/CER vs reference transcript (secondary, for provider comparison); (4) latency per voice note; (5) confidence calibration — low-confidence flag must catch the errors (clarify path §12.5).
- **Pass bar [U, owner to confirm]:** ≥90% intent+entities fully correct on quiet set, ≥80% on noise set, zero silent wrong-item orders (errors must surface as clarification), TTS intelligibility: 5 listeners transcribe key numbers (total, time) with ≥95% accuracy.
- **TTS check:** synthesise order summary + total + slot in Telugu (script input) and code-mix; listen for number pronunciation (₹ amounts, times), item names (English dish names in Telugu sentence), speaking rate for elderly listeners.

### Sandbox steps
No-account (do now): recording script + consent form + scoring sheet; audio pipeline (WhatsApp ogg/opus → provider format) against sample files we create ourselves.
**STOP — owner approval:** (1) provider account + credits (Sarvam ₹100 free credits still needs account creation; Google needs billing card); (2) speaker recruitment/compensation; (3) sending recordings to any provider (personal data); (4) voice-cloning of any real person — **not in scope, do not do**.

### Lead time / cost questions / exit / decision
- **Lead time:** account same day; recording set 2–4 days elapsed (people scheduling); eval 1–2 dev-days.
- **Cost model questions:** voice notes per order + avg seconds (30 s note ≈ ₹0.25 Sarvam STT [S-derived]); TTS chars per reply; voice on/off per plan tier (D6: voice Standard+); free-credit burn in eval.
- **Exit criteria:** pass bar above on at least one provider; clarify-on-low-confidence proven; per-order voice cost measured; text fallback when provider down.
- **Decision needed:** STT/TTS provider — **before Phase 2 voice build**; can differ from LLM vendor.

---

## 8. FCM push, geocoding/distance, email

### 8.1 FCM push (Android staff/owner alerts)
- **Options:** FCM (free, no-cost per Firebase pricing [S]) is the only sane Android choice; alternatives (own websocket/Realtime §8.9) complement, not replace — Supabase Realtime nudges foreground app, FCM wakes background/killed app. New-order alert = FCM high-priority data message + in-app sound/vibration + escalation if unaccepted (H9).
- **Spike:** Firebase project → Android app config → token registration per device/role → server send (FCM HTTP v1, service-account secret server-side) → killed-app delivery test on 2–3 real low-end Android phones (OEM battery managers are the real risk [U]) → token refresh/invalid-token cleanup.
- **STOP:** creating Firebase/Google project under owner account; adding service-account key to secrets. No spending (FCM no-cost [S]; Blaze not required for FCM).
- **Lead/cost/exit/decision:** same-day setup, 1–2 dev-days incl. device tests; cost ₹0; exit = new-order push <10 s p95 on test phones incl. app-killed [U target]; decision: none blocking — Phase 1.

### 8.2 Geocoding / distance (delivery radius)
- **Design default (H3):** v1 = **area/zone list + pincode/landmark matching**, radius only where geo exists; ETA = configured ranges. Kavali-class addresses are landmark-based — geocoding a landmark address often lands wrong [U], and a wrong auto-decline loses an order. Provider is therefore **optional in v1**, spike only to inform Phase 2+.
- **Options [S]:** Google Maps Platform India pricing — geocoding/routes 70,000 free events/month/SKU for India-billed accounts, then ~$1.50/1,000 (~₹140); Ola Maps — 100,000 free calls/month/API, then geocoding ₹99/1,000; Mappls (MapmyIndia) — no published rate card, quote/bundles. Caching terms restrict storing Google results [S] — check before designing address cache.
- **Spike (if run):** 30 real-style Kavali addresses (landmark, colony, pincode variants) → geocode → distance vs known road distance → error distribution; decide radius vs zone per branch.
- **STOP:** Google Cloud/Ola account + billing card (free tier still needs billing setup); sending real customer addresses to a geocoder (personal data — use synthetic/landmark-only in spike).
- **Lead/cost/exit/decision:** same day; cost ~₹0 at pilot volume under free caps [S]; exit = error stats + radius/zone recommendation; decision: **Phase 1 zones-only default stands unless spike proves radius safe** (D14).

### 8.3 Email (transactional)
- **Need:** Supabase Auth email fallback/OTP (built-in sender is test-only, ~2/hour [S] — custom SMTP required for production), owner reports/exports, subscription invoices, support. Not customer marketing in v1.
- **Options [S, Dec 2026]:** MSG91 Email — 5,000/mo free, ₹2,000/mo for 100k, INR+GST, bundles with SMS vendor; Zoho ZeptoMail — ₹150/10,000 credits, India vendor; Amazon SES — ~$0.10–0.16/1,000, ap-south-1 available, sandbox-unlock request needed, most wiring; Resend — 3,000/mo free (100/day), $20/mo 50k, simplest DX, USD billing.
- **Recommended first spike:** whichever of MSG91/ZeptoMail matches the SMS vendor decision (one vendor, INR, GST invoice) as Supabase custom SMTP + one export/invoice send; SPF/DKIM/DMARC on sending subdomain (never root domain).
- **STOP:** provider account; DNS changes on plotfarms.com (owner controls domain); sending to real recipients.
- **Lead/cost/exit/decision:** same day + DNS propagation; cost ~₹0–2,000/mo at pilot volume; exit = Auth email delivered to Gmail/Outlook/Yahoo inboxes (not spam), bounce webhook handled; decision: Phase 1, low risk.

---

## 9. Flutter Bluetooth printer spike (BT 80 mm v1)

**Reuse pattern (VegiStore Printer Skill, proven Dec 2026):** direct Bluetooth Classic SPP ESC/POS from the Android app, no RawBT; Printer Skill renders document → ESC/POS bytes, transport only moves bytes (§12.4); KOT is **price-free**, counter bill carries prices/totals; footer/branding per config. Known lessons carried in: permission-denied root cause was code calling `cancelDiscovery()` without declared scan permission — **check declared permissions in code before sending staff to settings**; Nearby-devices permission only, no Location by design; back-to-back second-print garbage and footer-cut were fixed app-side and still need physical retest discipline (power-cycle printer, print twice, check footer).

**Status: UNRUN.** This VM has no Flutter toolchain and no printer/phone hardware. Everything below is a plan for an owner-machine session; no result is claimed.

### Spike scope (one session, owner machine + hardware)
1. **Setup:** Flutter Android spike app (or restaurant app shell) with Printer Skill code ported; Android phone (note model/Android version); 80 mm BT printer (VegiStore-proven PeriPeri BT802-class; note exact model/firmware); paper loaded.
2. **Permission model:** manifest declares `BLUETOOTH_CONNECT` + `BLUETOOTH_SCAN` with `neverForLocation` (Android 12+), legacy `BLUETOOTH`/`BLUETOOTH_ADMIN` capped `maxSdkVersion=30`, **no Location permission**; runtime request only Nearby devices; denied → staff-readable typed error (`PRINTER_UNAVAILABLE`: BT off / permission denied / unpaired / busy, §12.4), order flow never blocks.
3. **Discovery/pairing:** list bonded devices first (fast path), scan only on demand; pair via Android settings if needed; remember device per branch/counter in config; reconnect on app restart without re-scan.
4. **Documents:** (a) KOT — order no, slot/time, items+qty+notes, **zero prices anywhere in bytes** (assert in test); (b) counter bill — items, qty, rate, GST split, total, payment mode, footer; (c) test page; (d) reprint — audited, marked DUPLICATE. Telugu item names: raster-render (image) vs codepage — spike must show which; English-only footer default until Telugu raster proven (M4).
5. **Reliability drills:** print KOT+bill back-to-back ×5; printer power-cycle mid-queue; BT off/on; phone out of range then back; paper-out/cover-open if printer reports status; app killed with queued job → queue survives, no duplicate auto-print on restart; disconnect recovery = auto-reconnect once, then typed error + manual reprint path.
6. **Timing:** accept→KOT printed seconds; bytes/job; failure rate over 20 jobs.

### Owner-machine/hardware steps
**STOP — owner approval / owner presence:** (1) use of owner's PC, phone, and printer; (2) installing Flutter/Android tooling or APK on owner's phone; (3) procuring a second printer model for the supported-matrix (B8: 2–3 physical units) — spending decision; (4) any Play Console / signing-key step (not needed for spike; sideload/debug build only).
Developer prep (no hardware): ESC/POS byte-builder unit tests (KOT price-free assertion, 80 mm = 48-col layout [U verify per model], cut/feed commands), print-queue state machine tests, permission-manifest lint.

### Lead time / cost / exit / decision
- **Lead time:** 1–2 days once hardware+machine session scheduled; scheduling is the lead time. Supported-printer matrix (2nd/3rd model) is a procurement lead time — order early if pilot needs choice (B8/D13).
- **Cost questions:** printer unit cost supplied vs restaurant-owned (D13); paper/consumables; who replaces failed printer at pilot.
- **Exit criteria:** 20/20 jobs print correctly incl. back-to-back and recovery drills; KOT price-free verified in bytes and on paper; permission-denied path shows correct staff message with no Location ask; reprint marked duplicate; results recorded with phone/printer models + photos of prints.
- **Decision needed:** supported printer model list + supply model — **before pilot** (D13); spike session date — Phase 1.

---

## 10. Total owner decisions list

| # | Decision | Needed by | Recommendation in this plan |
|---|---|---|---|
| 1 | Legal entity for DLT + WhatsApp verification + payment (same or different) | Phase 0 wk 1 | One entity if possible; documents must name-match |
| 2 | DLT header (6 chars) — interacts with final name D1 | Phase 0 | Brand-derived, rebrand-proof or accept re-registration |
| 3 | OTP provider (MSG91-class) + buy credits + DLT fee ₹5,900/yr | Phase 0 | Approve STOP gates §2 |
| 4 | WhatsApp direct vs BSP; shared number procurement; reuse existing PlotFarms WABA/numbers or fresh | Phase 0 | Direct Cloud API, fresh shared number |
| 5 | Meta billing payment method + GSTIN | Phase 0 | INR billing for ITC |
| 6 | Payment model A (per-restaurant merchant) vs B (platform split) | Spike Phase 0, decide pre-Phase 3 | A; B likely ineligible (Route turnover gate) |
| 7 | Payment provider + fee bearing (restaurant/customer/subscription) D2 | Pre-Phase 3 | Pilot's existing account if any; fee stated at signup |
| 8 | LLM provider/tier + credits + DPA acceptance; free-tier ban with customer data | Pre-Phase 2 / pre-pilot | Eval first (companion file), paid tier only |
| 9 | STT/TTS provider + speaker recording consent/compensation | Pre-Phase 2 | Sarvam-class first, Google as comparator |
| 10 | Firebase project ownership; email provider + DNS subdomain | Phase 1 | Owner Google account; MSG91/ZeptoMail-class |
| 11 | Geocoding: zones-only v1 confirmation D14 | Phase 1 | Zones/pincode; radius only if spike proves safe |
| 12 | Printer: spike session date, supported models, supply model D13 | Phase 1 / pre-pilot | BT802-class proven; procure 2nd model early |
| 13 | Per-order provider cost allowance in subscription pricing D5/D6 (WhatsApp msgs, OTP, LLM, voice) | Phase 4, data from spikes | Measure in spikes, price after pilot cost data |

## 11. Sources (web research 2026-12-28; re-check before committing)

- DLT/OTP: https://www.itniotech.com/resources/guides/189.html (20 Dec 2026) · https://msg91.com/help/dlt-registration-in-india/dlt-faqs · https://www.aixellabs.in/blog/firebase-otp-pricing-india (28 Dec 2026) · https://startmessaging.com/blog/otp-api-pricing-comparison-india (read 24 Dec 2026) · https://omniosuite.com/tutorials/register-for-dlt-and-get-templates-approved (Nov 2026 refs)
- WhatsApp pricing: https://100xfounder.com/whatsapp-business-api-providers/ (checked 15 Nov 2026) · https://selzix.com/blog/whatsapp-business-api-cost-india (checked 5 Dec 2026) · https://silvanelabs.com/guides/whatsapp-business-api-pricing-india (Nov 2026)
- WhatsApp verification/limits/templates: https://leadpattern.com/guides/whatsapp-api-setup-time (5 Nov 2026) · https://usewhapi.com/help/meta-business-verification/ (20 Oct 2026) · https://thinkaiworks.com/whatsapp-business-api-messaging-limits/ (Meta docs 21 May 2026)
- Payments: https://razorpay.com/blog/razorpay-0-percent-platform-fee-offer-90-days-new-merchants-2026/ · https://www.vedatricks.com/blog/payments/payment-gateway-setup-india/ (22 Sep 2026) · https://www.ureka.dev/repository/razorpay-vs-cashfree-vs-payu-which-gateway-in-2026 · https://versasyncstudios.com/blog/razorpay-vs-cashfree-vs-stripe (Nov 2026)
- Split/Route: https://razorpay.com/docs/payments/route (updated 2026-10-08) · https://paymentsecuritypros.com/razorpay-route-vs-cashfree-easy-split/ (Oct 2026)
- LLM pricing/terms: https://gigabit.agency/compare/gemini-vs-gpt-vs-claude/ (vendor pages 30 Nov–2 Dec 2026) · https://www.jsonhouse.com/posts/llm-api-pricing-2026/ (14 Dec 2026)
- STT/TTS: https://www.sarvam.ai/api-pricing (crawled 28 Dec 2026) · https://www.sarvam.ai/speech-to-text · https://speko.com/blog/best-speech-to-text-telugu-voice-agents (5 Dec 2026) · https://blog.picassoia.com/google-cloud-text-to-speech-telugu-free-tier-voices-limits-and-alternatives (16 Dec 2026)
- FCM/Maps: https://firebase.google.com/pricing · https://developers.google.com/maps/billing-and-pricing/pricing · https://www.aixellabs.in/blog/google-maps-api-price-in-india (28 Dec 2026) · https://mitstech.co/news/geospatial-features-in-indian-apps
- Email: https://mingalmail.com/guides/best-email-api-india (checked 26 Dec 2026) · https://chillysend.com/blog/transactional-email-india (24 Dec 2026)
- Bluetooth permissions: https://pub.dev/documentation/unified_esc_pos_printer/latest/ · https://pub.dev/documentation/flutter_receipt_printer/1.0.0/

*Unverified items are marked [U] inline. No provider was contacted, no account created, and no spike was run in preparing this plan.*
