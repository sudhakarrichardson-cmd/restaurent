// Phase 3 online payment, refunds, and orders taken while offline.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { standIn } from "../services/core-mcp/src/payment-provider.mjs";
import { startCore } from "./helpers/core.mjs";

let t;
before(async () => { t = await startCore(); });
after(() => t.close());
const webhook = async ({ headers, rawBody }) => {
  const res = await fetch(`${t.base}/payments/webhook`, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: rawBody });
  return { status: res.status, body: await res.json() };
};
const online = (qty = 1) => t.ok("order_place", t.order("Paneer Butter Masala", qty, { paymentMethod: "online_now" }), "customer");
const pay = async (orderId) => {
  const a = await t.ok("payment_online_start", { orderId }, "customer");
  await t.ok("payment_test_complete", { attemptId: a.attemptId, outcome: "paid" }, "customer");
  return a;
};
const status = (orderId, who = "owner") => t.ok("order_status", { orderId }, who);

test("pay online: only the company's signed message makes an order paid, and only once", async () => {
  const placed = await online();
  await t.refused("order_accept", { orderId: placed.orderId }, "cashier", "PAYMENT_PENDING");
  const a = await t.ok("payment_online_start", { orderId: placed.orderId }, "customer");
  assert.equal(a.amountPaise, 21900);
  assert.equal(a.testMode, true);
  // Asked twice: the same payment, not two.
  assert.equal((await t.ok("payment_online_start", { orderId: placed.orderId }, "customer")).attemptId, a.attemptId);

  const ref = `test_order_${a.attemptId}`;
  const paid = standIn.message({ kind: "payment_paid", ref, paymentRef: "p1", amountPaise: 21900 });
  assert.equal((await webhook({ ...paid, headers: { "x-payment-signature": "0".repeat(64) } })).status, 401);
  assert.equal((await webhook({ ...paid, rawBody: paid.rawBody.replace("21900", "1") })).status, 401);
  assert.equal((await status(placed.orderId)).paymentState, "payment_pending");
  assert.equal((await webhook(standIn.message({ kind: "payment_paid", ref: "nobody", paymentRef: "x", amountPaise: 1 }))).status, 404);
  assert.equal((await webhook(paid)).body.data.outcome, "paid");
  assert.equal((await webhook(paid)).body.data.outcome, "duplicate");
  const now = await status(placed.orderId, "customer");
  assert.equal(now.paymentState, "paid");
  assert.equal(now.collectAmountPaise, 0);
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
});

test("a failed payment can be tried again", async () => {
  const placed = await online();
  const a = await t.ok("payment_online_start", { orderId: placed.orderId }, "customer");
  await t.ok("payment_test_complete", { attemptId: a.attemptId, outcome: "failed" }, "customer");
  const b = await pay(placed.orderId);
  assert.notEqual(a.attemptId, b.attemptId);
  assert.equal((await status(placed.orderId)).paymentState, "paid");
});

test("rejected after paying: everything goes back by itself; paid too late: also", async () => {
  const placed = await online();
  await pay(placed.orderId);
  await t.ok("order_reject", { orderId: placed.orderId, reason: "gas finished" }, "cashier");
  const after = await status(placed.orderId, "customer");
  assert.equal(after.paymentState, "refunded");
  assert.deepEqual(after.refunds.map((r) => [r.amountPaise, r.state, r.creditNote]), [[21900, "done", null]]);

  const late = await online();
  const a = await t.ok("payment_online_start", { orderId: late.orderId }, "customer");
  await t.ok("order_cancel_request", { orderId: late.orderId, reason: "changed my mind" }, "customer");
  await t.ok("payment_test_complete", { attemptId: a.attemptId, outcome: "paid" }, "customer");
  assert.equal((await status(late.orderId)).refunds[0].state, "done");
});

test("a refund of one plate: credit note, tax taken back, and never more than was paid", async () => {
  const placed = await online(3);
  await pay(placed.orderId);
  const accepted = await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  const one = { orderId: placed.orderId, lines: [{ lineIndex: 0, qty: 1 }] };
  await t.refused("refund_quote", one, "cashier", "FORBIDDEN_SCOPE");
  const quote = await t.ok("refund_quote", one, "manager");
  assert.equal(quote.amountPaise, 21900);
  assert.equal(quote.creditNote, true);
  const ask = { ...one, reason: "one plate was cold", idempotencyKey: randomUUID() };
  const [r, again] = [await t.ok("refund_create", ask, "manager"), await t.ok("refund_create", ask, "manager")];
  assert.equal(r.id, again.id);
  assert.equal(r.state, "done");
  assert.match(r.creditNote.number, /CN/);
  assert.ok(r.creditNote.number.length <= 16);
  assert.equal(r.creditNote.against, accepted.invoice.number);
  assert.equal((await status(placed.orderId)).paymentState, "partially_refunded");
  const rest = await t.ok("refund_create", { orderId: placed.orderId, full: true, reason: "all cold" }, "owner");
  assert.equal(rest.amountPaise, 43800);
  assert.equal(Number(rest.creditNote.number.slice(-4)), Number(r.creditNote.number.slice(-4)) + 1);
  assert.equal((await status(placed.orderId)).paymentState, "refunded");
  assert.notEqual((await t.tool("refund_create", { orderId: placed.orderId, full: true, reason: "x" }, "owner")).body.ok, true);
});

