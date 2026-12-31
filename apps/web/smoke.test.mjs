// Smoke test: static shell/assets, SPA tenant route, /api proxy (success,
// auth forwarding, envelope passthrough), 502 when Core is down, traversal
// guard, SAMPLE contract, and live-core payload shapes via mock fetch.
// Run: node --test apps/web/smoke.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createWebServer } from "./server.mjs";
import { sampleTool, sampleAuth } from "./sample-data.js";
import { createCoreClient, configPayload, menuPayload, slotsPayload,
  otpRequestPayload, otpVerifyPayload, cartLines, cartQuotePayload,
  orderPlacePayload, manualOrderPayload, canTakeManualOrders,
  manualCustomerRequired,
  paymentMethodFor, paymentChoiceEnabled, normConfig, normMenu, normQuote,
  normSlot, slotsForDate, mealAt, normOrder } from "./core-api.js";

let core, web, deadWeb, base, deadBase;
const seen = [];

before(async () => {
  core = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    seen.push({ url: req.url, auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { name: "Stub Restaurant" } }));
  });
  await new Promise((r) => core.listen(0, r));
  web = createWebServer({ coreUrl: `http://127.0.0.1:${core.address().port}` });
  await new Promise((r) => web.listen(0, r));
  base = `http://127.0.0.1:${web.address().port}`;
  deadWeb = createWebServer({ coreUrl: "http://127.0.0.1:1" });
  await new Promise((r) => deadWeb.listen(0, r));
  deadBase = `http://127.0.0.1:${deadWeb.address().port}`;
});
after(() => { core.close(); web.close(); deadWeb.close(); });

test("serves shell, assets, tenant SPA route, health", async () => {
  const home = await (await fetch(base + "/")).text();
  assert.match(home, /cartDialog/); assert.match(home, /SAMPLE/);
  const tenant = await (await fetch(base + "/r/sri-sai")).text();
  assert.match(tenant, /sessionTabs/);
  for (const p of ["/app.js", "/styles.css", "/sample-data.js", "/core-api.js"]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.ok((await r.text()).length > 500, p);
  }
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.status, "ok");
});

test("proxies /api tools with body + Authorization, passes envelope through", async () => {
  const r = await fetch(base + "/api/tools/get_tenant_config", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tok123" },
    body: JSON.stringify({ tenantSlug: "sri-sai" }) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, data: { name: "Stub Restaurant" } });
  const last = seen.at(-1);
  assert.equal(last.url, "/api/tools/get_tenant_config");
  assert.equal(last.auth, "Bearer tok123");
  assert.equal(last.body.tenantSlug, "sri-sai");
});

test("core down -> 502 envelope (UI falls back to SAMPLE)", async () => {
  const r = await fetch(deadBase + "/api/tools/menu_browse", { method: "POST",
    headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.ok, false); assert.equal(j.error.code, "CORE_UNREACHABLE");
});

test("path traversal and unknown files are 404", async () => {
  // Raw requests: fetch/URL would normalise dot segments before sending.
  const { request } = await import("node:http");
  const raw = (path) => new Promise((resolve, reject) => {
    const u = new URL(base);
    request({ host: u.hostname, port: u.port, path }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    }).on("error", reject).end();
  });
  for (const p of ["/../../package.json", "/%2e%2e%2f%2e%2e%2fpackage.json",
                   "/..%2f..%2fREADME.md", "/nope.js"])
    assert.equal(await raw(p), 404, p);
});

