// Dine-in: tables, rounds, split bills and orders from the code on the table.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { startCore } from "./helpers/core.mjs";

let t, tables;
const set = (v, ...names) => t.setConfig({ modules: Object.fromEntries(names.map((n) => [n, v])) });
const lines = (...list) => list.map(([name, qty = 1]) => ({ itemId: t.dish(name).id, qty }));
const send = (table, list, extra = {}) => t.ok("table_order", { tableId: table.id, lines: lines(...list), idempotencyKey: randomUUID(), ...extra }, "cashier");
const sum = (b) => b.items.reduce((s, i) => s + i.unitPricePaise * i.qty, 0);
const stock = async (name) => Number((await t.sql("SELECT qty_on_hand AS q FROM restaurent.stock_item WHERE name = $1", [name]))[0].q);
before(async () => {
  t = await startCore();
  await set(false, "dine_in", "discounts", "coupons", "loyalty", "price_rules", "menu_choices");
  await t.sql("UPDATE restaurent.menu_session SET starts_at = '00:00', ends_at = '23:59'");
});
after(() => t.close());

test("switched off: no tables, and nobody can order 'dine_in' by hand", async () => {
  await t.refused("table_board", {}, "cashier", "MODULE_DISABLED");
  await t.refused("table_guest_info", { tenantSlug: t.seed.tenantSlug, table: "x".repeat(24) }, null, "MODULE_DISABLED");
  await t.refused("cart_quote", { ...t.order("Masala Dosa"), orderType: "dine_in", _table: true }, "cashier", "VALIDATION_ERROR");
  await set(true, "dine_in");
  await t.refused("order_manual_create", { ...t.order("Masala Dosa"), orderType: "dine_in", entry: "walk_in", entrySurface: "android_app" }, "cashier", "VALIDATION_ERROR");
  ({ tables } = await t.ok("table_board", {}, "cashier"));
  assert.ok(tables.length >= 5);
});

test("rounds: food can be added, the kitchen gets only what is new", async () => {
  const [a] = tables, batter = await stock("Dosa batter");
  const key = randomUUID();
  const first = await send(a, [["Masala Dosa", 2]], { guests: 2, idempotencyKey: key });
  assert.equal((await send(a, [["Masala Dosa", 2]], { guests: 2, idempotencyKey: key })).items.length, 1, "the same tap again");
  await t.refused("table_order", { tableId: a.id, lines: lines(["Masala Dosa", 3]), idempotencyKey: key }, "cashier", "IDEMPOTENCY_CONFLICT");
  const ticket = async (round) => (await t.ok("kot_list", {}, "chef")).orders.find((o) => o.orderNumber === first.orderNumber && o.round === round);
  const one = await ticket(1);
  assert.deepEqual([one.tableName, one.items.length, one.orderType], [a.name, 1, "dine_in"]);
  await t.ok("order_kitchen_update", { orderId: one.orderId, state: "ready" }, "chef");
  const second = await send(a, [["Filter Coffee", 2]]);
  assert.equal(second.orderId, first.orderId);
  assert.equal(second.items.length, 2);
  assert.equal(second.quote.subtotal_before_discount_paise, sum(second));
  assert.equal(second.totalPaise, second.quote.grand_total_paise);
  assert.equal((await ticket(1)).state, "ready");
  assert.deepEqual((await ticket(2)).items.map((i) => i.name), ["Filter Coffee"]);
  assert.doesNotMatch(JSON.stringify(await t.ok("kot_list", {}, "chef")), /paise/i);
  assert.equal(await stock("Dosa batter"), batter - 0.4);
  await t.ok("table_ticket_served", { ticketId: one.orderId }, "cashier");
  assert.equal(await ticket(1), undefined);
  assert.ok(!(await t.ok("order_queue", {}, "cashier")).orders.some((o) => o.orderId === first.orderId), "not among the online orders");
  for (const [tool, input] of [["order_cancel_request", { reason: "x" }], ["order_delivery_update", { state: "picked_up" }]]) {
    await t.refused(tool, { orderId: first.orderId, ...input }, "owner", "STATE_CONFLICT");
  }
});

