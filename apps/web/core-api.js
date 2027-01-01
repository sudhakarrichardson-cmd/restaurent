// Core API shapes — aligned exactly with services/core-mcp/src/tools.mjs
// (canonical backend camelCase at the tool boundary; the nested
// public-config JSON and quote snapshot keep their snake_case keys).
// Pure module (no DOM) so smoke.test.mjs can drive it with a mock fetch
// returning live-core-shaped fixtures and assert request payloads.
//
// Backend reference (tools.mjs):
//   otpRequest  { phone, tenantSlug }            -> { sent, phone, tenantSlug, expiresInMinutes, devOtp? }
//   otpVerify   { phone, tenantSlug, code }      -> { token, expiresAt, role, tenantSlug, branchId, actorId, customerId }
//   get_tenant_config { tenantSlug }             -> { tenantId, tenantSlug, branchId, branches:[{id,name,status}],
//                                                     configVersion, public:{ name, slug, order_types:[...],
//                                                     payment_methods:[...], modules:{scheduled_orders},
//                                                     gst:{enabled,prices_include_tax}, delivery:{radius_km,
//                                                     free_above_paise,bands:[{max_distance_km,charge_paise}]},
//                                                     minimum_order_paise, ... }, role }
//   menu_browse { tenantSlug, session? }         -> { sessions:[{id,name,startsAt,endsAt,isEnabled}],
//                                                     items:[{id,name,description,category,isVeg,pricePaise,
//                                                     gstRateBp,isAvailable,sessions:[name],
//                                                     variants:[{id,name,pricePaise,isAvailable}],
//                                                     addons:[{id,name,pricePaise,isAvailable}]}] }
//   get_available_slots { tenantSlug, branchId? }-> { branchId, slots:[{id,session,startsAt,endsAt,capacity,
//                                                     bookedCount,remaining,isBookable}] }  (no date input:
//                                                     all future open slots; filter by date client-side)
//   cart_quote  { tenantSlug, lines:[{itemId,variantId?,addonIds?,qty}], orderType }
//                                                -> { orderType, quote:{ gst_enabled, prices_include_tax,
//                                                     merchandise_total_paise, discount:{amount_paise},
//                                                     delivery:{charge_paise,total_paise,free_delivery_applied}|null,
//                                                     cgst_total_paise, sgst_total_paise, igst_total_paise,
//                                                     grand_total_paise, lines:[...] }, lines:[snapshot] }
//   order_place { lines, orderType, paymentMethod, address?{line1,line2,city,pincode,landmark},
//                 customerName, slotId?, idempotencyKey, channel }   (Bearer token required)
//                                                -> orderSummary { orderId, orderNumber, state, paymentState,
//                                                     orderType, paymentMethod, totalPaise, collectAmountPaise,
//                                                     slotId, scheduledFor, quote, items:[{name,variantName,
//                                                     addons:[{name}],qty,lineTotalPaise,note}], ... }
//   order_status / order_cancel_request { orderId, reason? } -> orderSummary (+ statusHistory, payments)
// orderType: "delivery" | "takeaway".
// paymentMethod (enabled values, config public.payment_methods):
//   "cash_on_delivery" | "upi_on_delivery" | "pay_at_counter".

export class ApiError extends Error {
  constructor(msg, code, details) { super(msg); this.code = code; this.details = details; }
}

const paise = (v) => (typeof v === "number" && Number.isFinite(v) ? v / 100 : undefined);

/* ---------------- payload builders (canonical backend fields) ---------------- */
export const configPayload = (tenantSlug) => ({ tenantSlug });
export const menuPayload = (tenantSlug, session) =>
  ({ tenantSlug, ...(session ? { session } : {}) });
export const slotsPayload = (tenantSlug, branchId) =>
  ({ tenantSlug, ...(branchId ? { branchId } : {}) });
export const otpRequestPayload = (phone, tenantSlug, email) =>
  ({ phone, tenantSlug, ...(email ? { email } : {}) });
// Backend field is `code`, NOT `otp`.
export const otpVerifyPayload = (phone, code, tenantSlug) => ({ phone, tenantSlug, code });

export const cartLines = (cartValues, note) => cartValues.map((l, i) => ({
  itemId: l.itemId,
  ...(l.variantId ? { variantId: l.variantId } : {}),
  ...(l.addonIds?.length ? { addonIds: l.addonIds } : {}),
  qty: l.qty,
  // Kitchen note is per-line in the backend; attach it to the first line.
  ...(note && i === 0 ? { note } : {}),
}));

