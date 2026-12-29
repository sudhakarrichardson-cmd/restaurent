# Money & GST Specification — PlotFarms-Restaurent (Phase 0)

Status: Phase 0 contract, v1. Closes design §18.4 **B4** (money/GST half) and the
money parts of **B5**. Source design: `PlotFarms-Restaurent-Design.md` §2.2.7,
§4.2, §11.1, §14.4, §14.6, §18.11.
Reference implementation: `packages/contracts/money.mjs`
(tests: `packages/contracts/money.test.mjs`, `node --test money.test.mjs`).

> **Not tax advice.** Items marked **[CA check]** need a chartered accountant's
> confirmation before the first real GST bill. The arithmetic below is exact
> regardless; the open items are about which rate/head/document the law wants.

## 1. Locked defaults (owner-approved 2026-12-28)

| Topic | Default |
|---|---|
| Money unit | Integer **paise** everywhere (₹1 = 100 paise). No floats, ever. |
| GST pricing | Menu prices are **GST-inclusive** by default (`prices_include_tax: true`); exclusive is a per-tenant config option. |
| Rounding | **Per line, half-up** to the paise. Invoice total = sum of lines, never re-rounded. |
| Tax heads | **CGST + SGST** (intra-state) by default; IGST only if supply is inter-state. |
| GSTIN | **Per branch** (each branch bills under its own GSTIN/registration). |
| Refund document | **Credit note** against the original invoice for every post-invoice refund. |
| Slots | 30 min slots, advance 3 days, cut-off 60 min, capacity 20 orders/slot, kitchen lead 30 min, accept-at-booking, **price-at-booking honoured**. |
| Delivery charge | Flat charge + free-above threshold + distance bands (all configurable). |
| Idempotency | Retention **≥ 90 days** + in-flight lock (see contracts README). |
| Customer auth | Browse as guest; **OTP required to place an order**. |

## 2. Representation rules

1. Every amount in DB, MCP payloads, snapshots and reports is an integer number
   of paise, field-named `*_paise`. Currency is `INR` in v1 (`currency` field
   present for the later US launch).
2. GST rates are integer **basis points**: `500` = 5.00%, `1200` = 12%.
   Field name `gst_rate_bp`. This avoids float rates like `0.05`.
3. Quantities are positive integers in v1 (no fractional qty).
4. Display formatting (₹, Indian grouping `₹1,23,456.78`) happens only at the
   surface; it never feeds back into arithmetic.
5. No round-off-to-rupee on the bill by default: the customer pays the exact
   paise total (UPI/card exact; cash exact change). A `cash_rounding` config
   may be added later; it must be a visible bill line if ever enabled.
6. Amounts must fit in a safe integer; the implementation rejects non-integer
   or negative paise with `VALIDATION_ERROR` instead of silently coercing.

## 3. GST extraction (inclusive) and addition (exclusive)

### 3.1 Inclusive (default)

For a line whose discounted gross (what the customer pays for that line) is `G`
paise at rate `r` basis points:

```
taxable = round_half_up( G × 10000 / (10000 + r) )
tax     = G − taxable
```

The **taxable value is the authoritative rounded number**; tax is the
remainder. Rounding both independently can make `taxable + tax ≠ G` by one
paise (when both exact values end in .5); the remainder rule guarantees
`taxable + tax = G` on every line, and therefore on the invoice.

### 3.2 Exclusive (config option)

```
tax   = round_half_up( taxable × r / 10000 )
gross = taxable + tax
```

Customer-facing amounts stay on the **gross basis in both modes**:
subtotal, discount (amount and percent caps), merchandise total,
minimum-order and free-delivery thresholds are gross, so
`subtotal_before_discount − discount = merchandise_total` and per line
`line_gross_before_discount − line discount = line_total`. An
undiscounted exclusive line keeps taxable = qty × unit price exactly; a
discounted line derives taxable by extracting from the discounted gross
(remainder tax, §3.1), because a discount shown on the invoice reduces
the taxable value.

### 3.3 CGST/SGST split and the odd-paise rule

Intra-state: `CGST = ceil(tax / 2)`, `SGST = tax − CGST`. **The odd paise
always goes to CGST** (locked, deterministic — same input, same bill, forever).
Inter-state: `IGST = tax`, CGST = SGST = 0.

Place of supply default: the branch's state (restaurant service consumed where
supplied). A delivery address in another state does **not** flip the bill to
IGST in v1 defaults. **[CA check: place-of-supply for delivered food across a
state border; most Kavali-area branches will never hit this, but the config
must not silently do the wrong thing.]**