test("taking off: cashier before cooking, later the manager; stock comes back only for raw food", async () => {
  const [, b] = tables;
  const start = await stock("Dosa batter");
  const bill = await send(b, [["Masala Dosa", 3], ["Filter Coffee"]]);
  const dosa = bill.items.find((i) => i.name === "Masala Dosa");
  await t.refused("table_item_void", { orderItemId: dosa.orderItemId, qty: 1 }, "cashier", "VALIDATION_ERROR");
  await t.refused("table_item_void", { orderItemId: dosa.orderItemId, qty: 9, reason: "x" }, "cashier", "VALIDATION_ERROR");
  const less = await t.ok("table_item_void", { orderItemId: dosa.orderItemId, qty: 1, reason: "ordered 2" }, "cashier");
  assert.equal(less.quote.subtotal_before_discount_paise, sum(less));
  assert.ok(Math.abs(await stock("Dosa batter") - (start - 0.4)) < 1e-9);
  assert.equal((await t.ok("kot_list", {}, "chef")).cancelled[0].name, "Masala Dosa");
  await t.ok("order_kitchen_update", { orderId: bill.ticketId, state: "preparing" }, "chef");
  await t.refused("table_item_void", { orderItemId: dosa.orderItemId, reason: "burnt" }, "cashier", "FORBIDDEN_SCOPE");
  await t.ok("table_item_void", { orderItemId: dosa.orderItemId, reason: "burnt" }, "manager");
  assert.ok(Math.abs(await stock("Dosa batter") - (start - 0.4)) < 1e-9, "cooked food is gone");
  const coffee = bill.items.find((i) => i.name === "Filter Coffee");
  const empty = await t.ok("table_item_void", { orderItemId: coffee.orderItemId, reason: "left" }, "manager");
  assert.equal(empty.state, "cancelled");
  assert.equal(empty.invoice, null);
});

test("split by dishes, then evenly by payments; the invoice comes with the bill", async () => {
  const [, , c] = tables;
  const bill = await send(c, [["Masala Dosa", 3], ["Filter Coffee", 2]]);
  const dosa = bill.items.find((i) => i.name === "Masala Dosa");
  await t.refused("table_split", { orderId: bill.orderId, items: bill.items.map((i) => ({ orderItemId: i.orderItemId })) }, "cashier", "VALIDATION_ERROR");
  const { bills: [left, right] } = await t.ok("table_split", { orderId: bill.orderId, items: [{ orderItemId: dosa.orderItemId, qty: 1 }] }, "cashier");
  assert.equal(sum(left) + sum(right), sum(bill));
  assert.equal(right.totalPaise, right.quote.grand_total_paise);
  await t.refused("table_order", { tableId: c.id, lines: lines(["Filter Coffee"]) }, "cashier", "STATE_CONFLICT"); // which bill?
  await t.refused("payment_record", { orderId: left.orderId, amountPaise: 100 }, "cashier", "STATE_CONFLICT");
  assert.equal(left.invoice, null);
  const made = await t.ok("table_bill", { orderId: left.orderId, expectedTotalPaise: left.totalPaise }, "cashier");
  assert.ok(made.invoice?.number && made.billedAt);
  const third = Math.floor(made.totalPaise / 3);
  await t.ok("payment_record", { orderId: made.orderId, amountPaise: third, method: "upi" }, "cashier");
  await t.ok("payment_record", { orderId: made.orderId, amountPaise: third }, "cashier");
  assert.equal((await t.ok("table_bill_get", { orderId: made.orderId }, "cashier")).state, "accepted");
  await t.ok("payment_record", { orderId: made.orderId, amountPaise: made.totalPaise - 2 * third }, "cashier");
  const paid = await t.ok("table_bill_get", { orderId: made.orderId }, "cashier");
  assert.deepEqual([paid.state, paid.paymentState, paid.payments.length], ["picked_up", "paid", 3]);
  await t.refused("table_item_void", { orderItemId: paid.items[0].orderItemId, reason: "x" }, "owner", "STATE_CONFLICT");
  // Another coffee goes on the bill that is still open.
  assert.equal((await send(c, [["Filter Coffee"]])).orderId, right.orderId);
  // Food stays with the kitchen even though the first bill is paid.
  assert.ok((await t.ok("kot_list", {}, "chef")).orders.some((o) => o.ticketId === bill.ticketId));
});

