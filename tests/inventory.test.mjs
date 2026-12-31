// Phase 3 stock and purchase orders: what a sale takes out, the low-stock
// alert, a draft purchase order, the owner's yes, and the delivery.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startCore } from "./helpers/core.mjs";

let t;
before(async () => { t = await startCore(); });
after(() => t.close());
const item = async (name, who = "owner") => (await t.ok("stock_list", {}, who)).items.find((i) => i.name === name);
const sell = async (name, qty = 1, extra = {}) => {
  const placed = await t.ok("order_place", t.order(name, qty, extra), "customer");
  return t.ok("order_accept", { orderId: placed.orderId }, "cashier");
};
const keys = (value) => (value && typeof value === "object"
  ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)]) : []);
const noPrices = (value) => assert.deepEqual(keys(value).filter((k) => /price|cost|value|total|margin/i.test(k)), []);

test("a sale takes its stock out at acceptance, and a cancelled one brings it back", async () => {
  const before = (await item("Paneer")).qty;
  const placed = await t.ok("order_place", t.order("Paneer Butter Masala"), "customer");
  assert.equal((await item("Paneer")).qty, before);
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  assert.equal((await item("Paneer")).qty, 1.9);
  await t.ok("order_cancel_request", { orderId: placed.orderId, reason: "guest left" }, "owner");
  assert.equal((await item("Paneer")).qty, before);
});

test("a size with its own amount uses that, not the dish's", async () => {
  const chicken = (await item("Chicken")).qty;
  const family = t.dish("Chicken Biryani").variants.find((v) => v.name === "Family Pack");
  const placed = await t.ok("order_place", { ...t.order("Chicken Biryani"),
    lines: [{ itemId: t.dish("Chicken Biryani").id, variantId: family.id, qty: 2 }] }, "customer");
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  assert.equal((await item("Chicken")).qty, chicken - 1.5);
});

test("low stock: alert, one draft, owner confirms, goods arrive", async () => {
  assert.equal((await item("Paneer")).low, false);
  await sell("Paneer Butter Masala");
  assert.equal((await item("Paneer")).low, true);
  const { drafts } = await t.ok("purchase_order_draft_low_stock", {}, "manager");
  assert.equal(drafts.length, 1);
  noPrices(drafts);
  const [draft] = drafts;
  assert.equal(draft.state, "draft");
  assert.equal(draft.source, "low_stock");
  assert.deepEqual(draft.lines.map((l) => [l.name, l.qty]), [["Paneer", 5]]);
  // Already on a draft: not a second time.
  assert.deepEqual((await t.ok("purchase_order_draft_low_stock", {}, "manager")).drafts, []);
  // Goods cannot arrive on an order that the owner has not confirmed.
  await t.refused("purchase_order_receive", { purchaseOrderId: draft.id }, "manager", "STATE_CONFLICT");
  await t.refused("purchase_order_confirm", { purchaseOrderId: draft.id }, "manager", "FORBIDDEN_SCOPE");
  const [mine] = (await t.ok("purchase_order_list", { openOnly: true }, "owner")).purchaseOrders;
  assert.equal(mine.lines[0].lastBoughtPricePaise, 32000);
  const ordered = await t.ok("purchase_order_confirm", { purchaseOrderId: draft.id,
    prices: [{ lineId: mine.lines[0].id, boughtPricePaise: 34000 }] }, "owner");
  assert.equal(ordered.state, "ordered");
  assert.equal(ordered.totalPaise, 170000);
  await t.refused("purchase_order_save", { purchaseOrderId: draft.id,
    lines: [{ stockItemId: mine.lines[0].stockItemId, qty: 1 }] }, "manager", "STATE_CONFLICT");

  const idempotencyKey = randomUUID();
  const part = { purchaseOrderId: draft.id, lines: [{ lineId: mine.lines[0].id, qty: 2 }], idempotencyKey };
  assert.equal((await t.ok("purchase_order_receive", part, "manager")).state, "partially_received");
  assert.equal((await t.ok("purchase_order_receive", part, "manager")).lines[0].receivedQty, 2);
  assert.equal((await item("Paneer")).qty, 3.9);
  assert.equal((await t.ok("purchase_order_receive", { purchaseOrderId: draft.id }, "manager")).state, "received");
  const now = await item("Paneer");
  assert.equal(now.qty, 6.9);
  assert.equal(now.boughtPricePaise, 34000);
});

