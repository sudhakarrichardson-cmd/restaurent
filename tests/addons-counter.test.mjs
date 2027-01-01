// Counter and kitchen add-ons: each one off, then on.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { startCore } from "./helpers/core.mjs";

let t;
const on = (...names) => t.setConfig({ modules: Object.fromEntries(names.map((n) => [n, true])) });
const off = (...names) => t.setConfig({ modules: Object.fromEntries(names.map((n) => [n, false])) });
const sale = (extra = {}, who = "cashier", qty = 2) => ["order_manual_create",
  { ...t.order("Masala Dosa", qty), entry: "walk_in", entrySurface: "android_app", ...extra }, who];
before(async () => {
  t = await startCore();
  await off("discounts", "day_close", "pause_orders", "coupons", "loyalty", "price_rules", "menu_choices", "dine_in");
});
after(() => t.close());

test("switched off: no add-on tool works and nothing changes", async () => {
  await t.refused("orders_pause_set", { minutes: 10 }, "cashier", "MODULE_DISABLED");
  await t.refused("discount_approve", { maxPercentBp: 1000 }, "owner", "MODULE_DISABLED");
  await t.refused("cash_day_open", { openingPaise: 0 }, "cashier", "MODULE_DISABLED");
  await t.refused(...sale({ discount: { percentBp: 100, reason: "x" } }, "owner"), "MODULE_DISABLED");
  assert.equal((await t.ok("get_tenant_config", { tenantSlug: t.seed.tenantSlug })).pausedUntil, null);
});

test("discount: within the limit, with a code, and never without a reason", async () => {
  await on("discounts");
  await t.setConfig({ discounts: { cashierMaxPercent: 5, managerMaxPercent: 20 } });
  const full = (await t.ok("cart_quote", t.order("Masala Dosa", 2), "cashier")).quote;
  await t.refused(...sale({ discount: { percentBp: 500 } }), "VALIDATION_ERROR");
  await t.refused(...sale({ discount: { percentBp: 500, amountPaise: 5, reason: "x" } }), "VALIDATION_ERROR");
  const small = await t.ok(...sale({ discount: { percentBp: 500, reason: "late food" } }));
  assert.equal(small.quote.discount.amount_paise, Math.round(full.subtotal_before_discount_paise * 0.05));
  assert.equal(small.quote.discount.parts[0].kind, "staff");
  assert.equal(small.totalPaise, small.quote.grand_total_paise);

  const quoted = await t.ok("cart_quote", { ...t.order("Masala Dosa", 2), discount: { percentBp: 1500, reason: "regular" } }, "cashier");
  assert.equal(quoted.approvalNeeded, true);
  await t.refused(...sale({ discount: { percentBp: 1500, reason: "regular" } }), "APPROVAL_NEEDED");
  // An amount counts as the percentage it is.
  await t.refused(...sale({ discount: { amountPaise: 5000, reason: "regular" } }), "APPROVAL_NEEDED");
  await t.refused("discount_approve", { maxPercentBp: 1500 }, "cashier", "FORBIDDEN_SCOPE");
  await t.refused("discount_approve", { maxPercentBp: 2500 }, "manager", "FORBIDDEN_SCOPE");
  const { code } = await t.ok("discount_approve", { maxPercentBp: 1500 }, "manager");
  assert.match(code, /^\d{6}$/);
  await t.refused(...sale({ discount: { percentBp: 1600, reason: "regular", approvalCode: code } }), "APPROVAL_INVALID");
  await t.ok(...sale({ discount: { percentBp: 1500, reason: "regular", approvalCode: code } }));
  await t.refused(...sale({ discount: { percentBp: 1500, reason: "regular", approvalCode: code } }), "APPROVAL_INVALID");
  const [{ n }] = await t.sql("SELECT count(*)::int AS n FROM restaurent.discount_approval WHERE code_hmac LIKE '%' || $1 || '%'", [code]);
  assert.equal(n, 0, "the code itself is not stored");
  await t.ok(...sale({ discount: { percentBp: 2000, reason: "owner's guest" } }, "manager"));
});

test("discount: a free meal is paid, and customers cannot discount themselves", async () => {
  const free = await t.ok(...sale({ discount: { percentBp: 10000, reason: "apology" } }, "owner"));
  assert.equal(free.totalPaise, 0);
  assert.equal(free.paymentState, "paid");
  await t.refused("cart_quote", { ...t.order("Masala Dosa"), discount: { percentBp: 100, reason: "me" } }, "customer", "FORBIDDEN_SCOPE");
});

