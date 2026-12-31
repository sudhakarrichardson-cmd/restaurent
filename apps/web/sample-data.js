// SAMPLE data mode — clearly labelled in the UI, used when the Core API is
// unreachable or ?sample=1. Implements the SAME request/response shapes as
// services/core-mcp/src/tools.mjs (see core-api.js header) so sample-mode
// tests exercise the real contract: public.* config, flat menu items,
// nested quote.*_paise, slots with isBookable, orderSummary, OTP `code`.
// No real order is placed. Fictional restaurant; prices in paise.

const item = (id, name, description, category, isVeg, price, sessions, extra = {}) =>
  ({ id, name, description, category, isVeg, pricePaise: price * 100, gstRateBp: 500,
     isAvailable: true, sessions, variants: [], addons: [], ...extra });
const opt = (id, name, price) => ({ id, name, pricePaise: price * 100, isAvailable: true });

const ITEMS = [
  item("idli", "Idli (4 pc)", "Soft steamed idli with sambar & coconut chutney", "Tiffins", true, 60,
    ["breakfast", "dinner"]),
  item("masala-dosa", "Masala Dosa", "Crisp dosa, potato masala, sambar & chutneys", "Tiffins", true, 90,
    ["breakfast", "dinner"], { variants: [opt("plain", "Plain dosa", 70), opt("masala", "Masala dosa", 90),
        opt("ghee", "Ghee roast masala", 120)],
      addons: [opt("extra-chutney", "Extra chutney", 10), opt("extra-sambar", "Extra sambar", 15)] }),
  item("poori", "Poori Kurma", "Puffed pooris with potato kurma", "Tiffins", true, 80, ["breakfast"]),
  item("upma", "Upma", "Rava upma with curry leaves & cashew", "Tiffins", true, 60, ["breakfast", "snacks"]),
  item("veg-meals", "Veg Meals", "Rice, dal, sambar, curry, curd & papad", "Meals & Biryani", true, 150,
    ["lunch", "dinner"]),
  item("chicken-biryani", "Chicken Biryani", "Dum biryani with raita & mirchi ka salan", "Meals & Biryani", false, 220,
    ["lunch", "dinner"], { variants: [opt("single", "Single", 220), opt("family", "Family pack (serves 3)", 590)],
      addons: [opt("boiled-egg", "Boiled egg", 20), opt("extra-raita", "Extra raita", 20)] }),
  item("egg-fried-rice", "Egg Fried Rice", "Wok-tossed rice with egg & spring onion", "Meals & Biryani", false, 140,
    ["lunch", "dinner"]),
  item("paneer-butter", "Paneer Butter Masala", "Paneer in tomato-butter gravy", "Meals & Biryani", true, 190,
    ["lunch", "dinner"]),
  item("punugulu", "Punugulu (8 pc)", "Crisp rice-lentil fritters with chutney", "Snacks & Drinks", true, 70,
    ["snacks", "breakfast"]),
  item("chicken-65", "Chicken 65", "Spicy fried chicken, curry leaves", "Snacks & Drinks", false, 200,
    ["snacks", "dinner"]),
  item("filter-coffee", "Filter Coffee", "Strong South Indian filter coffee", "Snacks & Drinks", true, 40,
    ["breakfast", "lunch", "dinner", "snacks"]),
  item("buttermilk", "Masala Buttermilk", "Churned curd, ginger & curry leaf", "Snacks & Drinks", true, 40,
    ["lunch", "snacks"]),
];
const ALL = new Map(ITEMS.map((i) => [i.id, i]));
const orders = new Map();
let orderSeq = 1000;
const bookings = [];

const SESSIONS = [
  { id: "sample-breakfast", name: "breakfast", startsAt: "07:00", endsAt: "11:00", isEnabled: true },
  { id: "sample-lunch", name: "lunch", startsAt: "11:30", endsAt: "15:30", isEnabled: true },
  { id: "sample-snacks", name: "snacks", startsAt: "16:00", endsAt: "18:30", isEnabled: true },
  { id: "sample-dinner", name: "dinner", startsAt: "18:30", endsAt: "22:30", isEnabled: true },
];
const PAYMENT_METHODS = ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"];
const FREE_ABOVE_PAISE = 39900, DELIVERY_CHARGE_PAISE = 3000, MIN_ORDER_PAISE = 9900;