test("bill with discount, coupon and points; food after the bill starts a new one", async () => {
  const [, , , d] = tables;
  await set(true, "discounts", "coupons", "loyalty");
  await t.setConfig({ discounts: { cashierMaxPercent: 10 }, loyalty: { pointsPer100: 10, minPoints: 1 } });
  await t.ok("coupon_save", { code: "TABLE10", percentBp: 1000 }, "owner");
  const bill = await send(d, [["Masala Dosa", 2]]);
  const ask = { orderId: bill.orderId, discount: { percentBp: 1000, reason: "regular" }, couponCode: "TABLE10", customerPhone: DEMO_PHONES.customer };
  const look = await t.ok("table_bill", { ...ask, preview: true }, "cashier");
  assert.equal(look.quote.discount.parts.length, 2);
  await t.refused("table_bill", { orderId: bill.orderId, couponCode: "NOPE", preview: true }, "cashier", "COUPON_INVALID");
  assert.equal((await t.ok("table_bill_get", { orderId: bill.orderId }, "cashier")).billedAt, null);
  await t.refused("table_bill", { ...ask, expectedTotalPaise: 1 }, "cashier", "PRICE_CHANGED");
  const made = await t.ok("table_bill", { ...ask, expectedTotalPaise: look.quote.grand_total_paise }, "cashier");
  assert.equal(made.totalPaise, look.quote.grand_total_paise);
  assert.equal(made.items.reduce((s, i) => s + i.lineTotalPaise, 0) > 0, true);
  const next = await send(d, [["Filter Coffee"]]);
  assert.notEqual(next.orderId, made.orderId);
  await t.ok("payment_record", { orderId: made.orderId, amountPaise: made.totalPaise }, "cashier");
  assert.equal((await t.ok("loyalty_get", { phone: DEMO_PHONES.customer }, "cashier")).points, Math.floor(made.totalPaise / 1000));
  // Move the new one to another table, then it was all a mistake.
  const moved = await t.ok("table_move", { orderId: next.orderId, tableId: tables[4].id }, "cashier");
  assert.equal(moved.tableName, tables[4].name);
  await t.refused("table_cancel", { orderId: next.orderId, reason: "mistake" }, "cashier", "FORBIDDEN_SCOPE");
  await t.ok("table_cancel", { orderId: next.orderId, reason: "mistake" }, "manager");
  assert.ok(!(await t.ok("kot_list", {}, "chef")).orders.some((o) => o.ticketId === next.ticketId));
});

test("cancelling after the bill gives the coupon and the money back", async () => {
  const e = tables[4];
  const bill = await send(e, [["Masala Dosa", 2]]);
  const made = await t.ok("table_bill", { orderId: bill.orderId, couponCode: "TABLE10" }, "cashier");
  await t.ok("payment_record", { orderId: made.orderId, amountPaise: 1000 }, "cashier");
  await t.ok("table_cancel", { orderId: made.orderId, reason: "wrong table" }, "owner");
  const [{ released_at: released }] = await t.sql("SELECT released_at FROM restaurent.coupon_use WHERE order_id = $1", [made.orderId]);
  assert.ok(released);
  const [{ n }] = await t.sql("SELECT count(*)::int AS n FROM restaurent.refund WHERE order_id = $1", [made.orderId]);
  assert.equal(n, 1);
});

