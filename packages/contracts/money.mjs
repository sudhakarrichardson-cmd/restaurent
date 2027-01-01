// PlotFarms-Restaurent — money / GST arithmetic (Phase 0, contract v1).
// Spec: docs/money/money-gst-spec.md
// Rules: integer paise only; GST-inclusive prices by default; per-line
// half-up rounding; CGST+SGST intra-state (odd paise to CGST);
// discounts before GST, allocated per line by largest remainder.
// No dependencies. All amounts are integer paise (1 rupee = 100 paise).
// GST rates are integer basis points (500 = 5.00%).

export class MoneyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new MoneyError(code, message);
}

export function assertPaise(value, field) {
  if (!Number.isSafeInteger(value)) {
    fail('VALIDATION_ERROR', `${field} must be an integer number of paise, got ${value}`);
  }
  return value;
}

function assertNonNegativePaise(value, field) {
  assertPaise(value, field);
  if (value < 0) fail('VALIDATION_ERROR', `${field} must be >= 0, got ${value}`);
  return value;
}

function assertRateBp(rateBp, field = 'gst_rate_bp') {
  if (!Number.isSafeInteger(rateBp) || rateBp < 0 || rateBp > 10000) {
    fail('VALIDATION_ERROR', `${field} must be an integer 0..10000 basis points, got ${rateBp}`);
  }
  return rateBp;
}

/**
 * Exact round-half-up of numerator/denominator for non-negative integers.
 * BigInt internally so large bills never lose paise to float rounding.
 * Half-up: a discarded fraction of exactly 0.5 rounds away from zero
 * (amounts here are never negative).
 */
export function roundHalfUpDiv(numerator, denominator) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    fail('VALIDATION_ERROR', `roundHalfUpDiv needs safe integers and denominator > 0, got ${numerator}/${denominator}`);
  }
  if (numerator < 0) fail('VALIDATION_ERROR', 'roundHalfUpDiv is defined for non-negative amounts only');
  const n = BigInt(numerator);
  const d = BigInt(denominator);
  // floor((2n + d) / 2d) == round-half-up(n/d) for n,d >= 0
  return Number((2n * n + d) / (2n * d));
}

/**
 * Split a GST amount into CGST/SGST (intra-state) or IGST (inter-state).
 * Odd-paise rule (locked): CGST gets the extra paise, SGST gets the rest,
 * so cgst + sgst === tax always.
 */
export function splitTax(taxPaise, supplyType = 'intra_state') {
  assertNonNegativePaise(taxPaise, 'tax_paise');
  if (supplyType === 'inter_state') {
    return { cgst_paise: 0, sgst_paise: 0, igst_paise: taxPaise };
  }
  if (supplyType !== 'intra_state') {
    fail('VALIDATION_ERROR', `supply_type must be intra_state or inter_state, got ${supplyType}`);
  }
  const cgst = Math.ceil(taxPaise / 2);
  return { cgst_paise: cgst, sgst_paise: taxPaise - cgst, igst_paise: 0 };
}

/**
 * Extract GST from a tax-inclusive gross amount (the default pricing model).
 * Authoritative rounded value is the taxable value:
 *   taxable = round_half_up(gross * 10000 / (10000 + rate_bp))
 *   tax     = gross - taxable            (remainder, never rounded separately)
 * This guarantees taxable + tax === gross to the paise on every line.
 */
export function extractInclusive(grossPaise, rateBp, supplyType = 'intra_state') {
  assertNonNegativePaise(grossPaise, 'gross_paise');
  assertRateBp(rateBp);
  const taxable = rateBp === 0 ? grossPaise : roundHalfUpDiv(grossPaise * 10000, 10000 + rateBp);
  const tax = grossPaise - taxable;
  return {
    gross_paise: grossPaise,
    taxable_paise: taxable,
    tax_paise: tax,
    gst_rate_bp: rateBp,
    ...splitTax(tax, supplyType),
  };
}

/**
 * Add GST on top of a tax-exclusive taxable amount (config option,
 * not the default). Tax is rounded half-up per line; gross = taxable + tax.
 */
export function addExclusive(taxablePaise, rateBp, supplyType = 'intra_state') {
  assertNonNegativePaise(taxablePaise, 'taxable_paise');
  assertRateBp(rateBp);
  const tax = rateBp === 0 ? 0 : roundHalfUpDiv(taxablePaise * rateBp, 10000);
  return {
    gross_paise: taxablePaise + tax,
    taxable_paise: taxablePaise,
    tax_paise: tax,
    gst_rate_bp: rateBp,
    ...splitTax(tax, supplyType),
  };
}