test("once cooking has started, only the owner refunds", async () => {
  const placed = await online();
  await pay(placed.orderId);
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  await t.ok("order_kitchen_update", { orderId: placed.orderId, state: "preparing" }, "chef");
  await t.refused("refund_create", { orderId: placed.orderId, full: true, reason: "x" }, "manager", "FORBIDDEN_SCOPE");
  await t.ok("refund_create", { orderId: placed.orderId, full: true, reason: "x" }, "owner");
});

test("a cash refund waits until someone hands the money over", async () => {
  const placed = await t.ok("order_place", t.order("Paneer Butter Masala"), "customer");
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  await t.ok("payment_record", { orderId: placed.orderId, amountPaise: 21900, method: "cash", idempotencyKey: randomUUID() }, "cashier");
  await t.ok("order_cancel_request", { orderId: placed.orderId, reason: "guest left" }, "owner");
  const list = await t.ok("refund_list", { openOnly: true }, "cashier");
  const r = list.refunds.find((x) => x.orderId === placed.orderId);
  assert.equal(r.state, "pending");
  assert.equal(r.parts[0].method, "cash");
  assert.equal((await t.ok("refund_settle", { partId: r.parts[0].id }, "manager")).state, "done");
});

test("the company refuses a refund: it stays in the list and can be sent again", async () => {
  const placed = await online();
  await pay(placed.orderId);
  process.env.PAYMENT_STANDIN_REFUND = "fail";
  await t.ok("order_reject", { orderId: placed.orderId, reason: "closed" }, "cashier");
  delete process.env.PAYMENT_STANDIN_REFUND;
  const [r] = (await t.ok("refund_list", { openOnly: true }, "owner")).refunds;
  assert.equal(r.state, "failed");
  assert.equal((await t.ok("refund_retry", { refundId: r.id }, "owner")).state, "done");
});

test("an online order nobody pays for leaves the queue", async () => {
  const placed = await online();
  await t.sql("UPDATE restaurent.orders SET created_at = now() - interval '31 minutes' WHERE id = $1", [placed.orderId]);
  await t.ok("order_queue", {}, "cashier");
  assert.equal((await status(placed.orderId)).state, "cancelled");
});

test("online payment is only offered when it is switched on and connected", async () => {
  assert.equal((await t.ok("get_tenant_config", { tenantSlug: t.seed.tenantSlug })).onlinePayment.ready, true);
  await t.setConfig({ modules: { online_payment: false } });
  await t.refused("order_place", t.order("Paneer Butter Masala", 1, { paymentMethod: "online_now" }), "customer", "VALIDATION_ERROR");
  await t.setConfig({ modules: { online_payment: true } });
});

// --------------------------------------------------------------- offline --
let n = 0;
const taken = (extra = {}, order = {}) => {
  n += 1;
  return { offlineKey: randomUUID(), offlineNumber: `OFF-A1-${n}`, capturedAt: new Date(Date.now() - 3_600_000).toISOString(),
    order: { entry: "walk_in", orderType: "takeaway", paymentMethod: "pay_at_counter",
      lines: [{ itemId: t.dish("Paneer Butter Masala").id, qty: 2 }], paymentCollected: { method: "cash" }, ...order },
    shown: { totalPaise: 43800, deliveryPaise: 0, lines: [{ name: "Paneer Butter Masala", unitPricePaise: 21900 }] },
    kotPrinted: true, handedOver: false, ...extra };
};
const setPrice = (itemId, pricePaise) => t.ok("menu_item_update", { itemId, pricePaise }, "owner");

