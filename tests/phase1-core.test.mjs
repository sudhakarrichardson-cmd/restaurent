// Phase 1 ordering core (migration 0007): GST invoices, audit list, module
// switches, scheduled release, staff suspension, and request limits.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import {
  clientAddress, createCoreServer, createRateLimiter,
} from "../services/core-mcp/src/server.mjs";

process.env.ALLOW_DEV_AUTH = "1";

let db, server, base, seed, dosa;
const tokens = {};

async function call(path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
}
const tool = (name, input, token) => call(`/api/tools/${name}`, input, token);
async function ok(name, input, token) {
  const res = await tool(name, input, token);
  assert.equal(res.body.ok, true, `${name}: ${JSON.stringify(res.body)}`);
  return res.body.data;
}
async function refused(name, input, token, code) {
  const res = await tool(name, input, token);
  assert.equal(res.body.error?.code, code, `${name}: ${JSON.stringify(res.body)}`);
  return res.body.error;
}
async function login(phone) {
  const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  const res = await call("/api/auth/otp/verify",
    { phone, tenantSlug: seed.tenantSlug, code: req.body.data.devOtp });
  return res.body.data.token;
}
const order = (extra = {}) => ({
  orderType: "takeaway", paymentMethod: "pay_at_counter",
  lines: [{ itemId: dosa.id, qty: 1 }], idempotencyKey: randomUUID(), ...extra,
});
async function setConfig(changes) {
  const { configVersion } = await ok("get_tenant_config", {}, tokens.owner);
  return ok("config_update", { expectedVersion: configVersion, changes }, tokens.owner);
}

before(async () => {
  db = await createDb({});
  if (db.kind === "pglite" || process.env.RUN_MIGRATIONS === "1") await db.migrate();
  seed = await seedDemo(db, { force: true });
  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const role of ["owner", "manager", "cashier", "chef", "delivery", "customer"]) {
    tokens[role] = await login(DEMO_PHONES[role]);
  }
  dosa = (await ok("menu_browse", { tenantSlug: seed.tenantSlug }))
    .items.find((i) => i.name === "Masala Dosa");
});
after(async () => { server.close(); await db.close(); });

test("GST invoice is issued at acceptance, in sequence, with the seller frozen", async () => {
  const first = await ok("order_place", order(), tokens.customer);
  assert.equal(first.invoice, null);
  const second = await ok("order_place", order(), tokens.customer);

  const a = (await ok("order_accept", { orderId: first.orderId }, tokens.cashier)).invoice;
  assert.match(a.number, /^DEM\/\d\d-\d\d\/\d{6}$/);
  assert.ok(a.number.length <= 16);
  assert.equal(a.type, "tax_invoice");
  assert.equal(a.seller.gstin, "37ABCDE1234F1Z5");

  // A rejected order must not burn a number.
  const rejected = await ok("order_place", order(), tokens.customer);
  const r = await ok("order_reject", { orderId: rejected.orderId, reason: "closed" }, tokens.cashier);
  assert.equal(r.invoice, null);

  const b = (await ok("order_accept", { orderId: second.orderId }, tokens.cashier)).invoice;
  assert.equal(Number(b.number.slice(-6)), Number(a.number.slice(-6)) + 1);

  // Accepting again keeps the same number.
  const again = await ok("order_accept", { orderId: first.orderId }, tokens.cashier);
  assert.equal(again.invoice.number, a.number);

  // Later profile changes never rewrite an issued invoice.
  await ok("branch_tax_set", { branchId: seed.branchId, legalName: "New Name", address: "New address",
    gstin: "37abcde1234f1z5", invoicePrefix: "NEW" }, tokens.owner);
  const status = await ok("order_status", { orderId: first.orderId }, tokens.customer);
  assert.equal(status.invoice.number, a.number);
  assert.equal(status.invoice.seller.legalName, "Demo Dosa House (fictional)");
  assert.equal(status.items[0].hsnSac, "9963");
});

