// Tests for money.mjs — worked examples E1..E8 from docs/money/money-gst-spec.md
// plus edge cases. Run: node --test money.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteCart, refundQuote, extractInclusive, addExclusive, splitTax,
  allocateDiscount, deliveryCharge, roundHalfUpDiv, formatINR,
} from './money.mjs';

const FLAT = { radius_km: 5, free_above_paise: 39900, bands: [{ max_distance_km: 5, charge_paise: 3000 }] };

function throwsCode(fn, code) {
  assert.throws(fn, (err) => err.code === code, `expected error code ${code}`);
}

// --- Worked examples (exact paise, mirrored in the spec) ---

test('E1 inclusive 5%: 2 x Masala Dosa Rs90 takeaway', () => {
  const q = quoteCart({ order_type: 'takeaway', lines: [{ name: 'Masala Dosa', qty: 2, unit_price_paise: 9000, gst_rate_bp: 500 }] });
  assert.equal(q.lines[0].taxable_paise, 17143);
  assert.equal(q.lines[0].tax_paise, 857);
  assert.equal(q.lines[0].cgst_paise, 429); // odd paise to CGST
  assert.equal(q.lines[0].sgst_paise, 428);
  assert.equal(q.grand_total_paise, 18000);
});

test('E2 mixed GST slabs per line', () => {
  const q = quoteCart({
    order_type: 'takeaway',
    lines: [
      { name: 'Veg Meals', qty: 1, unit_price_paise: 13000, gst_rate_bp: 500 },
      { name: 'Packaged drink', qty: 2, unit_price_paise: 4000, gst_rate_bp: 1200 },
    ],
  });
  assert.deepEqual(q.lines.map((l) => [l.taxable_paise, l.tax_paise, l.cgst_paise, l.sgst_paise]),
    [[12381, 619, 310, 309], [7143, 857, 429, 428]]);
  assert.equal(q.taxable_total_paise, 19524);
  assert.equal(q.tax_total_paise, 1476);
  assert.equal(q.cgst_total_paise, 739);
  assert.equal(q.sgst_total_paise, 737);
  assert.equal(q.grand_total_paise, 21000);
});

test('E3 odd-paise extraction and split', () => {
  assert.deepEqual(extractInclusive(105, 500),
    { gross_paise: 105, taxable_paise: 100, tax_paise: 5, gst_rate_bp: 500, cgst_paise: 3, sgst_paise: 2, igst_paise: 0 });
  const odd = extractInclusive(9999, 1800);
  assert.equal(odd.taxable_paise, 8474);
  assert.equal(odd.tax_paise, 1525);
  assert.equal(odd.cgst_paise, 763);
  assert.equal(odd.sgst_paise, 762);
});

test('E4 manager 10% discount drops below free-delivery threshold', () => {
  const q = quoteCart({
    order_type: 'delivery',
    lines: [{ name: 'Chicken Biryani', qty: 2, unit_price_paise: 22000, gst_rate_bp: 500 }],
    discount: { percent_bp: 1000, actor_role: 'manager', reason: 'regular customer' },
    delivery: { distance_km: 3, config: FLAT },
  });
  assert.equal(q.discount.amount_paise, 4400);
  assert.equal(q.merchandise_total_paise, 39600); // below Rs399 free-above
  assert.equal(q.delivery.free_delivery_applied, false);
  assert.equal(q.delivery.total_paise, 3000);
  assert.equal(q.delivery.taxable_paise, 2857);
  assert.equal(q.delivery.cgst_paise, 72);
  assert.equal(q.delivery.sgst_paise, 71);
  assert.equal(q.lines[0].taxable_paise, 37714);
  assert.equal(q.tax_total_paise, 2029);
  assert.equal(q.grand_total_paise, 42600);
});

test('E5 free delivery exactly at threshold', () => {
  const q = quoteCart({
    order_type: 'delivery',
    lines: [{ name: 'Family pack', qty: 1, unit_price_paise: 39900, gst_rate_bp: 500 }],
    delivery: { distance_km: 2, config: FLAT },
  });
  assert.equal(q.delivery.free_delivery_applied, true);
  assert.equal(q.delivery.total_paise, 0);
  assert.equal(q.taxable_total_paise, 38000);
  assert.equal(q.cgst_total_paise, 950);
  assert.equal(q.grand_total_paise, 39900);
});