// Add-ons: a coupon code and the customer's points. Absent while unused.
const benefits = ({ couponCode, usePoints }) => ({
  ...(couponCode ? { couponCode } : {}), ...(usePoints ? { usePoints: true } : {}) });
export const cartQuotePayload = ({ tenantSlug, branchId, lines, orderType, couponCode, usePoints }) => ({
  tenantSlug, ...(branchId ? { branchId } : {}), lines, orderType, ...benefits({ couponCode, usePoints }),
});
// Ordering at a table with the code on it (?table=). preview only asks for the bill.
export const tableOrderPayload = ({ tenantSlug, table, lines, name, note, idempotencyKey, expectedTotalPaise, preview }) => ({
  tenantSlug, table, lines, ...(preview ? { preview: true } : {
    idempotencyKey, ...(name ? { name } : {}), ...(note ? { note } : {}),
    ...(Number.isInteger(expectedTotalPaise) ? { expectedTotalPaise } : {}) }),
});

// UI choice ("cash" | "upi") + orderType -> enabled backend paymentMethod.
// Takeaway has no *_on_delivery method; both cash and UPI are pay_at_counter.
export function paymentMethodFor(orderType, choice, enabledMethods) {
  const wanted = choice === "online" ? "online_now" : orderType === "delivery"
    ? (choice === "upi" ? "upi_on_delivery" : "cash_on_delivery")
    : "pay_at_counter";
  if (!enabledMethods?.length || enabledMethods.includes(wanted)) return wanted;
  return null; // not enabled for this tenant — caller must not submit it
}
// Never offer online payment just because a tenant lists no methods.
export const paymentChoiceEnabled = (orderType, choice, enabledMethods) =>
  (choice === "online" ? enabledMethods?.includes("online_now") === true
    : paymentMethodFor(orderType, choice, enabledMethods) !== null);

export const orderPlacePayload = ({ lines, orderType, paymentMethod, address,
  customerName, slotId, idempotencyKey, expectedTotalPaise, couponCode, usePoints }) => ({
  lines, orderType, paymentMethod,
  ...(orderType === "delivery" && address ? { address } : {}),
  customerName,
  // The total the customer saw; Core answers PRICE_CHANGED if it moved.
  ...(Number.isInteger(expectedTotalPaise) ? { expectedTotalPaise } : {}),
  ...(slotId ? { slotId } : {}),
  ...benefits({ couponCode, usePoints }),
  idempotencyKey, channel: "web",
});

// Manual phone/walk-in order entry (owner/manager/cashier staff console,
// design L20/FR-MAN). Confirming is the acceptance (ASAP accepted + KOT,
// scheduled accepted in advance). Walk-in takeaway name/phone are
// optional (anonymous counter order); delivery and phone takeaway need
// name + phone. Owner may choose branchId; manager/cashier are bound to
// their assigned branch server-side. Server prices/GST/slot truth —
// payload carries ids + qty only, never prices. Chef/delivery/customer
// tokens are refused by the backend tool.
export const STAFF_ORDER_ROLES = ["owner", "manager", "cashier"];
export const canTakeManualOrders = (role) => STAFF_ORDER_ROLES.includes(role);
export const manualCustomerRequired = (entry, orderType) =>
  !(entry === "walk_in" && orderType === "takeaway");
export const manualOrderPayload = ({ entry, branchId, customerName,
  customerPhone, lines, orderType, paymentMethod, address, slotId,
  paymentCollected, note, idempotencyKey }) => ({
  entry,
  entrySurface: "web_console",
  ...(branchId ? { branchId } : {}),
  customer: {
    ...(customerName ? { name: customerName } : {}),
    ...(customerPhone ? { phone: customerPhone } : {}),
  },
  lines, orderType, paymentMethod,
  ...(orderType === "delivery" && address ? { address } : {}),
  ...(slotId ? { slotId } : {}),
  ...(paymentCollected ? { paymentCollected } : {}),
  ...(note ? { note } : {}),
  idempotencyKey,
});