test("guests: ask with the code on the table, staff decide", async () => {
  const e = tables[4], slug = { tenantSlug: t.seed.tenantSlug };
  await t.setConfig({ dineIn: { guestOrders: false, shopUrl: "http://192.168.1.5:8080" } });
  await t.refused("table_code", { tableId: e.id, renew: true }, "cashier", "FORBIDDEN_SCOPE");
  const { url } = await t.ok("table_code", { tableId: e.id, renew: true }, "manager");
  const table = new URL(url).searchParams.get("table");
  assert.match(url, /^http:\/\/192\.168\.1\.5:8080\/r\//);
  await t.refused("table_guest_info", { ...slug, table }, null, "NOT_FOUND"); // guests may not order yet
  await t.setConfig({ dineIn: { guestOrders: true } });
  assert.equal((await t.ok("table_guest_info", { ...slug, table })).tableName, e.name);
  const ask = (list, extra = {}) => t.tool("table_guest_order", { ...slug, table, lines: lines(...list), ...extra });
  const key = randomUUID();
  const one = (await ask([["Masala Dosa", 2]], { name: "Ravi", idempotencyKey: key })).body.data;
  assert.equal((await ask([["Masala Dosa", 2]], { name: "Ravi", idempotencyKey: key })).body.data.ticketId, one.ticketId);
  assert.ok(!(await t.ok("kot_list", {}, "chef")).orders.some((o) => o.tableName === e.name), "the kitchen does not see it yet");
  const [request] = (await t.ok("table_board", {}, "cashier")).tables.find((x) => x.id === e.id).requests;
  assert.deepEqual([request.name, request.items[0].qty], ["Ravi", 2]);

  // The price the guest saw stands.
  await t.sql("UPDATE restaurent.menu_item SET price_paise = 99900 WHERE id = $1", [t.dish("Masala Dosa").id]);
  const { bill } = await t.ok("table_request_answer", { ticketId: one.ticketId, accept: true }, "cashier");
  assert.equal(bill.items[0].unitPricePaise, t.dish("Masala Dosa").pricePaise);
  await t.refused("table_request_answer", { ticketId: one.ticketId, accept: true }, "manager", "STATE_CONFLICT");
  const two = (await ask([["Filter Coffee"]])).body.data;
  await t.refused("table_bill", { orderId: bill.orderId }, "cashier", "STATE_CONFLICT");
  await t.refused("table_request_answer", { ticketId: two.ticketId, accept: false }, "cashier", "VALIDATION_ERROR");
  await t.ok("table_request_answer", { ticketId: two.ticketId, accept: false, reason: "coffee is finished" }, "cashier");
  const seen = await t.ok("table_guest_status", { ...slug, table, ticketIds: [one.ticketId, two.ticketId] });
  assert.deepEqual(seen.requests.map((r) => [r.state, r.reason]).sort(), [["accepted", null], ["rejected", "coffee is finished"]]);

  const all = await Promise.all(Array.from({ length: 7 }, () => ask([["Filter Coffee"]])));
  assert.equal(all.filter((r) => r.body.ok).length, 5, "at most five may wait");
  await t.ok("table_code", { tableId: e.id, renew: true }, "owner");
  await t.refused("table_guest_order", { ...slug, table, lines: lines(["Filter Coffee"]) }, null, "NOT_FOUND");
  await t.refused("table_board", {}, "customer", "FORBIDDEN_SCOPE");
});

test("the add-on cannot be switched off while a table still eats", async () => {
  const { configVersion } = await t.ok("get_tenant_config", {}, "owner");
  await t.refused("config_update", { expectedVersion: configVersion, changes: { modules: { dine_in: false } } }, "owner", "STATE_CONFLICT");
});