### 3.4 Rate slabs, HSN/SAC, composition

- Rate is configured **per menu item/category** (`gst_rate_bp` on the item,
  snapshot on the order line). Default restaurant rate in examples: 500 (5%).
  Packaged goods may carry their own slab. **[CA check: correct slab per item
  type — restaurant service vs packaged goods vs sweets etc.; whether the
  5%-without-ITC restaurant rate applies to this tenant.]**
- Each item carries `hsn_sac` (snapshot on line; printed if configured).
  **[CA check: SAC for restaurant service (commonly 9963) and HSN for packaged
  items; e-invoice/QR applicability by turnover.]**
- `gst.enabled: false` → no tax lines anywhere; bill is a plain bill.
- Composition-scheme tenants: `gst.scheme: "composition"` → no tax collected
  from customer, no CGST/SGST breakup, document titled "Bill of Supply",
  GSTIN still printed. Arithmetic = GST-off path. **[CA check: composition
  eligibility/rate and bill wording.]**

### 3.5 GSTIN per branch, invoice series

- `branches[].gst.gstin` in config; a branch with GST enabled and no GSTIN is
  rejected at config save (design §4.2 schema notes).
- Tax invoice number: unique series **per branch per financial year**, e.g.
  `BR1/26-27/000123` (format configurable, ≤16 chars, GST-rule compliant).
  Credit notes have their own series per branch/FY, e.g. `BR1/26-27/CN0007`.
  **[CA check: series format, FY reset, and whether invoice must be issued at
  acceptance vs delivery/payment — see §7.]**
- The order snapshot stores: branch GSTIN, invoice number, per-line
  name/qty/unit price/rate/HSN-SAC/taxable/CGST/SGST/IGST/discount, delivery
  charge breakup, totals. Later menu/config changes never rewrite it (§13.6.4).

## 4. Order of calculation (single path: `quoteCart`)

`cart_quote` and `order_place` run the **same** calculation; `order_place`
re-runs it server-side from menu truth and snapshots the result. Client-sent
prices/totals are never trusted (design R5).

1. Line gross = `qty × unit_price_paise` (inclusive gross, or taxable in
   exclusive mode).
2. **Discount** (§5) computed on the merchandise subtotal and allocated per
   line; discounted line amount = gross − allocated discount.
3. Per-line GST on the discounted amount (§3). **Discount before GST**: a
   discount shown on the invoice reduces taxable value. **[CA check: discount
   known at time of supply vs post-supply discount treatment.]**
4. Minimum-order check: post-discount merchandise gross (incl. GST, excl.
   delivery) ≥ `minimum_order_paise`, else `MIN_ORDER_NOT_MET`. Exactly at
   the minimum passes.
5. **Delivery charge** (§6) as its own GST line.
6. Totals = sums of lines (+ delivery line). No invoice-level rounding.

## 5. Discounts

v1 has no coupons/loyalty (later module); the only discount source is a manual
owner/manager discount. Rules:

| Rule | Default |
|---|---|
| Who | `owner` or `manager` only. Cashier/chef/delivery/customer/agent-without-owner-confirmation: `FORBIDDEN_SCOPE`. |
| Cap | Manager ≤ **10%** of merchandise subtotal (`discount_policy.manager_max_percent_bp: 1000`), optional absolute cap `manager_max_paise`. Owner ≤ 100%. Over cap → `DISCOUNT_CAP_EXCEEDED` (rejected, never silently clamped). |
| Guard | Discount > subtotal → `DISCOUNT_EXCEEDS_SUBTOTAL`. Discount never makes a line negative. |
| Reason | Mandatory free-text reason; discount + actor + reason + before/after totals are audit-logged and snapshotted. |
| Form | Exactly one of `amount_paise` or `percent_bp`; percent converts with half-up on the subtotal. |
| Allocation | Pro-rata by line gross, **largest-remainder** method, ties by line order — allocations sum to the discount exactly and are reproducible from the snapshot. |
| Delivery | Discount does **not** apply to the delivery charge. |
| Thresholds | Free-delivery and minimum-order thresholds are evaluated **after** discount (E4 below shows a discount pushing an order below free-delivery). This is deliberate and must be shown in the quote UI ("add ₹X more for free delivery" uses post-discount merchandise). |

## 6. Delivery charge

Config per branch (locked model: flat + free-above + distance band):