test("discount: wrong codes cannot be guessed on and on", async () => {
  for (let i = 0; i < 3; i++) { // two wrong ones above count too
    await t.refused(...sale({ discount: { percentBp: 1500, reason: "r", approvalCode: "000000" } }), "APPROVAL_INVALID");
  }
  await t.refused(...sale({ discount: { percentBp: 1500, reason: "r", approvalCode: "000000" } }), "RATE_LIMITED");
});

test("pause: customers wait, staff and booked times go on", async () => {
  await on("pause_orders");
  const { pausedUntil } = await t.ok("orders_pause_set", { minutes: 30, reason: "wedding party" }, "cashier");
  const seen = await t.ok("get_tenant_config", { tenantSlug: t.seed.tenantSlug });
  assert.equal(seen.pausedUntil, pausedUntil);
  assert.doesNotMatch(JSON.stringify(seen), /wedding/);
  await t.sql("UPDATE restaurent.menu_session SET starts_at = '00:00', ends_at = '23:59'");
  await t.refused("order_place", t.order("Masala Dosa", 2), "customer", "ORDERS_PAUSED");
  await t.ok(...sale());
  await off("pause_orders");
  await t.ok("order_place", t.order("Masala Dosa", 2), "customer");
  await on("pause_orders");
  assert.equal((await t.ok("orders_pause_set", { minutes: 0 }, "manager")).pausedUntil, null);
  await t.ok("order_place", t.order("Masala Dosa", 2), "customer");
  await t.refused("orders_pause_set", { minutes: 10 }, "chef", "FORBIDDEN_SCOPE");
});

test("day close: counts cash, the cashier is not told the difference", async () => {
  await on("day_close");
  await t.refused("cash_day_close", { countedPaise: 0 }, "cashier", "STATE_CONFLICT");
  const opened = await t.ok("cash_day_open", { openingPaise: 100000 }, "cashier");
  assert.equal(opened.open.summary, undefined);
  await t.refused("cash_day_open", { openingPaise: 100000 }, "manager", "STATE_CONFLICT");
  const cash = await t.ok(...sale({ paymentCollected: { method: "cash" } }));
  const upi = await t.ok(...sale({ paymentCollected: { method: "upi" } }));
  const key = randomUUID();
  await t.ok("cash_day_move", { amountPaise: -20000, reason: "milk", idempotencyKey: key }, "cashier");
  await t.ok("cash_day_move", { amountPaise: -20000, reason: "milk", idempotencyKey: key }, "cashier");
  const { open } = await t.ok("cash_day_status", {}, "manager");
  assert.equal(open.summary.expectedPaise, 100000 + cash.totalPaise - 20000);
  assert.equal(open.summary.upiSalesPaise, upi.totalPaise);
  const closed = await t.ok("cash_day_close", { countedPaise: 100000, note: "short" }, "cashier");
  assert.deepEqual(Object.keys(closed).sort(), ["countedPaise", "id"]);
  await t.refused("cash_day_list", {}, "cashier", "FORBIDDEN_SCOPE");
  const [day] = (await t.ok("cash_day_list", {}, "owner")).days;
  assert.equal(day.differencePaise, 100000 - (80000 + cash.totalPaise));
  assert.equal(day.note, "short");
  assert.equal((await t.ok("cash_day_status", {}, "owner")).open, null);
});

test("kitchen: tickets say since when they wait, without prices", async () => {
  const list = await t.ok("kot_list", {}, "chef");
  assert.ok(list.orders.length && Date.parse(list.now));
  for (const o of list.orders) assert.ok(Date.parse(o.kitchenAt) <= Date.parse(list.now) + 1000);
  assert.doesNotMatch(JSON.stringify(list), /paise/i);
});

test("settings are checked", async () => {
  await t.setConfig({ upi: { id: "rkdhaba@okbank", payeeName: "RK Dhaba" }, kitchen: { warnMinutes: 10, lateMinutes: 20, sound: true } });
  const { public: config } = await t.ok("get_tenant_config", {}, "owner");
  assert.deepEqual(config.upi, { id: "rkdhaba@okbank", payee_name: "RK Dhaba" });
  for (const changes of [{ upi: { id: "no-at-sign" } }, { upi: { id: "a@b&am=1" } }, { discounts: { cashierMaxPercent: 101 } },
    { dineIn: { shopUrl: "http://evil.example" } }, { kitchen: { beep: true } }]) {
    const { configVersion } = await t.ok("get_tenant_config", {}, "owner");
    await t.refused("config_update", { expectedVersion: configVersion, changes }, "owner", "VALIDATION_ERROR");
  }
});