// get_tenant_config response shape (tools.mjs): settings live under public.*.
const CONFIG = {
  tenantId: "sample-tenant", tenantSlug: "demo-dosa-house", branchId: "sample-branch",
  branches: [{ id: "sample-branch", name: "Main branch", status: "active" }],
  configVersion: 1, role: "guest", onlinePayment: { ready: true, testMode: true },
  public: {
    name: "Sri Sai Tiffins & Meals (SAMPLE)",
    description: "Tiffins, meals & biryani — Kavali",
    slug: "demo-dosa-house", currency: "INR", timezone: "Asia/Kolkata",
    branding: { logo_url: null, primary_color: "#9A3412" },
    phone: "+919440000000",
    order_types: ["delivery", "takeaway"],
    payment_methods: PAYMENT_METHODS,
    modules: { scheduled_orders: true, table_reservations: true, online_payment: true },
    gst: { enabled: true, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
    delivery: { radius_km: 5, free_above_paise: FREE_ABOVE_PAISE,
      bands: [{ max_distance_km: 5, charge_paise: DELIVERY_CHARGE_PAISE }] },
    minimum_order_paise: MIN_ORDER_PAISE, cancel_window_minutes: 10, prep_minutes: 20,
  },
};

function fail(message, code = "VALIDATION_ERROR") {
  throw Object.assign(new Error(message), { code });
}
function checkedLines(body) {
  if (!["delivery", "takeaway"].includes(body.orderType))
    fail("orderType must be delivery or takeaway");
  if (!Array.isArray(body.lines) || !body.lines.length)
    fail("cart needs at least one line (lines[])");
  return body.lines.map((l) => {
    const it = ALL.get(l.itemId);
    if (!it) fail(`menu item not found: ${l.itemId}`, "NOT_FOUND");
    const variant = l.variantId ? it.variants.find((v) => v.id === l.variantId) : null;
    if (l.variantId && !variant) fail(`variant ${l.variantId} does not belong to ${it.name}`);
    const addons = (l.addonIds ?? []).map((id) => {
      const a = it.addons.find((x) => x.id === id);
      if (!a) fail(`addon ${id} does not belong to ${it.name}`);
      return a;
    });
    const unitPricePaise = (variant ? variant.pricePaise : it.pricePaise)
      + addons.reduce((s, a) => s + a.pricePaise, 0);
    return { item: it, variant, addons, qty: l.qty ?? 1, note: l.note ?? null, unitPricePaise };
  });
}
// GST-inclusive extraction like packages/contracts quoteCart (5%, CGST gets
// the odd paise); delivery charge is its own inclusive line.
const taxOf = (grossPaise) => grossPaise - Math.round(grossPaise * 10000 / 10500);
function quoteSnapshot(body, lines) {
  const quoteLines = lines.map((l) => {
    const gross = l.unitPricePaise * l.qty, tax = taxOf(gross), cgst = Math.ceil(tax / 2);
    return { item_id: l.item.id, name: l.item.name, hsn_sac: "9963", qty: l.qty,
      unit_price_paise: l.unitPricePaise, gst_rate_bp: 500,
      line_gross_before_discount_paise: gross, discount_paise: 0,
      taxable_paise: gross - tax, tax_paise: tax, cgst_paise: cgst,
      sgst_paise: tax - cgst, igst_paise: 0, line_total_paise: gross };
  });
  const merchandise = quoteLines.reduce((s, l) => s + l.line_total_paise, 0);
  if (merchandise < MIN_ORDER_PAISE)
    fail(`the smallest order is Rs.${MIN_ORDER_PAISE / 100}; your items come to Rs.${merchandise / 100}`, "MIN_ORDER_NOT_MET");
  let delivery = null;
  if (body.orderType === "delivery") {
    const free = merchandise >= FREE_ABOVE_PAISE;
    const charge = free ? 0 : DELIVERY_CHARGE_PAISE, tax = taxOf(charge), cgst = Math.ceil(tax / 2);
    delivery = { charge_paise: charge, list_charge_paise: DELIVERY_CHARGE_PAISE,
      free_delivery_applied: free, band_max_distance_km: 5, gst_rate_bp: 500,
      taxable_paise: charge - tax, tax_paise: tax, cgst_paise: cgst,
      sgst_paise: tax - cgst, igst_paise: 0, total_paise: charge };
  }
  const sum = (k) => quoteLines.reduce((s, l) => s + l[k], 0) + (delivery?.[k] ?? 0);
  return { currency: "INR", gst_enabled: true, prices_include_tax: true,
    supply_type: "intra_state", lines: quoteLines,
    subtotal_before_discount_paise: merchandise,
    discount: { amount_paise: 0, actor_role: null, reason: null },
    merchandise_total_paise: merchandise, delivery,
    taxable_total_paise: sum("taxable_paise"), tax_total_paise: sum("tax_paise"),
    cgst_total_paise: sum("cgst_paise"), sgst_total_paise: sum("sgst_paise"),
    igst_total_paise: 0,
    grand_total_paise: merchandise + (delivery?.total_paise ?? 0) };
}
const lineSnapshots = (lines, quote) => lines.map((l, i) => ({
  itemId: l.item.id, name: l.item.name, variantId: l.variant?.id ?? null,
  variantName: l.variant?.name ?? null,
  addons: l.addons.map((a) => ({ id: a.id, name: a.name, pricePaise: a.pricePaise })),
  qty: l.qty, note: l.note, unitPricePaise: l.unitPricePaise, gstRateBp: 500,
  ...(quote ? { lineTotalPaise: quote.lines[i].line_total_paise } : {}),
}));

export async function sampleTool(name, body = {}) {
  await new Promise((r) => setTimeout(r, 120)); // feel like a network call
  switch (name) {
    case "get_tenant_config": return structuredClone(CONFIG);
    case "menu_browse": {
      const items = ITEMS.filter((i) => !body.session || i.sessions.includes(body.session));
      return structuredClone({ sessions: SESSIONS, items });
    }
    case "cart_quote": {
      const lines = checkedLines(body);
      return { orderType: body.orderType, quote: quoteSnapshot(body, lines),
        lines: lineSnapshots(lines) };
    }
    case "get_available_slots": {
      // Backend ignores any date and returns all future open slots; the web
      // filters by the selected date. Mirror that: today + next 2 days.
      const slots = [];
      const windows = [["breakfast", 7, 11], ["lunch", 11.5, 15.5], ["snacks", 16, 18.5], ["dinner", 18.5, 22.5]];
      for (let day = 0; day < 3; day++) {
        const base = new Date(); base.setDate(base.getDate() + day); base.setHours(0, 0, 0, 0);
        for (const [session, from, to] of windows)
          for (let h = from; h < to; h += 0.5) {
            const start = new Date(base); start.setMinutes(h * 60);
            if (start.getTime() <= Date.now()) continue; // backend: starts_at > now()
            const end = new Date(start.getTime() + 30 * 60000);
            const full = (start.getHours() === 13 || start.getHours() === 20) && start.getMinutes() === 0;
            const capacity = 6, bookedCount = full ? capacity : 0;
            slots.push({ id: `sample-${start.toISOString()}`, session,
              startsAt: start.toISOString(), endsAt: end.toISOString(),
              capacity, bookedCount, remaining: capacity - bookedCount,
              isBookable: Date.now() <= start.getTime() - 30 * 60000 && bookedCount < capacity });
          }
      }
      return { branchId: "sample-branch", slots };
    }
    case "order_place": {
      const lines = checkedLines(body);
      const paymentMethod = body.paymentMethod
        ?? (body.orderType === "delivery" ? "cash_on_delivery" : "pay_at_counter");
      if (![...PAYMENT_METHODS, "online_now"].includes(paymentMethod))
        fail(`paymentMethod ${paymentMethod} not enabled; allowed: ${PAYMENT_METHODS.join(", ")}`);
      if (body.orderType === "delivery" && !body.address?.line1)
        fail("delivery order needs address or addressId");
      const quote = quoteSnapshot(body, lines);
      const id = `sample-order-${++orderSeq}`;
      const now = new Date().toISOString();
      const order = { orderId: id, orderNumber: orderSeq,
        state: body.slotId ? "scheduled_pending_acceptance" : "placed",
        paymentState: "unpaid", orderType: body.orderType, channel: body.channel ?? "web",
        branchId: "sample-branch", customerId: "sample-customer",
        customerName: body.customerName ?? null, customerPhone: null,
        deliveryAddress: body.address
          ? [body.address.line1, body.address.city, body.address.pincode].filter(Boolean).join(", ")
          : null,
        addressSnapshot: body.address ?? null, paymentMethod,
        totalPaise: quote.grand_total_paise, collectAmountPaise: quote.grand_total_paise,
        assignedDeliveryId: null, slotId: body.slotId ?? null,
        scheduledFor: body.slotId ? body.slotId.replace("sample-", "") : null,
        quote, stateReason: null, createdAt: now, updatedAt: now,
        items: lineSnapshots(lines, quote),
        idempotencyKey: body.idempotencyKey ?? null, placedAt: Date.now() };
      orders.set(id, order);
      const { placedAt, ...summary } = order;
      return structuredClone(summary);
    }
    case "order_status": {
      const o = orders.get(body.orderId);
      if (!o) fail("order not found", "NOT_FOUND");
      if (!["cancelled", "rejected"].includes(o.state)) {
        // Nothing moves before an online order is paid.
        if (o.paymentMethod === "online_now" && o.paymentState === "unpaid") o.placedAt = Date.now();
        const mins = (Date.now() - o.placedAt) / 60000;
        o.state = mins < 0.3 ? "placed" : mins < 0.8 ? "accepted" : mins < 2 ? "preparing"
          : o.orderType === "takeaway" ? "picked_up"
          : mins < 3 ? "out_for_delivery" : "delivered";
        if (o.slotId && mins < 0.8) o.state = mins < 0.3 ? "scheduled_pending_acceptance" : "scheduled";
      }
      const { placedAt, ...summary } = o;
      return structuredClone({ ...summary, statusHistory: [], payments: [] });
    }
    case "order_cancel_request": {
      const o = orders.get(body.orderId);
      if (!o) fail("order not found", "NOT_FOUND");
      const paid = o.paymentState === "paid";
      if (paid) o.refunds = [{ amountPaise: o.totalPaise, state: "done", creditNote: null }];
      o.state = "cancelled"; o.paymentState = paid ? "refunded" : "void"; o.collectAmountPaise = 0;
      o.stateReason = body.reason ?? "cancelled by request";
      const { placedAt, ...summary } = o;
      return structuredClone(summary);
    }
    case "payment_online_start": {
      const o = orders.get(body.orderId);
      if (!o) fail("order not found", "NOT_FOUND");
      return { attemptId: `sample-pay-${o.orderId}`, orderId: o.orderId, amountPaise: o.collectAmountPaise,
        checkout: { type: "standin" }, testMode: true, expiresAt: new Date(Date.now() + 900000).toISOString() };
    }
    case "payment_test_complete": {
      const o = orders.get(String(body.attemptId).replace("sample-pay-", ""));
      if (!o) fail("payment not found", "NOT_FOUND");
      if (body.outcome !== "paid") return { outcome: "payment_failed" };
      o.paymentState = "paid"; o.collectAmountPaise = 0;
      return { outcome: "paid" };
    }
    case "reservation_availability": {
      const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), date = body.date ?? today;
      const times = [];
      for (let m = 11 * 60; m <= 22 * 60; m += 30) {
        const at = Date.parse(`${date}T00:00:00+05:30`) + m * 60000;
        if (at > Date.now() + 3600000) times.push({ startsAt: new Date(at).toISOString(), available: m !== 20 * 60 });
      }
      return { date, today, partySize: body.partySize ?? 2, maxParty: 12, daysAhead: 30, minutes: 90, times };
    }
    case "reservation_create": {
      const r = { id: `sample-booking-${bookings.length + 1}`, number: bookings.length + 1, state: "requested",
        name: body.name, partySize: body.partySize, startsAt: body.startsAt, requestedStartsAt: body.startsAt,
        note: body.note ?? null, reason: null };
      bookings.unshift(r);
      return structuredClone(r);
    }
    case "reservation_list": return structuredClone({ reservations: bookings });
    case "reservation_update": {
      const r = bookings.find((x) => x.id === body.reservationId);
      if (!r) fail("booking not found", "NOT_FOUND");
      r.state = body.state;
      return structuredClone(r);
    }
    default:
      fail(`unknown tool ${name} (SAMPLE)`, "UNKNOWN_TOOL");
  }
}

export async function sampleAuth(path, body = {}) {
  await new Promise((r) => setTimeout(r, 120));
  if (path.endsWith("/otp/request"))
    return { sent: true, phone: body.phone, tenantSlug: body.tenantSlug,
      expiresInMinutes: 5, devOtp: "123456" };
  if (path.endsWith("/otp/verify")) {
    // Backend field is `code`; a body carrying only `otp` must fail here too.
    if (String(body.code) !== "123456")
      throw Object.assign(new Error("incorrect OTP"), { code: "OTP_INVALID" });
    return { token: "sample-token", expiresAt: new Date(Date.now() + 86400000).toISOString(),
      role: "customer", tenantSlug: body.tenantSlug, branchId: null,
      actorId: "sample-customer", customerId: "sample-customer" };
  }
  throw Object.assign(new Error("Unknown auth route (SAMPLE)"), { code: "NOT_FOUND" });
}