```jsonc
"delivery": {
  "radius_km": 5,
  "minimum_order_paise": 14900,
  "free_above_paise": 39900,          // null = never free
  "bands": [                           // flat charge = a single band
    { "max_distance_km": 2, "charge_paise": 2000 },
    { "max_distance_km": 5, "charge_paise": 4000 }
  ]
}
```

- Band = first band with `distance_km ≤ max_distance_km` (boundary belongs to
  the cheaper band). Distance beyond `radius_km` → `OUTSIDE_DELIVERY_AREA`
  before placement, with pickup offered.
- **Free-above**: post-discount merchandise gross ≥ `free_above_paise` →
  charge 0. Exactly at the threshold is free; one paise below is charged.
- **Tax treatment**: the delivery charge is a separate bill line taxed at
  `gst.delivery_rate_bp` (default 500 = 5%), inclusive/exclusive following the
  tenant pricing model, split CGST/SGST by the same odd-paise rule. A free
  delivery line is 0/0/0 and may be shown as "Delivery FREE".
  **[CA check: delivery by own staff as part of composite supply of restaurant
  service (same rate as food) vs separate supply; rate if food slab differs
  per item.]**
- Distance source (geocoding/manual area) is a provider decision (B7); the
  charge function takes `distance_km` as an input and is provider-agnostic.
  The quoted charge is snapshotted; it does not change if the rider takes a
  longer route.

## 7. Refunds and credit notes

1. **Snapshot truth**: refund amounts are computed from the order snapshot
   (original prices/rates), never from today's menu or config.
2. **Ceiling**: cumulative refunds for an order ≤ amount actually paid
   (`REFUND_EXCEEDS_PAID`). Refund qty per line ≤ ordered qty
   (`REFUND_EXCEEDS_LINE`).
3. **Partial line refund** (e.g. 1 of 3 biryanis): prorated with **cumulative
   rounding** — refunding 1+1+1 of an odd-paise line returns the exact line
   total, taxable and tax in total; each credit note's tax is the remainder
   `gross − taxable`, split by the odd-paise rule. Duplicate `line_index`
   entries in one refund request are merged (quantities summed) before
   proration. `credit_note_required` in the refund quote is true only
   when the caller states an invoice was issued (point 5 vs 6).
4. **Delivery charge on refund**: refunded only when the order was not
   delivered (cancel/reject before dispatch, restaurant fault, full refund of
   an undelivered order). A partial item refund on a delivered order does not
   refund delivery. Owner may override with reason (audited); the override is
   an explicit `refund_delivery: true`, never implicit.
5. **Credit note**: every refund after a tax invoice was issued creates a
   credit note (own series per branch/FY) referencing the original invoice
   number/date, branch GSTIN, customer (if B2B GSTIN captured), reason, and
   the reversed taxable/CGST/SGST/IGST per line. GST return adjustment follows
   the credit note. **[CA check: credit-note timing vs provider settlement,
   B2C reporting, and time limit for GST adjustment.]**
6. **Before invoice**: if the order is rejected/cancelled before acceptance
   (no invoice issued yet), prepaid money is refunded in full with no credit
   note. Invoice is issued at **acceptance** in v1 defaults (scheduled orders:
   at advance acceptance). **[CA check: time-of-supply/invoice timing for
   prepaid scheduled orders.]**
7. **COD/unpaid**: nothing to refund; cancellation zeroes the collect amount.
   If cash was collected and then refunded at counter, it is recorded as a
   manual refund with reason (owner/manager) + credit note if invoiced.
8. Approval: after kitchen start, refund needs owner approval (design L15);
   amount/method per §14.4. Refund goes to the original payment method by
   default. Payment-state interaction is in the state-machines doc.

## 8. Scheduled orders: price-at-booking honoured

- Quote and placement snapshot prices, GST rates, delivery charge and discount
  at booking time. If the menu price or GST rate changes before the slot, the
  scheduled order **keeps its snapshot** — the customer pays the booked total.
- **Reschedule keeps the original snapshot prices too** (locked default;
  this supersedes the design §14.6 assumption that reschedule re-prices with
  notice). Only slot capacity/session validity is re-checked.
- Quote expiry: a `cart_quote` is valid 10 minutes (`quote_expires_at`).
  `order_place` with an expired quote, or where server prices changed since
  the quote, fails with `PRICE_CHANGED` and returns a fresh quote — it never
  silently charges a different total. A placed order's total never changes.