/* ---------------- normalisers (backend response -> UI model, rupees) -------- */
export function normConfig(d = {}, tenantSlug = "") {
  const pub = d.public ?? {};
  const branding = pub.branding ?? {};
  const delivery = pub.delivery ?? {};
  const gst = pub.gst ?? {};
  const orderTypes = Array.isArray(pub.order_types) ? pub.order_types
    : Object.entries(pub.order_types ?? {}).filter(([, v]) => v).map(([k]) =>
        k === "home_delivery" ? "delivery" : k);
  const scheduled = pub.modules?.scheduled_orders;
  // Both are needed: the restaurant's own switch, and a payment company.
  const online = pub.modules?.online_payment === true && d.onlinePayment?.ready === true;
  const methods = pub.payment_methods ?? ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"];
  const branch = (d.branches ?? []).find((b) => b.id === d.branchId) ?? (d.branches ?? [])[0];
  return {
    loginCodeSender: d.loginCodeSender ?? null,
    name: pub.name ?? tenantSlug,
    description: pub.description ?? "",
    logoUrl: branding.logo_url ?? null,
    seed: branding.primary_color ?? null,
    phone: pub.phone ?? pub.contact_phone ?? null,
    whatsapp: pub.whatsapp ?? null,
    branchId: d.branchId ?? branch?.id ?? null,
    branchName: branch?.name ?? null,
    timezone: pub.timezone ?? null,
    branches: (d.branches ?? []).map((b) => ({
      id: b.id, name: b.name, status: b.status ?? "active",
    })),
    website: pub.modules?.website !== false,
    sampleMenu: Boolean(pub.sample_menu), // made-up menu and prices, not live yet
    dishPhotos: Object.fromEntries((pub.website?.dishes ?? []).filter((x) => x.photo_url).map((x) => [x.name, x.photo_url])),
    webOrdering: pub.modules?.web_ordering !== false,
    paymentMethods: online ? [...methods, "online_now"] : methods.filter((m) => m !== "online_now"),
    onlinePayment: online,
    tableBooking: pub.modules?.table_reservations === true,
    // Add-ons, each off unless the restaurant switched it on.
    coupons: pub.modules?.coupons === true,
    loyalty: pub.modules?.loyalty === true,
    menuImport: pub.modules?.menu_import === true,
    pausedUntil: d.pausedUntil ?? null,
    deliveryEnabled: orderTypes.length ? orderTypes.includes("delivery") : true,
    pickupEnabled: orderTypes.length ? orderTypes.includes("takeaway") : true,
    scheduledEnabled: typeof scheduled === "object" && scheduled !== null
      ? scheduled.enabled !== false : scheduled !== false,
    minOrder: paise(pub.minimum_order_paise),
    freeAbove: paise(delivery.free_above_paise),
    deliveryCharge: paise(delivery.flat_charge_paise ?? delivery.bands?.[0]?.charge_paise),
    radiusKm: delivery.radius_km,
    gstEnabled: gst.enabled,
    pricesIncludeTax: gst.prices_include_tax,
    prepMinutes: pub.prep_minutes,
  };
}

export function normMenu(d = {}) {
  const sessions = (d.sessions ?? []).map((s) => ({
    name: String(s.name ?? "").toLowerCase(), enabled: s.isEnabled !== false,
    start: s.startsAt, end: s.endsAt,
  })).filter((s) => s.name);
  const byCategory = new Map();
  for (const it of d.items ?? []) {
    const category = it.category || "Menu";
    if (!byCategory.has(category)) byCategory.set(category, []);
    const opt = (o) => ({ id: String(o.id), name: o.name ?? "",
      price: paise(o.pricePaise) ?? 0, available: o.isAvailable !== false,
      listPrice: paise(o.listPricePaise), choiceId: o.choiceId ?? null });
    byCategory.get(category).push({
      id: String(it.id), name: it.name ?? "Item", description: it.description ?? "",
      category, veg: it.isVeg !== false, price: paise(it.pricePaise) ?? 0,
      listPrice: paise(it.listPricePaise), // the normal price during a happy hour
      choices: (it.choices ?? []).map((c) => ({ id: c.id, name: c.name, min: c.min, max: c.max })),
      available: it.isAvailable !== false, imageUrl: it.imageUrl ?? null,
      sessions: (it.sessions ?? []).map((s) => String(s).toLowerCase()),
      variants: (it.variants ?? []).map(opt), addons: (it.addons ?? []).map(opt),
    });
  }
  return { sessions, offers: d.offers ?? [], categories: [...byCategory.entries()].map(([name, items]) =>
    ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, items })) };
}