test("an offline order becomes one order, however often it is sent", async () => {
  const o = taken();
  const [a, b] = await Promise.all([t.ok("offline_order_sync", o, "cashier"), t.ok("offline_order_sync", o, "cashier")]);
  assert.equal(a.status, "synced");
  assert.equal(a.order.orderId, b.order.orderId);
  // Also when someone else is signed in by then.
  assert.equal((await t.ok("offline_order_sync", o, "owner")).order.orderId, a.order.orderId);
  assert.equal(a.order.paymentState, "paid");
  assert.equal(a.order.offline.number, o.offlineNumber);
  assert.equal(a.order.createdAt, o.capturedAt);
  const kot = (await t.ok("kot_list", {}, "chef")).orders.find((k) => k.orderId === a.order.orderId);
  assert.equal(kot.alreadyPrinted, true);
  assert.equal(kot.offlineNumber, o.offlineNumber);
  const done = await t.ok("offline_order_sync", taken({ handedOver: true }), "cashier");
  assert.equal(done.order.state, "picked_up");
  await t.refused("offline_order_sync", taken(), "chef", "FORBIDDEN_SCOPE");
});

test("price changed meanwhile: kept for the owner, who keeps the old price", async () => {
  const id = t.dish("Paneer Butter Masala").id;
  await setPrice(id, 25000);
  const o = taken();
  const res = await t.ok("offline_order_sync", o, "cashier");
  assert.equal(res.status, "conflict");
  assert.equal(res.conflict.code, "PRICE_CHANGED");
  assert.equal(res.conflict.shownTotalPaise, 43800);
  assert.equal(res.conflict.serverTotalPaise, 50000);
  assert.equal((await t.ok("offline_order_sync", o, "cashier")).conflict.id, res.conflict.id);
  await t.refused("offline_conflict_resolve", { conflictId: res.conflict.id, action: "as_taken" }, "cashier", "FORBIDDEN_SCOPE");
  const solved = await t.ok("offline_conflict_resolve", { conflictId: res.conflict.id, action: "as_taken" }, "owner");
  assert.equal(solved.order.totalPaise, 43800);
  assert.equal(solved.order.paymentState, "paid");
  assert.equal((await t.ok("offline_order_sync", o, "cashier")).status, "synced");

  const p = await t.ok("offline_order_sync", taken(), "cashier");
  const today = await t.ok("offline_conflict_resolve", { conflictId: p.conflict.id, action: "current_price" }, "manager");
  assert.equal(today.order.totalPaise, 50000);
  // Only the 438 rupees the customer really paid are booked.
  assert.equal(today.order.collectAmountPaise, 6200);
  await setPrice(id, 21900);
});

test("the answer got lost, not the order: it does not become two orders", async () => {
  const o = taken();
  const sent = await t.ok("order_manual_create", { ...o.order, entrySurface: "android_app",
    idempotencyKey: `offline:${o.offlineKey}` }, "cashier");
  const res = await t.ok("offline_order_sync", o, "owner");
  assert.equal(res.status, "synced");
  assert.equal(res.replayed, true);
  assert.equal(res.order.orderId, sent.orderId);
  const [found] = (await t.ok("order_queue", { orderNumber: sent.orderNumber }, "cashier")).orders;
  assert.equal(found.orderId, sent.orderId);
});

test("dish gone, module off, too old: never lost, and dropped only with a reason", async () => {
  const id = t.dish("Paneer Butter Masala").id;
  await t.ok("menu_item_availability_set", { itemId: id, isAvailable: false }, "owner");
  const gone = await t.ok("offline_order_sync", taken(), "cashier");
  assert.equal(gone.status, "conflict");
  assert.equal((await t.ok("offline_conflict_resolve", { conflictId: gone.conflict.id, action: "as_taken" }, "manager")).order.totalPaise, 43800);
  await t.ok("menu_item_availability_set", { itemId: id, isAvailable: true }, "owner");

  const old = taken({ capturedAt: "2026-01-01T10:00:00Z" });
  const res = await t.ok("offline_order_sync", old, "cashier");
  assert.equal(res.conflict.code, "TOO_OLD");
  await t.refused("offline_conflict_resolve", { conflictId: res.conflict.id, action: "discard" }, "owner", "VALIDATION_ERROR");
  await t.ok("offline_conflict_resolve", { conflictId: res.conflict.id, action: "discard", reason: "test order" }, "owner");
  assert.equal((await t.ok("offline_order_sync", old, "cashier")).status, "discarded");
  assert.equal((await t.ok("offline_conflict_list", {}, "cashier")).open, 0);
});

test("a phone clock that runs ahead does not move the sale to tomorrow", async () => {
  const res = await t.ok("offline_order_sync", taken({ capturedAt: new Date(Date.now() + 86_400_000).toISOString() }), "cashier");
  assert.ok(new Date(res.order.createdAt) <= new Date());
});

test("Core's own database role cannot call the internal functions", async () => {
  const rows = await t.sql(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'restaurent_app' AND (p.proname LIKE 'internal%' OR p.proname IN ('module_on'))
        AND has_function_privilege('restaurent_core', p.oid, 'EXECUTE')`);
  assert.deepEqual(rows, []);
});