test("bought prices stay with the owner", async () => {
  for (const who of ["manager", "cashier", "chef"]) noPrices(await t.ok("stock_list", {}, who));
  await t.refused("stock_list", {}, "delivery", "FORBIDDEN_SCOPE");
  await t.refused("stock_list", {}, "customer", "FORBIDDEN_SCOPE");
  const paneer = await item("Paneer");
  noPrices(await t.ok("stock_item_get", { stockItemId: paneer.id }, "manager"));
  await t.refused("stock_item_save", { stockItemId: paneer.id, boughtPricePaise: 1 }, "manager", "FORBIDDEN_SCOPE");
  await t.refused("purchase_order_save", { lines: [{ stockItemId: paneer.id, qty: 1, boughtPricePaise: 1 }] },
    "manager", "FORBIDDEN_SCOPE");
  // The database itself holds the line, not just the answer.
  const [m] = await t.sql("SELECT id FROM restaurent.membership WHERE tenant_id = $1 AND role = 'manager'", [t.seed.tenantId]);
  const rows = await t.db.withClaims({ tenantId: t.seed.tenantId, branchId: t.seed.branchId, role: "manager",
    actorId: m.id }, (q) => q("SELECT * FROM restaurent.stock_cost"));
  assert.equal(rows.length, 0);
});

test("counting, wasting and using stock", async () => {
  const milk = await item("Milk");
  const move = (kind, qty, more = {}, who = "chef") => t.ok("stock_move", { stockItemId: milk.id, kind, qty, ...more }, who);
  assert.equal((await move("use", 1.5)).qtyAfter, milk.qty - 1.5);
  await t.refused("stock_move", { stockItemId: milk.id, kind: "waste", qty: 1 }, "chef", "VALIDATION_ERROR");
  await move("waste", 1, { reason: "went sour" });
  const idempotencyKey = randomUUID();
  await move("in", 5, { idempotencyKey }, "manager");
  assert.equal((await move("in", 5, { idempotencyKey }, "manager")).replayed, true);
  assert.equal((await move("count", 20, {}, "manager")).qtyAfter, 20);
  await t.refused("stock_move", { stockItemId: milk.id, kind: "count", qty: 1.2345 }, "manager", "VALIDATION_ERROR");
  const { movements } = await t.ok("stock_item_get", { stockItemId: milk.id }, "owner");
  assert.deepEqual(movements.slice(0, 4).map((m) => m.kind), ["count", "in", "waste", "use"]);
  // The history always adds up to the balance.
  const [sum] = await t.sql("SELECT sum(qty)::float AS total FROM restaurent.stock_movement WHERE stock_item_id = $1", [milk.id]);
  assert.equal(sum.total, 20);
});

test("a new stock item, and what a dish uses of it", async () => {
  const made = await t.ok("stock_item_save", { name: "Filter paper", unit: "pc", openingQty: 10,
    lowStockLevel: 2, supplierName: "New Supplier" }, "manager");
  assert.equal(made.qty, 10);
  await t.ok("menu_stock_set", { stockItemId: made.id, menuItemId: t.dish("Filter Coffee").id, qty: 1 }, "manager");
  await sell("Filter Coffee", 3);
  assert.equal((await item("Filter paper")).qty, 7);
  await t.refused("stock_item_save", { name: "filter PAPER", unit: "pc" }, "manager", "STATE_CONFLICT");
  await t.refused("stock_item_save", { stockItemId: made.id, unit: "kg" }, "manager", "STATE_CONFLICT");
});

test("stock and cost reports", async () => {
  const stock = await t.ok("report_stock", {}, "owner");
  const milk = stock.items.find((i) => i.name === "Milk");
  assert.equal(milk.closing, (await item("Milk")).qty);
  assert.ok(Math.abs(milk.opening + milk.in - milk.sold - milk.used - milk.wasted + milk.countDifference - milk.closing) < 1e-6);
  noPrices(await t.ok("report_stock", {}, "manager"));
  await t.refused("report_sales", {}, "manager", "FORBIDDEN_SCOPE");
  const sales = await t.ok("report_sales", {}, "owner");
  const paneer = sales.items.find((i) => i.name === "Paneer Butter Masala");
  assert.equal(paneer.qty, 1);
  // 0.2 kg at the price of the last delivery.
  assert.equal(paneer.boughtPaise, 6800);
  assert.equal(paneer.marginPaise, 21900 - 6800);
  assert.equal(sales.salesPaise, sales.days.reduce((a, d) => a + d.salesPaise, 0));
  const file = await t.ok("report_export", { report: "items" }, "owner");
  assert.match(file.content, /Paneer Butter Masala,,1,219,68,151/);
  await t.refused("report_export", { report: "items" }, "manager", "FORBIDDEN_SCOPE");
  assert.doesNotMatch((await t.ok("report_export", { report: "stock" }, "manager")).content, /Rs/);
});

test("a name that looks like a formula stays a name in the spreadsheet file", async () => {
  await t.ok("stock_item_save", { name: "=1+1,\"x\"", unit: "pc" }, "manager");
  assert.match((await t.ok("report_export", { report: "stock" }, "owner")).content, /\r\n"'=1\+1,""x""",pc/);
});

test("switched off: refused, and sales no longer touch stock", async () => {
  await t.setConfig({ modules: { inventory: false } });
  await t.refused("stock_list", {}, "owner", "MODULE_DISABLED");
  await sell("Paneer Butter Masala");
  await t.setConfig({ modules: { inventory: true } });
  assert.equal((await item("Paneer")).qty, 6.9);
});