// cart_quote nests the money snapshot under `quote` (snake_case *_paise).
export function normQuote(d = {}) {
  const q = d.quote ?? {};
  return {
    orderType: d.orderType,
    itemTotal: paise(q.merchandise_total_paise),
    subtotalBeforeDiscount: paise(q.subtotal_before_discount_paise),
    discount: paise(q.discount?.amount_paise),
    discountParts: (q.discount?.parts ?? []).map((p) => ({ kind: p.kind, label: p.label, amount: paise(p.amount_paise) })),
    couponError: d.couponError ?? null,
    loyalty: d.loyalty ? { balance: d.loyalty.balance, usable: d.loyalty.usablePoints,
      amount: paise(d.loyalty.usableAmountPaise), minPoints: d.loyalty.minPoints } : null,
    deliveryCharge: q.delivery ? paise(q.delivery.total_paise) : undefined,
    freeDeliveryApplied: q.delivery?.free_delivery_applied === true,
    cgst: paise(q.cgst_total_paise), sgst: paise(q.sgst_total_paise),
    igst: paise(q.igst_total_paise), gst: paise(q.tax_total_paise),
    total: paise(q.grand_total_paise), totalPaise: q.grand_total_paise,
    gstEnabled: q.gst_enabled, pricesIncludeTax: q.prices_include_tax,
  };
}

/** What is missing from the choices of a dish, or null. */
export const missingChoice = (item, addons) => item.choices.find((c) => {
  const n = addons.filter((a) => a.choiceId === c.id).length;
  return n < c.min || n > c.max;
}) ?? null;

export function normSlot(s = {}) {
  return { id: String(s.id), start: s.startsAt, end: s.endsAt,
    session: String(s.session ?? "").toLowerCase(),
    capacity: s.capacity, bookedCount: s.bookedCount, remaining: s.remaining,
    // Backend computes bookability (cutoff + capacity); never re-derive it.
    bookable: s.isBookable === true };
}
const localDateStr = (v) => { const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
// Backend returns every future open slot (no date input) — the date chips
// must filter client-side or tomorrow's slots appear under "Today".
export const slotsForDate = (slots, dateStr) =>
  slots.filter((s) => localDateStr(s.start) === dateStr);

// The meal to show first, by the clock at the restaurant and not on the
// customer's device. Without a usable timezone: India, like Core.
export function mealAt(now, timeZone) {
  const hourIn = (zone) => Number(new Intl.DateTimeFormat("en-GB",
    { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now));
  let h;
  try { h = hourIn(timeZone || "Asia/Kolkata"); } catch { h = hourIn("Asia/Kolkata"); }
  return h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 18 ? "snacks" : "dinner";
}

export function normOrder(d = {}) {
  return {
    id: String(d.orderId ?? ""), number: d.orderNumber,
    status: String(d.state ?? "placed").toLowerCase(),
    orderType: d.orderType, paymentMethod: d.paymentMethod,
    paymentState: d.paymentState,
    // Still to be paid online, before the restaurant accepts it.
    payNow: d.paymentMethod === "online_now" && ["unpaid", "payment_pending", "failed"].includes(d.paymentState)
      && ["placed", "scheduled_pending_acceptance"].includes(d.state),
    refunds: (d.refunds ?? []).map((r) => ({ amount: paise(r.amountPaise), state: r.state,
      creditNote: r.creditNote?.number ?? null })),
    total: paise(d.collectAmountPaise) ?? paise(d.totalPaise),
    scheduledFor: d.scheduledFor ?? null,
    invoiceNumber: d.invoice?.number ?? null,
    gstin: d.invoice?.seller?.gstin ?? null,
    lines: (d.items ?? []).map((l) => ({
      name: l.name ?? "Item", qty: l.qty ?? 1,
      sub: [l.variantName, ...(l.addons ?? []).map((a) => a.name), l.note]
        .filter(Boolean).join(" · "),
      total: paise(l.lineTotalPaise),
    })),
    raw: d,
  };
}

/* ---------------- client (envelope unwrap; injectable fetch for tests) ------ */
export function createCoreClient({ fetchImpl, getToken, isSample, sampleTool, sampleAuth }) {
  async function api(path, body) {
    if (isSample()) {
      if (path.startsWith("/api/tools/")) return sampleTool(path.slice(11), body);
      if (path.startsWith("/api/auth/")) return sampleAuth(path, body);
    }
    let res;
    try {
      res = await fetchImpl(path, { method: "POST",
        headers: { "content-type": "application/json",
          ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
        body: JSON.stringify(body ?? {}) });
    } catch { throw new ApiError("network", "NETWORK"); }
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    if (json && typeof json === "object" && "ok" in json) {
      if (json.ok) return json.data;
      const code = json.error?.code || res.status;
      if (code === "CORE_UNREACHABLE" || [502, 503, 504].includes(res.status))
        throw new ApiError("network", "NETWORK");
      throw new ApiError(json.error?.message || `Request failed (${res.status})`, code, json.error?.details);
    }
    if (!res.ok) throw new ApiError(json?.error?.message || json?.message || `Request failed (${res.status})`, res.status);
    return json;
  }
  return { api, tool: (name, body) => api(`/api/tools/${name}`, body) };
}