test("manual orders are invoiced on entry; chef never sees invoice or price", async () => {
  const placed = await ok("order_manual_create", { ...order(), entry: "walk_in",
    entrySurface: "android_app" }, tokens.cashier);
  assert.match(placed.invoice.number, /^NEW\//);
  const kot = await ok("kot_list", {}, tokens.chef);
  assert.ok(kot.orders.some((o) => o.orderId === placed.orderId));
  assert.doesNotMatch(JSON.stringify(kot), /invoice|paise|gst/i);
});

test("an issued invoice cannot be altered, even by Core's own database role", async () => {
  const placed = await ok("order_manual_create", { ...order(), entry: "walk_in",
    entrySurface: "android_app" }, tokens.cashier);
  const claims = { tenantId: seed.tenantId, role: "owner", actorId: seed.memberships.owner };
  for (const id of [placed.orderId, (await ok("order_place", order(), tokens.customer)).orderId]) {
    await assert.rejects(db.withClaims(claims, (q) => q(
      "UPDATE restaurent.orders SET invoice_number = 'X/1' WHERE id = $1", [id])), /invoice/);
  }
});

test("tax settings: owner only, validated, composition needs GST off", async () => {
  const good = { branchId: seed.branchId, legalName: "L", address: "A",
    gstin: "37ABCDE1234F1Z5", invoicePrefix: "NEW" };
  await refused("branch_tax_set", good, tokens.manager, "FORBIDDEN_SCOPE");
  await refused("branch_tax_list", {}, tokens.cashier, "FORBIDDEN_SCOPE");
  await refused("branch_tax_set", { ...good, gstin: "NOPE" }, tokens.owner, "VALIDATION_ERROR");
  await refused("branch_tax_set", { ...good, invoicePrefix: "LONG" }, tokens.owner, "VALIDATION_ERROR");
  await refused("branch_tax_set", { ...good, scheme: "composition" }, tokens.owner, "VALIDATION_ERROR");

  await setConfig({ gst: { enabled: false } });
  // GST off with a regular profile: plain bill, no number.
  const plain = await ok("order_place", order(), tokens.customer);
  assert.equal((await ok("order_accept", { orderId: plain.orderId }, tokens.cashier)).invoice, null);
  await ok("branch_tax_set", { ...good, scheme: "composition" }, tokens.owner);
  const supply = await ok("order_place", order(), tokens.customer);
  const accepted = await ok("order_accept", { orderId: supply.orderId }, tokens.cashier);
  assert.equal(accepted.invoice.type, "bill_of_supply");
  assert.equal(accepted.quote.tax_total_paise ?? 0, 0);

  const { configVersion } = await ok("get_tenant_config", {}, tokens.owner);
  await refused("config_update", { expectedVersion: configVersion,
    changes: { gst: { enabled: true } } }, tokens.owner, "VALIDATION_ERROR");
  await ok("branch_tax_set", good, tokens.owner);
  await setConfig({ gst: { enabled: true } });
});

test("module switches are enforced by the server", async () => {
  await setConfig({ modules: { web_ordering: false, manual_orders: false } });
  await refused("order_place", order(), tokens.customer, "MODULE_DISABLED");
  await refused("order_manual_create", { ...order(), entry: "walk_in",
    entrySurface: "android_app" }, tokens.owner, "MODULE_DISABLED");
  await setConfig({ modules: { web_ordering: true, manual_orders: true, scheduled_orders: false } });
  assert.deepEqual((await ok("get_available_slots", { tenantSlug: seed.tenantSlug })).slots, []);
  await setConfig({ modules: { scheduled_orders: true }, orderTypes: ["delivery"] });
  await refused("order_place", order(), tokens.customer, "MODULE_DISABLED");
  const done = await setConfig({ orderTypes: ["delivery", "takeaway"] });
  // Settings that were not part of the change survive.
  assert.equal(done.public.name, "Demo Dosa House (fictional)");
  assert.equal(done.public.modules.pa_connector.enabled, false);
});

test("website words: saved one by one, checked, removable, visible to guests", async () => {
  await setConfig({ website: { story: "Since 1998.", mapUrl: "https://maps.example/x" }, phone: "+919000000010" });
  const guest = async () => (await ok("get_tenant_config", { tenantSlug: seed.tenantSlug })).public;
  assert.equal((await guest()).website.story, "Since 1998.");
  assert.match((await guest()).website.address, /Kavali/); // untouched
  await setConfig({ website: { mapUrl: null, heroPhotoUrl: "/photos/front.jpg",
    dishes: [{ name: "Naan", name_te: "నాన్", photo_url: "/photos/naan.jpg" }], morePhones: ["+919000000009"] } });
  assert.equal((await guest()).website.map_url, null);
  const { configVersion } = await ok("get_tenant_config", {}, tokens.owner);
  for (const changes of [{ website: { mapUrl: "javascript:alert(1)" } }, { website: { heroPhotoUrl: "http://x.example/a.jpg" } },
    { website: { heroPhotoUrl: "/photos/../server.mjs" } }, { website: { story: " " } }, { website: { html: "x" } },
    { website: { dishes: [{ name: "Naan", price: "1" }] } }, { website: { dishes: [{ name: "Naan", photo_url: "http://x.example/a" }] } },
    { website: { morePhones: ["123"] } }, { phone: "12" }]) {
    await refused("config_update", { expectedVersion: configVersion, changes }, tokens.owner, "VALIDATION_ERROR");
  }
});

test("config_update refuses staff, unknown keys, bad values and stale versions", async () => {
  const { configVersion } = await ok("get_tenant_config", {}, tokens.owner);
  const send = (changes, token = tokens.owner, expectedVersion = configVersion) =>
    [{ expectedVersion, changes }, token];
  await refused("config_update", ...send({ prepMinutes: 5 }, tokens.manager), "FORBIDDEN_SCOPE");
  await refused("config_update", ...send({ name: "x" }), "VALIDATION_ERROR");
  await refused("config_update", ...send({ constructor: "x" }), "VALIDATION_ERROR");
  await refused("config_update", ...send({ modules: { inventory: true } }), "VALIDATION_ERROR");
  await refused("config_update", ...send({ modules: { pa_connector: true } }), "VALIDATION_ERROR");
  await refused("config_update", ...send({ minimumOrderPaise: -1 }), "VALIDATION_ERROR");
  await refused("config_update", ...send({}), "VALIDATION_ERROR");
  await refused("config_update", ...send({ prepMinutes: 5 }, tokens.owner, configVersion - 1),
    "STATE_CONFLICT");
});

test("opening hours block customer ASAP orders only", async () => {
  await setConfig({ enforceSessionHours: true });
  const sessions = (sql) => db.withAdmin((q) => q(
    `UPDATE restaurent.menu_session SET ${sql} WHERE tenant_id = $1`, [seed.tenantId]));
  await sessions("is_enabled = false");
  await refused("order_place", order(), tokens.customer, "SESSION_CLOSED");
  await ok("order_manual_create", { ...order(), entry: "walk_in",
    entrySurface: "android_app" }, tokens.cashier);
  // Open now, but only for a session this dish is not in.
  await sessions("is_enabled = (name = 'snacks'), starts_at = '00:00', ends_at = '24:00'");
  await refused("order_place", order(), tokens.customer, "SESSION_CLOSED");
  await sessions("is_enabled = true");
  await ok("order_place", order(), tokens.customer);
  await setConfig({ enforceSessionHours: false });
});

test("a changed total is refused, and the same key then works", async () => {
  const key = randomUUID();
  const error = await refused("order_place",
    order({ idempotencyKey: key, expectedTotalPaise: 100 }), tokens.customer, "PRICE_CHANGED");
  assert.equal(error.details.totalPaise, dosa.pricePaise);
  await ok("order_place", order({ idempotencyKey: key, expectedTotalPaise: dosa.pricePaise }),
    tokens.customer);
});

test("scheduled order reaches the kitchen when its slot is near, once", async () => {
  const { slots } = await ok("get_available_slots", { tenantSlug: seed.tenantSlug });
  const slot = slots.findLast((s) => s.isBookable);
  const placed = await ok("order_place", order({ slotId: slot.id }), tokens.customer);
  const accepted = await ok("order_accept", { orderId: placed.orderId }, tokens.cashier);
  assert.equal(accepted.state, "scheduled");
  assert.ok(accepted.invoice.number);
  const inKitchen = async () => (await ok("kot_list", {}, tokens.chef)).orders
    .some((o) => o.orderId === placed.orderId);
  assert.equal(await inKitchen(), false);
  await db.withAdmin((q) => q(
    "UPDATE restaurent.orders SET scheduled_for = now() + interval '20 minutes' WHERE id = $1",
    [placed.orderId]));
  assert.equal(await inKitchen(), true);
  assert.equal(await inKitchen(), true);
  const status = await ok("order_status", { orderId: placed.orderId }, tokens.cashier);
  assert.equal(status.state, "accepted");
  assert.equal(status.statusHistory.filter((h) => h.state === "accepted").length, 1);
  assert.equal(status.invoice.number, accepted.invoice.number);
});

test("delivery demo: assign by name, collect, deliver", async () => {
  await ok("staff_update", { membershipId: seed.memberships.delivery, displayName: "Ravi" },
    tokens.owner);
  const rider = (await ok("delivery_staff_list", {}, tokens.cashier)).staff[0];
  assert.equal(rider.displayName, "Ravi");
  assert.equal(rider.phoneLast4, "0015");
  await refused("delivery_staff_list", {}, tokens.chef, "FORBIDDEN_SCOPE");

  const placed = await ok("order_place", order({ orderType: "delivery",
    paymentMethod: "cash_on_delivery", address: { line1: "12 Demo Street", pincode: "524201" } }),
  tokens.customer);
  const { orderId } = placed;
  await ok("order_accept", { orderId }, tokens.cashier);
  await ok("order_assign_delivery", { orderId, deliveryMembershipId: rider.membershipId },
    tokens.cashier);
  await ok("order_kitchen_update", { orderId, state: "ready" }, tokens.chef);
  await ok("order_delivery_update", { orderId, state: "out_for_delivery" }, tokens.delivery);
  await ok("payment_record", { orderId, amountPaise: placed.totalPaise, method: "cash" },
    tokens.delivery);
  await ok("order_delivery_update", { orderId, state: "delivered" }, tokens.delivery);
  const status = await ok("order_status", { orderId }, tokens.owner);
  assert.equal(status.state, "delivered");
  assert.equal(status.paymentState, "paid");
});

test("suspending staff cuts access at once; owners are protected", async () => {
  const id = seed.memberships.chef;
  await refused("staff_update", { membershipId: id, status: "suspended" }, tokens.manager,
    "FORBIDDEN_SCOPE");
  await refused("staff_update", { membershipId: seed.memberships.owner, status: "suspended" },
    tokens.owner, "FORBIDDEN_SCOPE");
  await ok("staff_update", { membershipId: id, status: "suspended" }, tokens.owner);
  await refused("kot_list", {}, tokens.chef, "UNAUTHENTICATED");
  await ok("staff_update", { membershipId: id, status: "active" }, tokens.owner);
  await ok("kot_list", {}, tokens.chef);
  const seen = (await ok("staff_list", {}, tokens.manager)).staff;
  assert.ok(seen.every((s) => s.branchId === seed.branchId)); // owner row is not listed
});

test("audit list: owner only, newest first, pages without gaps or repeats", async () => {
  await refused("audit_list", {}, tokens.manager, "FORBIDDEN_SCOPE");
  const all = [];
  let cursor;
  do {
    const page = await ok("audit_list", { limit: 7, cursor }, tokens.owner);
    all.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(new Set(all.map((e) => e.id)).size, all.length);
  const [{ n }] = await db.withAdmin((q) => q(
    "SELECT count(*)::int AS n FROM restaurent.audit_log WHERE tenant_id = $1", [seed.tenantId]));
  assert.equal(all.length, n);
  assert.ok(all.every((e, i) => !i || all[i - 1].at >= e.at));
  const changes = await ok("audit_list", { action: "config.update" }, tokens.owner);
  assert.ok(changes.entries.every((e) => e.detail.before && e.detail.after));
  await refused("audit_list", { cursor: "x" }, tokens.owner, "VALIDATION_ERROR");
});

test("daily sales follow the restaurant's day, not UTC", async () => {
  const placed = await ok("order_place", order(), tokens.customer);
  const total = async (date) => (await ok("daily_sales", { date }, tokens.owner)).orderCount;
  const [before10, before11] = [await total("2020-01-10"), await total("2020-01-11")];
  // 20:00 UTC on the 10th is 01:30 on the 11th in India.
  await db.withAdmin((q) => q(
    "UPDATE restaurent.orders SET created_at = '2020-01-10T20:00:00Z' WHERE id = $1", [placed.orderId]));
  assert.equal(await total("2020-01-10"), before10);
  assert.equal(await total("2020-01-11"), before11 + 1);
});

test("rate limiter counts per address and resets each minute", () => {
  let now = 1_000_000;
  const limit = createRateLimiter({ auth: 2 }, () => now);
  limit("auth", "a"); limit("auth", "a"); limit("auth", "b");
  assert.throws(() => limit("auth", "a"), /too many requests/);
  now += 60_000;
  limit("auth", "a");
});

test("client address ignores forwarded entries that no trusted proxy wrote", () => {
  const req = { socket: { remoteAddress: "10.0.0.1" },
    headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9" } };
  assert.equal(clientAddress(req, 0), "10.0.0.1");
  assert.equal(clientAddress(req, 1), "203.0.113.9");
});

test("auth endpoints are limited over HTTP", async () => {
  const limited = createCoreServer({ db, rateLimits: { auth: 1, api: 100 } });
  await new Promise((r) => limited.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${limited.address().port}/api/auth/otp/request`;
  const hit = () => fetch(url, { method: "POST", body: "{}" });
  assert.equal((await hit()).status, 400);
  assert.equal((await hit()).status, 429);
  limited.close();
});