- Slot defaults: 30-min slots, book up to 3 days ahead, cut-off 60 min before
  slot start, capacity **20 orders per slot** (orders, not items — B5),
  kitchen release lead 30 min (`prep_start = slot_start − 30 min`),
  accept-at-booking (staff/auto acceptance happens at booking, kitchen
  release later). All configurable per branch; see config schema.

## 9. Worked examples (exact paise; asserted in `money.test.mjs`)

All examples: GST-inclusive, intra-state, 5% food rate unless stated.
"Taxable / Tax (CGST+SGST)" in paise.

| # | Scenario | Lines (gross) | Taxable | Tax (CGST+SGST) | Delivery | Grand total |
|---|---|---|---|---|---|---|
| E1 | 2 × Masala Dosa ₹90, takeaway | 18000 | 17143 | 857 (429+428) | — | **18000** (₹180.00) |
| E2 | Veg Meals ₹130 @5% + 2 × packaged drink ₹40 @12% | 13000 + 8000 | 12381 + 7143 = 19524 | 619 (310+309) + 857 (429+428) = 1476 | — | **21000** |
| E3 | Odd paise: gross 105 @5%; gross 9999 @18% | 105 / 9999 | 100 / 8474 | 5 (3+2) / 1525 (763+762) | — | 105 / 9999 |
| E4 | 2 × Chicken Biryani ₹220, manager 10% discount, delivery flat ₹30 free-above ₹399, 3 km | 44000 − 4400 = 39600 | 37714 | 1886 (943+943) | 3000 (taxable 2857, tax 143 = 72+71) — **charged**, because post-discount 39600 < 39900 | **42600** (₹426.00); invoice tax total 2029 (1015+1014) |
| E5 | Family pack ₹399 exactly at free-above threshold | 39900 | 38000 | 1900 (950+950) | 0 (free) | **39900** |
| E6 | 2 × Veg Meals ₹130, bands ≤2 km ₹20 / ≤5 km ₹40, distance 4.2 km, min order ₹149 | 26000 | 24762 | 1238 (619+619) | 4000 (taxable 3810, tax 190 = 95+95) | **30000** |
| E7 | Exclusive pricing: Veg Meals taxable ₹130 @5% | taxable 13000 | 13000 | 650 (325+325) | — | **13650** |
| E8 | GST disabled: Idli ₹60 + delivery ₹30 | 6000 | 6000 (no tax lines) | 0 | 3000 untaxed | **9000** |
| E9 | Refund: 3 × Biryani ₹220 + delivery ₹30 = 69000 paid. Partial refund 1 biryani (delivered) → 22000 (taxable 20952, tax 1048 = 524+524, delivery not refunded). Then remainder + delivery → 47000 (taxable 44762, tax 2238 = 1120+1118). | 66000 + 3000 | 65714 | 3286 (1644+1642) | 3000 | 69000; refunds sum to 69000, taxable/tax reverse exactly |

Edge cases also asserted in tests: 1-paise line (taxable 1, tax 0);
half-up at exactly .5; `taxable + tax = gross` and CGST−SGST ∈ {0,1} for all
gross 0–2000 at 0/5/12/18/28%; discount allocation largest-remainder
(`[100,100,100]` discount 100 → `[34,33,33]`); discount guards (exceeds
subtotal / cashier role / manager cap / missing reason); free-delivery one
paise below threshold; band boundary at exactly 2 km and radius edge;
minimum order exactly at / one paise below; refund guards (qty, paid ceiling,
double delivery refund); 1+1+1 proration of a 9999-paise line.

## 10. What this spec does not decide (open items)

1. **[CA check]** GST slab per item type; restaurant-service rate & ITC position.
2. **[CA check]** HSN/SAC codes; e-invoice/e-way applicability; invoice timing
   for prepaid/scheduled; credit-note GST adjustment timing and limits.
3. **[CA check]** Delivery-charge tax character (composite vs separate supply)
   and rate when items have mixed slabs.
4. **[CA check]** Composition scheme wording/eligibility; place-of-supply for
   cross-border delivery; B2B customer GSTIN capture on bill.
5. Provider choice for distance/geocoding (B7) — charge maths is ready either way.
6. Cancellation charge (design §14.4 assumption): v1 default **none**; if a
   tenant enables one later it needs its own GST treatment + pre-placement
   disclosure. Not in the slice.
7. Tips/service charge: not in v1. If added, they are separate bill lines with
   their own tax treatment — never folded into line prices.