/**
 * Allocate an order-level discount across lines in proportion to each
 * line's pre-discount gross, using the largest-remainder method so the
 * allocations sum to the discount exactly. Ties break by line order
 * (earlier line first) — deterministic and reproducible from the snapshot.
 */
export function allocateDiscount(lineGrossPaise, discountPaise) {
  if (!Array.isArray(lineGrossPaise) || lineGrossPaise.length === 0) {
    fail('VALIDATION_ERROR', 'allocateDiscount needs at least one line');
  }
  lineGrossPaise.forEach((g, i) => assertNonNegativePaise(g, `lines[${i}] gross`));
  assertNonNegativePaise(discountPaise, 'discount_paise');
  const subtotal = lineGrossPaise.reduce((a, b) => a + b, 0);
  if (discountPaise > subtotal) {
    fail('DISCOUNT_EXCEEDS_SUBTOTAL', `discount ${discountPaise} exceeds subtotal ${subtotal}`);
  }
  if (discountPaise === 0 || subtotal === 0) return lineGrossPaise.map(() => 0);

  const exact = lineGrossPaise.map((g) => {
    const num = BigInt(discountPaise) * BigInt(g);
    const den = BigInt(subtotal);
    return { floor: Number(num / den), remainder: num % den };
  });
  const allocations = exact.map((e) => e.floor);
  let leftover = discountPaise - allocations.reduce((a, b) => a + b, 0);
  const order = exact
    .map((e, i) => ({ i, remainder: e.remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1));
  for (const { i } of order) {
    if (leftover === 0) break;
    // Never allocate more than the line itself (can only bind when a line
    // is tiny relative to the discount; leftover is < line count).
    if (allocations[i] < lineGrossPaise[i]) {
      allocations[i] += 1;
      leftover -= 1;
    }
  }
  if (leftover !== 0) fail('INTERNAL', 'discount allocation did not sum to discount');
  return allocations;
}

/**
 * Delivery charge from branch config:
 *   { free_above_paise: number|null,
 *     bands: [{ max_distance_km: number, charge_paise: int }, ...] }
 * A flat charge is a single band. Free-above is evaluated on the
 * post-discount merchandise gross (incl. GST, excl. delivery);
 * exactly at the threshold is free. Distance beyond the last band
 * (or beyond radius_km when given) is OUTSIDE_DELIVERY_AREA.
 */
export function deliveryCharge({ distance_km, merchandise_paise, config }) {
  assertNonNegativePaise(merchandise_paise, 'merchandise_paise');
  if (!config || !Array.isArray(config.bands) || config.bands.length === 0) {
    fail('VALIDATION_ERROR', 'delivery config needs at least one distance band');
  }
  if (typeof distance_km !== 'number' || !Number.isFinite(distance_km) || distance_km < 0) {
    fail('VALIDATION_ERROR', `distance_km must be a non-negative number, got ${distance_km}`);
  }
  const bands = [...config.bands].sort((a, b) => a.max_distance_km - b.max_distance_km);
  for (const band of bands) assertNonNegativePaise(band.charge_paise, 'band charge_paise');
  const radius = config.radius_km ?? bands[bands.length - 1].max_distance_km;
  if (distance_km > radius) {
    fail('OUTSIDE_DELIVERY_AREA', `distance ${distance_km} km exceeds delivery radius ${radius} km`);
  }
  const band = bands.find((b) => distance_km <= b.max_distance_km);
  if (!band) fail('OUTSIDE_DELIVERY_AREA', `no delivery band covers ${distance_km} km`);
  const freeAbove = config.free_above_paise ?? null;
  if (freeAbove !== null) assertNonNegativePaise(freeAbove, 'free_above_paise');
  const isFree = freeAbove !== null && merchandise_paise >= freeAbove;
  return {
    charge_paise: isFree ? 0 : band.charge_paise,
    list_charge_paise: band.charge_paise,
    free_delivery_applied: isFree,
    band_max_distance_km: band.max_distance_km,
  };
}

// Discount authority (locked defaults, configurable per tenant):
// owner: up to 100% of subtotal; manager: up to manager_max_percent_bp
// (default 1000 = 10%) and optionally an absolute cap; everyone else: none.
export const DEFAULT_DISCOUNT_POLICY = Object.freeze({
  manager_max_percent_bp: 1000,
  manager_max_paise: null,
  owner_max_percent_bp: 10000,
});

function resolveDiscount(discount, subtotalPaise, policy) {
  if (!discount) return { amount_paise: 0, actor_role: null, reason: null };
  const { actor_role, reason } = discount;
  // 'add_on': Core has already checked who may give it (staff limits and
  // approval codes, coupons, points) and says in parts what it is made of.
  if (actor_role !== 'owner' && actor_role !== 'manager' && actor_role !== 'add_on') {
    fail('FORBIDDEN_SCOPE', `role ${actor_role ?? '(none)'} may not apply a discount; owner/manager only`);
  }
  if (!reason || typeof reason !== 'string' || reason.trim() === '') {
    fail('VALIDATION_ERROR', 'discount reason is mandatory (audit)');
  }
  const hasAmount = discount.amount_paise !== undefined && discount.amount_paise !== null;
  const hasPercent = discount.percent_bp !== undefined && discount.percent_bp !== null;
  if (hasAmount === hasPercent) {
    fail('VALIDATION_ERROR', 'discount needs exactly one of amount_paise or percent_bp');
  }
  let amount;
  if (hasPercent) {
    assertRateBp(discount.percent_bp, 'discount.percent_bp');
    amount = roundHalfUpDiv(subtotalPaise * discount.percent_bp, 10000);
  } else {
    amount = assertNonNegativePaise(discount.amount_paise, 'discount.amount_paise');
  }
  if (amount > subtotalPaise) {
    fail('DISCOUNT_EXCEEDS_SUBTOTAL', `discount ${amount} exceeds subtotal ${subtotalPaise}`);
  }
  if (actor_role === 'add_on') return { amount_paise: amount, actor_role, reason, parts: discount.parts ?? [] };
  const capBp = actor_role === 'owner' ? policy.owner_max_percent_bp : policy.manager_max_percent_bp;
  const capByPercent = roundHalfUpDiv(subtotalPaise * capBp, 10000);
  let cap = capByPercent;
  if (actor_role === 'manager' && policy.manager_max_paise !== null && policy.manager_max_paise !== undefined) {
    cap = Math.min(cap, policy.manager_max_paise);
  }
  if (amount > cap) {
    fail('DISCOUNT_CAP_EXCEEDED', `${actor_role} discount ${amount} exceeds cap ${cap} paise for this order`);
  }
  return { amount_paise: amount, actor_role, reason };
}

/**
 * Price a cart. This is the single arithmetic path behind cart_quote and
 * order_place; the returned object is what gets snapshotted on the order.
 *
 * input = {
 *   lines: [{ item_id?, name?, qty, unit_price_paise, gst_rate_bp, hsn_sac? }],
 *     // unit_price_paise is GST-inclusive unless gst.prices_include_tax === false
 *   discount?: { amount_paise? | percent_bp?, actor_role, reason },
 *   discount_policy?: overrides for DEFAULT_DISCOUNT_POLICY,
 *   order_type: 'delivery' | 'takeaway' | 'dine_in',
 *   delivery?: { distance_km, config }        // required for delivery
 *   gst?: { enabled = true, prices_include_tax = true,
 *           supply_type = 'intra_state', delivery_rate_bp = 500 },
 *   minimum_order_paise?: number              // post-discount merchandise gross
 * }
 */
export function quoteCart(input) {
  if (!input || !Array.isArray(input.lines) || input.lines.length === 0) {
    fail('VALIDATION_ERROR', 'cart needs at least one line');
  }
  const gst = {
    enabled: true,
    prices_include_tax: true,
    supply_type: 'intra_state',
    delivery_rate_bp: 500,
    ...(input.gst ?? {}),
  };
  assertRateBp(gst.delivery_rate_bp, 'gst.delivery_rate_bp');
  const policy = { ...DEFAULT_DISCOUNT_POLICY, ...(input.discount_policy ?? {}) };

  // 1. Per-line pricing basis: qty x unit price. Inclusive mode the basis
  //    IS the gross; exclusive mode the basis is the taxable value and the
  //    gross is basis + GST. All customer-facing amounts (subtotal,
  //    discount, merchandise total, minimum-order and free-delivery
  //    thresholds) are on the GROSS basis in both modes, so
  //    subtotal_before_discount - discount = merchandise_total and
  //    line_gross_before_discount - line discount = line_total always.
  const rawLines = input.lines.map((line, i) => {
    if (!Number.isSafeInteger(line.qty) || line.qty <= 0) {
      fail('VALIDATION_ERROR', `lines[${i}].qty must be a positive integer, got ${line.qty}`);
    }
    assertNonNegativePaise(line.unit_price_paise, `lines[${i}].unit_price_paise`);
    const rateBp = gst.enabled ? assertRateBp(line.gst_rate_bp ?? 0, `lines[${i}].gst_rate_bp`) : 0;
    const basis = line.qty * line.unit_price_paise;
    const grossBefore = !gst.enabled || gst.prices_include_tax
      ? basis
      : addExclusive(basis, rateBp, gst.supply_type).gross_paise;
    return { ...line, gst_rate_bp: rateBp, line_amount_paise: basis, gross_before_discount_paise: grossBefore };
  });
  const subtotalGross = rawLines.reduce((a, l) => a + l.gross_before_discount_paise, 0);

  // 2. Discount on the gross subtotal (amount_paise is a gross amount in
  //    both modes; percent caps apply to gross), allocated per line by
  //    gross. A discount shown on the invoice reduces the taxable value:
  //    step 3 derives taxable from the discounted gross.
  const discount = resolveDiscount(input.discount ?? null, subtotalGross, policy);
  const allocations = allocateDiscount(rawLines.map((l) => l.gross_before_discount_paise), discount.amount_paise);

  // 3. Per-line GST. Undiscounted exclusive lines keep taxable = basis
  //    exactly (addExclusive); discounted lines extract taxable from the
  //    discounted gross (remainder tax), in both modes. Invoice totals
  //    are the sum of the lines — never re-rounded at invoice level.
  const lines = rawLines.map((line, i) => {
    const discountedGross = line.gross_before_discount_paise - allocations[i];
    const tax = !gst.enabled
      ? { gross_paise: discountedGross, taxable_paise: discountedGross, tax_paise: 0, cgst_paise: 0, sgst_paise: 0, igst_paise: 0 }
      : !gst.prices_include_tax && allocations[i] === 0
        ? addExclusive(line.line_amount_paise, line.gst_rate_bp, gst.supply_type)
        : extractInclusive(discountedGross, line.gst_rate_bp, gst.supply_type);
    return {
      item_id: line.item_id ?? null,
      name: line.name ?? null,
      hsn_sac: line.hsn_sac ?? null,
      qty: line.qty,
      unit_price_paise: line.unit_price_paise,
      gst_rate_bp: line.gst_rate_bp,
      line_gross_before_discount_paise: line.gross_before_discount_paise,
      discount_paise: allocations[i],
      taxable_paise: tax.taxable_paise,
      tax_paise: tax.tax_paise,
      cgst_paise: tax.cgst_paise,
      sgst_paise: tax.sgst_paise,
      igst_paise: tax.igst_paise,
      line_total_paise: tax.gross_paise,
    };
  });
  const merchandiseGross = lines.reduce((a, l) => a + l.line_total_paise, 0);
  const merchandiseBeforeDiscountGross = subtotalGross;

  // 4. Minimum order: post-discount merchandise gross, excl. delivery. A
  //    coupon or points do not push an order below the minimum.
  if (input.minimum_order_paise !== undefined && input.minimum_order_paise !== null) {
    assertNonNegativePaise(input.minimum_order_paise, 'minimum_order_paise');
    if ((discount.parts ? subtotalGross : merchandiseGross) < input.minimum_order_paise) {
      fail('MIN_ORDER_NOT_MET', `the smallest order is Rs.${input.minimum_order_paise / 100}; your items come to Rs.${merchandiseGross / 100}`);
    }
  }

  // 5. Delivery charge: its own line for GST, same inclusive/exclusive
  //    treatment, at the configured delivery rate. Discount never applies
  //    to the delivery charge.
  let delivery = null;
  if (input.order_type === 'delivery') {
    if (!input.delivery) fail('VALIDATION_ERROR', 'delivery order needs delivery {distance_km, config}');
    const charge = deliveryCharge({
      distance_km: input.delivery.distance_km,
      merchandise_paise: merchandiseGross,
      config: input.delivery.config,
    });
    const tax = !gst.enabled
      ? { gross_paise: charge.charge_paise, taxable_paise: charge.charge_paise, tax_paise: 0, cgst_paise: 0, sgst_paise: 0, igst_paise: 0 }
      : gst.prices_include_tax
        ? extractInclusive(charge.charge_paise, gst.delivery_rate_bp, gst.supply_type)
        : addExclusive(charge.charge_paise, gst.delivery_rate_bp, gst.supply_type);
    delivery = {
      ...charge,
      gst_rate_bp: gst.enabled ? gst.delivery_rate_bp : 0,
      taxable_paise: tax.taxable_paise,
      tax_paise: tax.tax_paise,
      cgst_paise: tax.cgst_paise,
      sgst_paise: tax.sgst_paise,
      igst_paise: tax.igst_paise,
      total_paise: tax.gross_paise,
    };
  } else if (input.order_type !== 'takeaway' && input.order_type !== 'dine_in') {
    fail('VALIDATION_ERROR', `order_type must be delivery, takeaway or dine_in, got ${input.order_type}`);
  }

  const sum = (key) => lines.reduce((a, l) => a + l[key], 0) + (delivery ? delivery[key] ?? 0 : 0);
  return {
    currency: 'INR',
    gst_enabled: gst.enabled,
    prices_include_tax: gst.prices_include_tax,
    supply_type: gst.supply_type,
    lines,
    subtotal_before_discount_paise: merchandiseBeforeDiscountGross,
    discount: {
      amount_paise: discount.amount_paise,
      actor_role: discount.actor_role,
      reason: discount.reason,
      ...(discount.parts ? { parts: discount.parts } : {}),
    },
    merchandise_total_paise: merchandiseGross,
    delivery,
    taxable_total_paise: sum('taxable_paise'),
    tax_total_paise: sum('tax_paise'),
    cgst_total_paise: sum('cgst_paise'),
    sgst_total_paise: sum('sgst_paise'),
    igst_total_paise: sum('igst_paise'),
    grand_total_paise: merchandiseGross + (delivery ? delivery.total_paise : 0),
  };
}

/**
 * Compute a refund / credit-note amount from the order SNAPSHOT.
 * Rates and prices are never recomputed from today's menu or config.
 *
 * snapshot = a quoteCart() result stored on the order.
 * requests = [{ line_index, qty }] partial line refunds, or
 *            { full: true } for everything not yet refunded.
 * options  = { refund_delivery: boolean,   // default false; true only when
 *                                           // undelivered / restaurant fault
 *              invoice_issued: boolean,    // credit_note_required mirrors
 *                                           // this: post-invoice refunds need
 *                                           // a credit note, pre-invoice
 *                                           // (reject/cancel before accept)
 *                                           // refunds do not. Caller must
 *                                           // pass it; default false.
 *              amount_paid_paise,           // hard ceiling for cumulative refunds
 *              already_refunded: { total_paise, lines: [{line_index, qty,
 *                                  gross_paise, taxable_paise, tax_paise}] } }
 * Duplicate line_index entries in requests are merged (quantities summed)
 * before proration, so [{0,1},{0,1}] equals [{0,2}] with one refund line.
 *
 * Partial-quantity proration uses cumulative rounding: refunding 1 of 3,
 * then 1 of 3, then 1 of 3 returns the exact line total in total.
 */
export function refundQuote(snapshot, requests, options = {}) {
  if (!snapshot || !Array.isArray(snapshot.lines)) fail('VALIDATION_ERROR', 'snapshot with lines is required');
  const already = options.already_refunded ?? { total_paise: 0, lines: [] };
  const alreadyByLine = new Map();
  for (const entry of already.lines ?? []) {
    const prev = alreadyByLine.get(entry.line_index) ?? { qty: 0, gross_paise: 0, taxable_paise: 0, tax_paise: 0 };
    alreadyByLine.set(entry.line_index, {
      qty: prev.qty + entry.qty,
      gross_paise: prev.gross_paise + entry.gross_paise,
      taxable_paise: prev.taxable_paise + entry.taxable_paise,
      tax_paise: prev.tax_paise + entry.tax_paise,
    });
  }

  let reqs;
  if (requests && requests.full === true) {
    reqs = snapshot.lines
      .map((line, i) => ({ line_index: i, qty: line.qty - (alreadyByLine.get(i)?.qty ?? 0) }))
      .filter((r) => r.qty > 0);
  } else if (Array.isArray(requests)) {
    // Merge duplicate line_index entries: proration is cumulative per
    // line, so processing duplicates separately would double-count the
    // cumulative target and could exceed the line total.
    const merged = new Map();
    for (const req of requests) {
      if (!req || !Number.isSafeInteger(req.line_index) || req.line_index < 0) {
        fail('VALIDATION_ERROR', `refund line_index must be a non-negative integer, got ${req?.line_index}`);
      }
      if (!Number.isSafeInteger(req.qty) || req.qty <= 0) {
        fail('VALIDATION_ERROR', `refund qty must be a positive integer, got ${req.qty}`);
      }
      merged.set(req.line_index, (merged.get(req.line_index) ?? 0) + req.qty);
    }
    reqs = [...merged.entries()].map(([line_index, qty]) => ({ line_index, qty }));
  } else {
    fail('VALIDATION_ERROR', 'requests must be an array of {line_index, qty} or {full: true}');
  }

  const refundLines = reqs.map((req) => {
    const line = snapshot.lines[req.line_index];
    if (!line) fail('VALIDATION_ERROR', `no snapshot line at index ${req.line_index}`);
    if (!Number.isSafeInteger(req.qty) || req.qty <= 0) {
      fail('VALIDATION_ERROR', `refund qty must be a positive integer, got ${req.qty}`);
    }
    const prev = alreadyByLine.get(req.line_index) ?? { qty: 0, gross_paise: 0, taxable_paise: 0, tax_paise: 0 };
    const cumulativeQty = prev.qty + req.qty;
    if (cumulativeQty > line.qty) {
      fail('REFUND_EXCEEDS_LINE', `refund qty ${cumulativeQty} exceeds ordered qty ${line.qty} on line ${req.line_index}`);
    }
    // Cumulative targets, minus what earlier credit notes already reversed.
    const cumGross = roundHalfUpDiv(line.line_total_paise * cumulativeQty, line.qty);
    const cumTaxable = roundHalfUpDiv(line.taxable_paise * cumulativeQty, line.qty);
    const gross = cumGross - prev.gross_paise;
    const taxable = cumTaxable - prev.taxable_paise;
    const tax = gross - taxable; // remainder rule, as on the original line
    return {
      line_index: req.line_index,
      item_id: line.item_id ?? null,
      name: line.name ?? null,
      qty: req.qty,
      gst_rate_bp: line.gst_rate_bp,
      gross_paise: gross,
      taxable_paise: taxable,
      tax_paise: tax,
      ...splitTax(tax, snapshot.supply_type ?? 'intra_state'),
    };
  });

  let deliveryRefund = null;
  if (options.refund_delivery === true && snapshot.delivery && snapshot.delivery.total_paise > 0) {
    if (already.delivery_refunded === true) {
      fail('REFUND_EXCEEDS_PAID', 'delivery charge was already refunded');
    }
    const d = snapshot.delivery;
    deliveryRefund = {
      gross_paise: d.total_paise,
      taxable_paise: d.taxable_paise,
      tax_paise: d.tax_paise,
      cgst_paise: d.cgst_paise,
      sgst_paise: d.sgst_paise,
      igst_paise: d.igst_paise,
      gst_rate_bp: d.gst_rate_bp,
    };
  }

  const total = refundLines.reduce((a, l) => a + l.gross_paise, 0) + (deliveryRefund?.gross_paise ?? 0);
  if (total <= 0) fail('VALIDATION_ERROR', 'nothing to refund');
  if (options.amount_paid_paise !== undefined && options.amount_paid_paise !== null) {
    assertNonNegativePaise(options.amount_paid_paise, 'amount_paid_paise');
    if ((already.total_paise ?? 0) + total > options.amount_paid_paise) {
      fail('REFUND_EXCEEDS_PAID', `cumulative refund ${(already.total_paise ?? 0) + total} exceeds amount paid ${options.amount_paid_paise}`);
    }
  }
  const sum = (key) => refundLines.reduce((a, l) => a + l[key], 0) + (deliveryRefund?.[key] ?? 0);
  return {
    currency: 'INR',
    lines: refundLines,
    delivery: deliveryRefund,
    taxable_total_paise: sum('taxable_paise'),
    tax_total_paise: sum('tax_paise'),
    cgst_total_paise: sum('cgst_paise'),
    sgst_total_paise: sum('sgst_paise'),
    igst_total_paise: sum('igst_paise'),
    refund_total_paise: total,
    // Credit note only when a tax invoice was issued (spec §7): reject /
    // cancel before acceptance refunds without one.
    credit_note_required: options.invoice_issued === true,
  };
}

/** Format integer paise as ₹ with Indian digit grouping, e.g. ₹1,23,456.78 */
export function formatINR(paise) {
  assertPaise(paise, 'paise');
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  const grouped = new Intl.NumberFormat('en-IN').format(rupees);
  return `${sign}₹${grouped}.${rem}`;
}