test('E6 distance-band delivery charge', () => {
  const q = quoteCart({
    order_type: 'delivery', minimum_order_paise: 14900,
    lines: [{ name: 'Veg Meals', qty: 2, unit_price_paise: 13000, gst_rate_bp: 500 }],
    delivery: {
      distance_km: 4.2,
      config: { radius_km: 5, free_above_paise: 39900, bands: [{ max_distance_km: 2, charge_paise: 2000 }, { max_distance_km: 5, charge_paise: 4000 }] },
    },
  });
  assert.equal(q.delivery.total_paise, 4000);
  assert.equal(q.delivery.taxable_paise, 3810);
  assert.equal(q.grand_total_paise, 30000);
});

test('E7 GST-exclusive pricing (config option)', () => {
  const q = quoteCart({
    order_type: 'takeaway', gst: { prices_include_tax: false },
    lines: [{ name: 'Veg Meals', qty: 1, unit_price_paise: 13000, gst_rate_bp: 500 }],
  });
  assert.equal(q.lines[0].taxable_paise, 13000);
  assert.equal(q.lines[0].tax_paise, 650);
  assert.equal(q.grand_total_paise, 13650);
});

test('E8 GST disabled: no tax lines, delivery untaxed', () => {
  const q = quoteCart({
    order_type: 'delivery', gst: { enabled: false },
    lines: [{ name: 'Idli', qty: 1, unit_price_paise: 6000, gst_rate_bp: 500 }],
    delivery: { distance_km: 1, config: { free_above_paise: null, bands: [{ max_distance_km: 5, charge_paise: 3000 }] } },
  });
  assert.equal(q.tax_total_paise, 0);
  assert.equal(q.lines[0].gst_rate_bp, 0);
  assert.equal(q.grand_total_paise, 9000);
});

test('E9 partial then full refund with credit-note amounts sum to paid', () => {
  const snap = quoteCart({
    order_type: 'delivery',
    lines: [{ name: 'Chicken Biryani', qty: 3, unit_price_paise: 22000, gst_rate_bp: 500 }],
    delivery: { distance_km: 3, config: { radius_km: 5, free_above_paise: 99900, bands: [{ max_distance_km: 5, charge_paise: 3000 }] } },
  });
  assert.equal(snap.grand_total_paise, 69000);
  const r1 = refundQuote(snap, [{ line_index: 0, qty: 1 }], { amount_paid_paise: 69000 });
  assert.equal(r1.refund_total_paise, 22000);
  assert.equal(r1.taxable_total_paise, 20952);
  assert.equal(r1.tax_total_paise, 1048);
  assert.equal(r1.delivery, null); // delivered order: delivery not refunded
  const r2 = refundQuote(snap, { full: true }, {
    refund_delivery: true, amount_paid_paise: 69000,
    already_refunded: { total_paise: r1.refund_total_paise, lines: r1.lines },
  });
  assert.equal(r2.refund_total_paise, 47000);
  assert.equal(r2.taxable_total_paise, 44762);
  assert.equal(r2.cgst_total_paise, 1120);
  assert.equal(r2.sgst_total_paise, 1118);
  assert.equal(r1.refund_total_paise + r2.refund_total_paise, snap.grand_total_paise);
  assert.equal(r1.taxable_total_paise + r2.taxable_total_paise, snap.taxable_total_paise);
  assert.equal(r1.tax_total_paise + r2.tax_total_paise, snap.tax_total_paise);
});

// --- Edge cases ---

test('1 paise line: tax rounds to zero, total preserved', () => {
  const e = extractInclusive(1, 500);
  assert.deepEqual([e.taxable_paise, e.tax_paise, e.cgst_paise, e.sgst_paise], [1, 0, 0, 0]);
  const q = quoteCart({ order_type: 'takeaway', lines: [{ qty: 1, unit_price_paise: 1, gst_rate_bp: 500 }] });
  assert.equal(q.grand_total_paise, 1);
});