test("sample mode mirrors backend shapes: public.* config, flat menu, nested quote, code OTP, orderSummary", async () => {
  const cfg = await sampleTool("get_tenant_config", { tenantSlug: "demo" });
  assert.match(cfg.public.name, /SAMPLE/);
  assert.deepEqual(cfg.public.payment_methods,
    ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"]);
  const ui = normConfig(cfg, "demo");
  assert.equal(ui.minOrder, 99); assert.equal(ui.freeAbove, 399);
  assert.equal(ui.deliveryEnabled, true); assert.equal(ui.pickupEnabled, true);
  assert.equal(ui.scheduledEnabled, true); assert.equal(ui.branchId, "sample-branch");

  const menu = await sampleTool("menu_browse", { tenantSlug: "demo", session: "breakfast" });
  assert.ok(Array.isArray(menu.items) && menu.items[0].pricePaise > 0);
  assert.equal(menu.items[0].isVeg, true);
  const grouped = normMenu(menu);
  assert.ok(grouped.categories.length >= 2); // grouped by item.category
  assert.equal(grouped.sessions.find((x) => x.name === "lunch").start, "11:30");

  const q = await sampleTool("cart_quote", { tenantSlug: "demo", orderType: "delivery",
    lines: [{ itemId: "masala-dosa", variantId: "ghee", addonIds: ["extra-chutney"], qty: 2 }] });
  assert.equal(q.orderType, "delivery");
  assert.equal(q.quote.merchandise_total_paise, (12000 + 1000) * 2);
  assert.equal(q.quote.grand_total_paise,
    q.quote.merchandise_total_paise + q.quote.delivery.total_paise);
  assert.equal(q.quote.cgst_total_paise + q.quote.sgst_total_paise, q.quote.tax_total_paise);
  assert.equal(normQuote(q).total, q.quote.grand_total_paise / 100);
  // Old web fields must be rejected, not silently priced as takeaway.
  await assert.rejects(sampleTool("cart_quote", { fulfilment: "delivery",
    items: [{ itemId: "idli", qty: 2 }] }), /orderType/);

  const req = await sampleAuth("/api/auth/otp/request", { phone: "98", tenantSlug: "demo" });
  assert.equal(req.devOtp, "123456");
  await assert.rejects(sampleAuth("/api/auth/otp/verify", { phone: "98", otp: "123456" }),
    /incorrect OTP/); // backend field is `code`, not `otp`
  const auth = await sampleAuth("/api/auth/otp/verify",
    { phone: "98", tenantSlug: "demo", code: "123456" });
  assert.ok(auth.token); assert.equal(auth.role, "customer"); assert.ok(auth.customerId);

  await assert.rejects(sampleTool("order_place", { orderType: "takeaway",
    paymentMethod: "cash", lines: [{ itemId: "veg-meals", qty: 1 }] }),
    /paymentMethod cash not enabled/);
  const order = await sampleTool("order_place", { orderType: "takeaway",
    paymentMethod: "pay_at_counter", customerName: "Demo", idempotencyKey: "k1",
    lines: [{ itemId: "veg-meals", qty: 1 }] });
  assert.equal(order.state, "placed"); assert.equal(order.orderType, "takeaway");
  assert.ok(order.orderId && order.collectAmountPaise === 15000);
  assert.equal(normOrder(order).total, 150);
  const st = await sampleTool("order_status", { orderId: order.orderId });
  assert.equal(st.state, "placed");
  const cx = await sampleTool("order_cancel_request", { orderId: order.orderId });
  assert.equal(cx.state, "cancelled"); assert.equal(cx.collectAmountPaise, 0);

  const { slots } = await sampleTool("get_available_slots", { tenantSlug: "demo" });
  assert.ok(slots.length > 10 && slots.every((x) => "isBookable" in x && "remaining" in x));
  const norm = slots.map(normSlot);
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const ds = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  const forTomorrow = slotsForDate(norm, ds);
  assert.ok(forTomorrow.length > 0 && forTomorrow.length < norm.length);
});

// Live-core fixtures: response bodies copied from tools.mjs return shapes
// (seed public config, menuBrowse, getAvailableSlots, cartQuote/orderPlace
// orderSummary, otpVerify). Mock fetch records requests so the exact login /
// quote / order payloads the web sends are asserted, not just parsing.
test("live-core shapes: mock fetch asserts login, quote and order payloads", async () => {
  const branchId = "11111111-1111-4111-8111-111111111111";
  const itemId = "22222222-2222-4222-8222-222222222222";
  const slotId = "33333333-3333-4333-8333-333333333333";
  const orderId = "44444444-4444-4444-8444-444444444444";
  const today = new Date(); today.setHours(23, 0, 0, 0);
  const tomorrow = new Date(today); tomorrow.setDate(tomorrow.getDate() + 1);
  const quote = { currency: "INR", gst_enabled: true, prices_include_tax: true,
    supply_type: "intra_state",
    lines: [{ item_id: itemId, name: "Masala Dosa", qty: 2, unit_price_paise: 13000,
      gst_rate_bp: 500, line_gross_before_discount_paise: 26000, discount_paise: 0,
      taxable_paise: 24762, tax_paise: 1238, cgst_paise: 619, sgst_paise: 619,
      igst_paise: 0, line_total_paise: 26000 }],
    subtotal_before_discount_paise: 26000,
    discount: { amount_paise: 0, actor_role: null, reason: null },
    merchandise_total_paise: 26000,
    delivery: { charge_paise: 3000, list_charge_paise: 3000, free_delivery_applied: false,
      band_max_distance_km: 3, gst_rate_bp: 500, taxable_paise: 2857, tax_paise: 143,
      cgst_paise: 72, sgst_paise: 71, igst_paise: 0, total_paise: 3000 },
    taxable_total_paise: 27619, tax_total_paise: 1381, cgst_total_paise: 691,
    sgst_total_paise: 690, igst_total_paise: 0, grand_total_paise: 29000 };
  const orderSummary = { orderId, orderNumber: 7, state: "scheduled_pending_acceptance",
    paymentState: "unpaid", orderType: "delivery", channel: "web", branchId,
    customerId: "55555555-5555-4555-8555-555555555555", customerName: "Demo Customer",
    customerPhone: "+919800000000", deliveryAddress: "1 Main St, Kavali, 524201",
    addressSnapshot: { label: null, line1: "1 Main St", line2: null, city: "Kavali",
      pincode: "524201", landmark: null, distanceKm: null },
    paymentMethod: "upi_on_delivery", totalPaise: 29000, collectAmountPaise: 29000,
    assignedDeliveryId: null, slotId, scheduledFor: tomorrow.toISOString(), quote,
    stateReason: null, createdAt: today.toISOString(), updatedAt: today.toISOString(),
    items: [{ itemId, name: "Masala Dosa", variantId: null, variantName: "Ghee roast",
      addons: [{ id: "a1", name: "Extra chutney", pricePaise: 1000 }], qty: 2,
      note: "less spicy", unitPricePaise: 13000, gstRateBp: 500, lineTotalPaise: 26000 }],
    idempotencyKey: "web-key-1" };
  const fixtures = {
    "/api/tools/get_tenant_config": { tenantId: "t1", tenantSlug: "demo-dosa-house",
      branchId, branches: [{ id: branchId, name: "Main Branch", status: "active" }],
      configVersion: 3, role: "guest",
      public: { name: "Demo Dosa House (fictional)", slug: "demo-dosa-house",
        currency: "INR", timezone: "Asia/Kolkata", order_types: ["delivery", "takeaway"],
        payment_methods: ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"],
        modules: { scheduled_orders: true, table_reservations: false, inventory: false },
        gst: { enabled: true, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
        delivery: { radius_km: 8, free_above_paise: 49900,
          bands: [{ max_distance_km: 3, charge_paise: 3000 }, { max_distance_km: 8, charge_paise: 7000 }] },
        minimum_order_paise: 9900, cancel_window_minutes: 10, prep_minutes: 20 } },
    "/api/tools/menu_browse": {
      sessions: [{ id: "s1", name: "breakfast", startsAt: "07:00:00", endsAt: "11:00:00", isEnabled: true },
                 { id: "s2", name: "dinner", startsAt: "18:30:00", endsAt: "23:00:00", isEnabled: false }],
      items: [{ id: itemId, name: "Masala Dosa", description: "Crisp", category: "Tiffins",
        isVeg: true, pricePaise: 9000, gstRateBp: 500, isAvailable: true,
        sessions: ["breakfast"], variants: [{ id: "v1", name: "Ghee roast", pricePaise: 12000, isAvailable: true }],
        addons: [{ id: "a1", name: "Extra chutney", pricePaise: 1000, isAvailable: true }] }] },
    "/api/tools/get_available_slots": { branchId, slots: [
      { id: "slot-today-full", session: "dinner", startsAt: today.toISOString(),
        endsAt: today.toISOString(), capacity: 20, bookedCount: 20, remaining: 0, isBookable: false },
      { id: slotId, session: "lunch", startsAt: tomorrow.toISOString(),
        endsAt: tomorrow.toISOString(), capacity: 20, bookedCount: 3, remaining: 17, isBookable: true }] },
    "/api/tools/cart_quote": { orderType: "delivery", quote,
      lines: [{ itemId, name: "Masala Dosa", variantId: "v1", variantName: "Ghee roast",
        addons: [{ id: "a1", name: "Extra chutney", pricePaise: 1000 }], qty: 2,
        note: null, unitPricePaise: 13000, gstRateBp: 500 }] },
    "/api/auth/otp/request": { sent: true, phone: "+919800000000",
      tenantSlug: "demo-dosa-house", expiresInMinutes: 5, devOtp: "123456" },
    "/api/auth/otp/verify": { token: "jwt-token", expiresAt: tomorrow.toISOString(),
      role: "customer", tenantSlug: "demo-dosa-house", branchId: null,
      actorId: orderSummary.customerId, customerId: orderSummary.customerId },
    "/api/tools/order_place": orderSummary,
  };
  const sent = [];
  const client = createCoreClient({
    fetchImpl: async (path, opts) => {
      sent.push({ path, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      assert.ok(fixtures[path], `unexpected call ${path}`);
      return { ok: true, status: 200, json: async () => ({ ok: true, data: fixtures[path] }) };
    },
    getToken: () => "jwt-token", isSample: () => false,
    sampleTool: async () => { throw new Error("sample must not run"); },
    sampleAuth: async () => { throw new Error("sample must not run"); },
  });
  const slug = "demo-dosa-house";
  const cfg = normConfig(await client.tool("get_tenant_config", configPayload(slug)), slug);
  assert.equal(cfg.name, "Demo Dosa House (fictional)"); // from data.public.name
  assert.equal(cfg.minOrder, 99); assert.equal(cfg.freeAbove, 499);
  assert.equal(cfg.deliveryCharge, 30); assert.equal(cfg.radiusKm, 8);
  assert.deepEqual(cfg.paymentMethods, ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"]);
  assert.equal(cfg.gstEnabled, true); assert.equal(cfg.pricesIncludeTax, true);

  const menu = normMenu(await client.tool("menu_browse", menuPayload(slug, "breakfast")));
  assert.equal(menu.categories[0].name, "Tiffins");
  assert.equal(menu.categories[0].items[0].price, 90);
  assert.equal(menu.sessions[1].enabled, false);

  const slots = (await client.tool("get_available_slots", slotsPayload(slug, branchId)))
    .slots.map(normSlot);
  assert.equal(slots[0].bookable, false); // isBookable honoured, not re-derived
  const ds = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  assert.deepEqual(slotsForDate(slots, ds(today)).map((x) => x.id), ["slot-today-full"]);
  assert.deepEqual(slotsForDate(slots, ds(tomorrow)).map((x) => x.id), [slotId]);

  const lines = cartLines([{ itemId, variantId: "v1", addonIds: ["a1"], qty: 2 }], "less spicy");
  const q = normQuote(await client.tool("cart_quote",
    cartQuotePayload({ tenantSlug: slug, branchId, lines, orderType: "delivery" })));
  assert.equal(q.itemTotal, 260); assert.equal(q.deliveryCharge, 30);
  assert.equal(q.cgst, 6.91); assert.equal(q.total, 290); // nested quote.grand_total_paise

  await client.api("/api/auth/otp/request", otpRequestPayload("9800000000", slug));
  const auth = await client.api("/api/auth/otp/verify", otpVerifyPayload("9800000000", "123456", slug));
  assert.equal(auth.role, "customer"); assert.ok(auth.customerId);

  // paymentMethod mapping against enabled values for every combination
  assert.equal(paymentMethodFor("delivery", "cash", cfg.paymentMethods), "cash_on_delivery");
  assert.equal(paymentMethodFor("delivery", "upi", cfg.paymentMethods), "upi_on_delivery");
  assert.equal(paymentMethodFor("takeaway", "cash", cfg.paymentMethods), "pay_at_counter");
  assert.equal(paymentMethodFor("takeaway", "upi", cfg.paymentMethods), "pay_at_counter");
  assert.equal(paymentMethodFor("delivery", "upi", ["cash_on_delivery"]), null);

  const placed = normOrder(await client.tool("order_place", orderPlacePayload({
    lines, orderType: "delivery",
    paymentMethod: paymentMethodFor("delivery", "upi", cfg.paymentMethods),
    address: { line1: "1 Main St", landmark: null, city: "Kavali", pincode: "524201" },
    customerName: "Demo Customer", slotId, idempotencyKey: "web-key-1" })));
  assert.equal(placed.status, "scheduled_pending_acceptance");
  assert.equal(placed.orderType, "delivery"); assert.equal(placed.total, 290);
  assert.equal(placed.lines[0].sub, "Ghee roast · Extra chutney · less spicy");

  const byPath = Object.fromEntries(sent.map((r) => [r.path, r]));
  assert.deepEqual(byPath["/api/auth/otp/verify"].body,
    { phone: "9800000000", tenantSlug: slug, code: "123456" }); // `code`, never `otp`
  assert.deepEqual(byPath["/api/tools/cart_quote"].body, { tenantSlug: slug, branchId,
    lines: [{ itemId, variantId: "v1", addonIds: ["a1"], qty: 2, note: "less spicy" }],
    orderType: "delivery" }); // lines + orderType, never items/fulfilment
  assert.deepEqual(byPath["/api/tools/get_available_slots"].body, { tenantSlug: slug, branchId });
  assert.deepEqual(byPath["/api/tools/order_place"].body, {
    lines: [{ itemId, variantId: "v1", addonIds: ["a1"], qty: 2, note: "less spicy" }],
    orderType: "delivery", paymentMethod: "upi_on_delivery",
    address: { line1: "1 Main St", landmark: null, city: "Kavali", pincode: "524201" },
    customerName: "Demo Customer", slotId, idempotencyKey: "web-key-1", channel: "web" });
  assert.equal(byPath["/api/tools/order_place"].auth, "Bearer jwt-token");
  for (const r of sent) {
    assert.ok(!("fulfilment" in r.body) && !("otp" in r.body) && !("items" in r.body), r.path);
    assert.notEqual(r.body.paymentMethod, "cash", r.path);
  }
});

test("the first meal shown follows the restaurant's clock, not the device's", () => {
  const { timezone } = normConfig({ public: { timezone: "Asia/Kolkata" } });
  const at = (utc, zone = timezone) => mealAt(new Date(`2026-12-31T${utc}:00Z`), zone);
  assert.equal(at("05:18"), "breakfast"); // 10:48 in India, 23:18 the day before in Chicago
  assert.equal(at("05:30"), "lunch");     // 11:00
  assert.equal(at("10:30"), "snacks");    // 16:00
  assert.equal(at("12:30"), "dinner");    // 18:00
  assert.equal(at("18:30"), "breakfast"); // midnight
  assert.equal(at("05:18", "America/Chicago"), "dinner");
  assert.equal(at("05:18", null), "breakfast");
  assert.equal(at("05:18", "Not/AZone"), "breakfast");
});

test("manual order payload: staff entry shape, role gate, no prices", () => {
  assert.equal(canTakeManualOrders("owner"), true);
  assert.equal(canTakeManualOrders("cashier"), true);
  assert.equal(canTakeManualOrders("chef"), false);
  assert.equal(canTakeManualOrders("delivery"), false);
  assert.equal(canTakeManualOrders("customer"), false);
  const body = manualOrderPayload({
    entry: "walk_in", branchId: "branch-2",
    customerName: "Walk In", customerPhone: "9000000001",
    lines: [{ itemId: "i1", variantId: "v1", addonIds: ["a1"], qty: 2 }],
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    paymentCollected: { method: "upi" }, idempotencyKey: "manual-1",
  });
  assert.deepEqual(body, {
    entry: "walk_in", entrySurface: "web_console", branchId: "branch-2",
    customer: { name: "Walk In", phone: "9000000001" },
    lines: [{ itemId: "i1", variantId: "v1", addonIds: ["a1"], qty: 2 }],
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    paymentCollected: { method: "upi" }, idempotencyKey: "manual-1",
  });
  assert.equal(JSON.stringify(body).includes("price"), false);
  // Anonymous walk-in takeaway: name/phone omitted entirely (FR-MAN-02).
  assert.equal(manualCustomerRequired("walk_in", "takeaway"), false);
  assert.equal(manualCustomerRequired("walk_in", "delivery"), true);
  assert.equal(manualCustomerRequired("phone", "takeaway"), true);
  const anon = manualOrderPayload({
    entry: "walk_in", customerName: "", customerPhone: "",
    lines: [{ itemId: "i1", qty: 1 }],
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    idempotencyKey: "manual-2",
  });
  assert.deepEqual(anon.customer, {});
  assert.equal(anon.entrySurface, "web_console");
});

test("hardening: CSP without inline script, body limit, no internal address leaks", async () => {
  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy"), /script-src 'self';/);
  for (const file of ["index.html", "app.js"]) {
    const text = await (await fetch(`${base}/${file}`)).text();
    assert.doesNotMatch(text, /\son[a-z]+="/, `${file} has an inline handler the CSP would block`);
  }
  // renderAuth() writes this label: a fixed text would replace the customer's number.
  assert.match(await (await fetch(`${base}/index.html`)).text(), /id="authBtn"(?![^>]*data-i18n)/);
  const big = await fetch(base + "/api/tools/order_place",
    { method: "POST", body: "x".repeat(1_000_001) });
  assert.equal(big.status, 413);
  const dead = `http://127.0.0.1:${deadWeb.address().port}`;
  for (const res of [await fetch(dead + "/health"),
    await fetch(dead + "/api/tools/menu_browse", { method: "POST", body: "{}" })]) {
    assert.doesNotMatch(await res.text(), /127\.0\.0\.1/);
  }
  assert.equal((await fetch(base + "/%E0%A4%A")).status, 400);
});

test("online payment is offered only with the switch on and a company connected", () => {
  const config = (on, ready) => normConfig({ onlinePayment: ready ? { ready: true } : null,
    public: { modules: { online_payment: on } } }, "x");
  assert.equal(paymentMethodFor("delivery", "online", config(true, true).paymentMethods), "online_now");
  for (const c of [config(false, true), config(true, false)]) {
    assert.equal(paymentChoiceEnabled("delivery", "online", c.paymentMethods), false);
  }
  assert.equal(paymentChoiceEnabled("takeaway", "online", undefined), false);
  const o = normOrder({ orderId: "1", state: "placed", paymentMethod: "online_now", paymentState: "payment_pending",
    refunds: [{ amountPaise: 1050, state: "done", creditNote: { number: "DEM/CN1" } }] });
  assert.equal(o.payNow, true);
  assert.deepEqual(o.refunds, [{ amount: 10.5, state: "done", creditNote: "DEM/CN1" }]);
  assert.equal(normOrder({ ...o.raw, paymentState: "paid" }).payNow, false);
});