test('half-up exactly at .5 rounds up; below rounds down', () => {
  assert.equal(roundHalfUpDiv(5, 10), 1);
  assert.equal(roundHalfUpDiv(15, 10), 2);
  assert.equal(roundHalfUpDiv(14, 10), 1);
  assert.equal(roundHalfUpDiv(25, 10), 3);
  // exclusive: taxable 1050 @5% = 52.5 -> 53, split 27/26
  const ex = addExclusive(1050, 500);
  assert.equal(ex.tax_paise, 53);
  assert.deepEqual([ex.cgst_paise, ex.sgst_paise], [27, 26]);
});

test('splitTax odd/even/inter-state', () => {
  assert.deepEqual(splitTax(1), { cgst_paise: 1, sgst_paise: 0, igst_paise: 0 });
  assert.deepEqual(splitTax(2), { cgst_paise: 1, sgst_paise: 1, igst_paise: 0 });
  assert.deepEqual(splitTax(101, 'inter_state'), { cgst_paise: 0, sgst_paise: 0, igst_paise: 101 });
});

test('taxable + tax === gross for every gross 0..2000 at common slabs', () => {
  for (const rate of [0, 500, 1200, 1800, 2800]) {
    for (let gross = 0; gross <= 2000; gross++) {
      const e = extractInclusive(gross, rate);
      assert.equal(e.taxable_paise + e.tax_paise, gross);
      assert.equal(e.cgst_paise + e.sgst_paise, e.tax_paise);
      assert.ok(e.cgst_paise - e.sgst_paise === 0 || e.cgst_paise - e.sgst_paise === 1);
    }
  }
});

test('discount allocation: largest remainder sums exactly', () => {
  assert.deepEqual(allocateDiscount([100, 100, 100], 100), [34, 33, 33]); // tie -> earlier line
  assert.deepEqual(allocateDiscount([6000, 9000], 1000), [400, 600]);
  assert.deepEqual(allocateDiscount([1, 9999], 5000), [1, 4999]); // tiny line capped at itself... 0.5 rounds via remainder
  assert.deepEqual(allocateDiscount([5000], 5000), [5000]); // 100% discount
  assert.deepEqual(allocateDiscount([5000, 5000], 0), [0, 0]);
});

test('discount guards: exceeds subtotal, role, cap, reason', () => {
  const lines = [{ qty: 1, unit_price_paise: 10000, gst_rate_bp: 500 }];
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines, discount: { amount_paise: 10001, actor_role: 'owner', reason: 'x' } }),
    'DISCOUNT_EXCEEDS_SUBTOTAL');
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines, discount: { percent_bp: 500, actor_role: 'cashier', reason: 'x' } }),
    'FORBIDDEN_SCOPE');
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines, discount: { percent_bp: 1500, actor_role: 'manager', reason: 'x' } }),
    'DISCOUNT_CAP_EXCEEDED'); // manager default cap 10%
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines, discount: { percent_bp: 500, actor_role: 'manager' } }),
    'VALIDATION_ERROR'); // reason mandatory
  // owner may discount 100%; grand total zero, tax zero
  const free = quoteCart({ order_type: 'takeaway', lines, discount: { percent_bp: 10000, actor_role: 'owner', reason: 'complimentary' } });
  assert.equal(free.grand_total_paise, 0);
  assert.equal(free.tax_total_paise, 0);
});

test('free-delivery threshold: one paise below is charged', () => {
  const below = deliveryCharge({ distance_km: 1, merchandise_paise: 39899, config: FLAT });
  assert.equal(below.charge_paise, 3000);
  assert.equal(below.free_delivery_applied, false);
  const at = deliveryCharge({ distance_km: 1, merchandise_paise: 39900, config: FLAT });
  assert.equal(at.charge_paise, 0);
});

test('delivery band boundary and outside area', () => {
  const cfg = { radius_km: 5, free_above_paise: null, bands: [{ max_distance_km: 2, charge_paise: 2000 }, { max_distance_km: 5, charge_paise: 4000 }] };
  assert.equal(deliveryCharge({ distance_km: 2, merchandise_paise: 100, config: cfg }).charge_paise, 2000);
  assert.equal(deliveryCharge({ distance_km: 2.01, merchandise_paise: 100, config: cfg }).charge_paise, 4000);
  assert.equal(deliveryCharge({ distance_km: 5, merchandise_paise: 100, config: cfg }).charge_paise, 4000);
  throwsCode(() => deliveryCharge({ distance_km: 5.01, merchandise_paise: 100, config: cfg }), 'OUTSIDE_DELIVERY_AREA');
});

test('minimum order: exactly at passes, one paise below fails', () => {
  const lines = [{ qty: 1, unit_price_paise: 14900, gst_rate_bp: 500 }];
  assert.equal(quoteCart({ order_type: 'takeaway', minimum_order_paise: 14900, lines }).grand_total_paise, 14900);
  throwsCode(() => quoteCart({ order_type: 'takeaway', minimum_order_paise: 14901, lines }), 'MIN_ORDER_NOT_MET');
});

test('refund guards: qty beyond line, beyond amount paid, double delivery', () => {
  const snap = quoteCart({
    order_type: 'delivery',
    lines: [{ qty: 2, unit_price_paise: 10000, gst_rate_bp: 500 }],
    delivery: { distance_km: 1, config: { free_above_paise: null, bands: [{ max_distance_km: 5, charge_paise: 3000 }] } },
  });
  throwsCode(() => refundQuote(snap, [{ line_index: 0, qty: 3 }], { amount_paid_paise: 23000 }), 'REFUND_EXCEEDS_LINE');
  throwsCode(() => refundQuote(snap, { full: true }, { refund_delivery: true, amount_paid_paise: 20000 }), 'REFUND_EXCEEDS_PAID');
  throwsCode(() => refundQuote(snap, [{ line_index: 0, qty: 1 }], {
    refund_delivery: true, amount_paid_paise: 23000,
    already_refunded: { total_paise: 3000, lines: [], delivery_refunded: true },
  }), 'REFUND_EXCEEDS_PAID');
});

test('refund proration 1+1+1 of an odd-paise line returns exact total', () => {
  const snap = quoteCart({ order_type: 'takeaway', lines: [{ qty: 3, unit_price_paise: 3333, gst_rate_bp: 500 }] });
  assert.equal(snap.grand_total_paise, 9999);
  let already = { total_paise: 0, lines: [] };
  let refunded = 0; let taxable = 0; let tax = 0;
  for (let i = 0; i < 3; i++) {
    const r = refundQuote(snap, [{ line_index: 0, qty: 1 }], { amount_paid_paise: 9999, already_refunded: already });
    refunded += r.refund_total_paise; taxable += r.taxable_total_paise; tax += r.tax_total_paise;
    already = { total_paise: refunded, lines: [...already.lines, ...r.lines] };
  }
  assert.equal(refunded, 9999);
  assert.equal(taxable, snap.taxable_total_paise);
  assert.equal(tax, snap.tax_total_paise);
});

test('invalid inputs rejected, never float paise', () => {
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines: [{ qty: 1, unit_price_paise: 99.5, gst_rate_bp: 500 }] }), 'VALIDATION_ERROR');
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines: [{ qty: 0, unit_price_paise: 100, gst_rate_bp: 500 }] }), 'VALIDATION_ERROR');
  throwsCode(() => quoteCart({ order_type: 'takeaway', lines: [] }), 'VALIDATION_ERROR');
  throwsCode(() => extractInclusive(-1, 500), 'VALIDATION_ERROR');
  throwsCode(() => extractInclusive(100, 10001), 'VALIDATION_ERROR');
});

test('formatINR Indian grouping', () => {
  assert.equal(formatINR(12345678), '₹1,23,456.78');
  assert.equal(formatINR(5), '₹0.05');
  assert.equal(formatINR(39900), '₹399.00');
});

test('exclusive mode: discount on gross basis, totals consistent', () => {
  // 1 x Rs130 taxable @5% exclusive: gross 13650. Manager 10% discount is
  // 10% of gross (1365), discounted gross 12285, taxable 11700, tax 585.
  const q = quoteCart({
    order_type: 'takeaway', gst: { prices_include_tax: false },
    lines: [{ name: 'Veg Meals', qty: 1, unit_price_paise: 13000, gst_rate_bp: 500 }],
    discount: { percent_bp: 1000, actor_role: 'manager', reason: 'regular' },
  });
  assert.equal(q.subtotal_before_discount_paise, 13650);
  assert.equal(q.discount.amount_paise, 1365);
  assert.equal(q.merchandise_total_paise, 12285);
  assert.equal(q.subtotal_before_discount_paise - q.discount.amount_paise,
    q.merchandise_total_paise);
  assert.equal(q.lines[0].line_gross_before_discount_paise, 13650);
  assert.equal(q.lines[0].line_gross_before_discount_paise - q.lines[0].discount_paise,
    q.lines[0].line_total_paise);
  assert.equal(q.lines[0].taxable_paise, 11700);
  assert.equal(q.lines[0].tax_paise, 585);
  assert.equal(q.grand_total_paise, 12285);
  // Amount discount is also gross: Rs6.50 off -> total 13000 exactly.
  const q2 = quoteCart({
    order_type: 'takeaway', gst: { prices_include_tax: false },
    lines: [{ qty: 1, unit_price_paise: 13000, gst_rate_bp: 500 }],
    discount: { amount_paise: 650, actor_role: 'owner', reason: 'offer' },
  });
  assert.equal(q2.grand_total_paise, 13000);
  assert.equal(q2.lines[0].taxable_paise + q2.lines[0].tax_paise, 13000);
  // Undiscounted exclusive line keeps taxable = basis exactly.
  const q3 = quoteCart({
    order_type: 'takeaway', gst: { prices_include_tax: false },
    lines: [{ qty: 1, unit_price_paise: 1050, gst_rate_bp: 500 }],
  });
  assert.equal(q3.lines[0].taxable_paise, 1050);
  assert.equal(q3.lines[0].tax_paise, 53);
  assert.equal(q3.grand_total_paise, 1103);
});

test('refundQuote merges duplicate line_index entries', () => {
  const snap = quoteCart({
    order_type: 'takeaway',
    lines: [{ qty: 3, unit_price_paise: 10000, gst_rate_bp: 500 }],
  });
  const dup = refundQuote(snap, [{ line_index: 0, qty: 1 }, { line_index: 0, qty: 1 }],
    { amount_paid_paise: 30000 });
  const single = refundQuote(snap, [{ line_index: 0, qty: 2 }],
    { amount_paid_paise: 30000 });
  assert.equal(dup.lines.length, 1);
  assert.equal(dup.refund_total_paise, single.refund_total_paise);
  assert.equal(dup.refund_total_paise, 20000);
  assert.equal(dup.taxable_total_paise, single.taxable_total_paise);
  throwsCode(() => refundQuote(snap,
    [{ line_index: 0, qty: 2 }, { line_index: 0, qty: 2 }],
    { amount_paid_paise: 30000 }), 'REFUND_EXCEEDS_LINE');
});

test('credit_note_required only when invoice was issued', () => {
  const snap = quoteCart({
    order_type: 'takeaway',
    lines: [{ qty: 1, unit_price_paise: 10000, gst_rate_bp: 500 }],
  });
  const preInvoice = refundQuote(snap, { full: true },
    { amount_paid_paise: 10000, invoice_issued: false });
  assert.equal(preInvoice.credit_note_required, false);
  const postInvoice = refundQuote(snap, { full: true },
    { amount_paid_paise: 10000, invoice_issued: true });
  assert.equal(postInvoice.credit_note_required, true);
  const unspecified = refundQuote(snap, { full: true }, { amount_paid_paise: 10000 });
  assert.equal(unspecified.credit_note_required, false);
});

// The staff app prices orders itself while it has no internet
// (apps/android/lib/offline/money.dart). Both sides must agree with this file.
test('money-vectors.json, shared with the Android app, matches quoteCart', async () => {
  const { readFile } = await import('node:fs/promises');
  const cases = JSON.parse(await readFile(new URL('./money-vectors.json', import.meta.url), 'utf8'));
  assert.ok(cases.length >= 50);
  for (const { input, expected } of cases) {
    let got;
    try { got = quoteCart(input); } catch (err) { got = { error: err.code }; }
    assert.deepEqual(JSON.parse(JSON.stringify(got)), expected);
  }
});
