// Dine-in (migration 0018, docs/add-ons.md). One order is one bill of a
// table; each time food is sent to the kitchen is a ticket of that order.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { quoteCart } from "../../../packages/contracts/money.mjs";
import { ApiError, normalizePhone } from "./auth.mjs";
import {
  FRONT, assertOpenNow, assertPlainObject, assertUuid, audit, fetchOrder, guestActor, hooks, isPlainObject, iso,
  issueInvoice, loadConfig, num, optionalString, orderSummary, priceCart, pricingConfig, registerTools, stableStringify, statusHistory,
  transitionOrder, validationError, withActor,
} from "./tools.mjs";
import { idempotencyKey, inModule, requireModule, requiredText } from "./ops-common.mjs";
import { countingWrongCodes, discountForQuote, planDiscount, takeDiscount } from "./pricing-addons.mjs";

const RUN = ["owner", "manager"];
const WAIT_MINUTES = 30; // the same in guest_ticket_status (0018)
const as = (tool, roles, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles, tool, module: "dine_in", input }, (q, who, config) => fn(q, who, input, config));
const conflict = (message, details) => new ApiError("STATE_CONFLICT", message, 409, details);

// --------------------------------------------------------------- reading --
async function findTable(q, actor, id) {
  const [t] = await q("SELECT * FROM restaurent.dining_table WHERE id = $1 AND tenant_id = $2 AND branch_id = $3",
    [assertUuid(id, "tableId"), actor.tenantId, actor.branchId]);
  if (!t) throw new ApiError("NOT_FOUND", "table not found", 404);
  return t;
}
/** Locks the bill, so two phones at one table take turns. */
async function openBill(q, orderId, { billed = false } = {}) {
  const order = await fetchOrder(q, assertUuid(orderId, "orderId"), { forUpdate: true });
  if (order.order_type !== "dine_in") throw new ApiError("NOT_FOUND", "this is not the bill of a table", 404);
  if (order.state !== "accepted") throw conflict("this bill is closed");
  if (!billed && order.billed_at) throw conflict("the bill is already made; new food starts a new bill");
  return order;
}
async function billView(q, orderId) {
  const order = await fetchOrder(q, orderId);
  const [table] = order.table_id ? await q("SELECT name FROM restaurent.dining_table WHERE id = $1", [order.table_id]) : [];
  const items = await q("SELECT i.*, k.round, k.state AS ticket_state FROM restaurent.order_item i LEFT JOIN restaurent.kitchen_ticket k ON k.id = i.ticket_id WHERE i.order_id = $1 ORDER BY k.created_at, i.created_at, i.id", [orderId]);
  const voids = await q("SELECT * FROM restaurent.table_void WHERE order_id = $1 ORDER BY created_at", [orderId]);
  const payments = await q("SELECT method, amount_paise, created_at FROM restaurent.payment WHERE order_id = $1 ORDER BY created_at", [orderId]);
  return {
    ...orderSummary(order), tableId: order.table_id, tableName: table?.name ?? null, guests: order.guests,
    billedAt: iso(order.billed_at),
    items: items.map((i) => ({
      orderItemId: i.id, itemId: i.menu_item_id, name: i.item_name_snapshot, variantName: i.variant_name_snapshot,
      addons: i.addons_snapshot ?? [], qty: i.qty, unitPricePaise: num(i.unit_price_paise), lineTotalPaise: num(i.line_total_paise),
      note: i.notes, gstRateBp: i.gst_rate_bp, hsnSac: i.hsn_sac ?? null,
      ticketId: i.ticket_id, round: i.round, ticketState: i.ticket_state,
    })),
    voids: voids.map((v) => ({ name: v.item_name, variantName: v.variant_name, qty: v.qty, reason: v.reason,
      amountPaise: num(v.unit_price_paise) * v.qty, actorRole: v.actor_role, at: iso(v.created_at) })),
    payments: payments.map((p) => ({ method: p.method, amountPaise: num(p.amount_paise), at: iso(p.created_at) })),
  };
}
const requestView = (k) => ({
  ticketId: k.id, tableId: k.table_id, name: k.guest_name, note: k.note, at: iso(k.created_at),
  items: (k.request?.lines ?? []).map((l) => ({ name: l.name, variantName: l.variantName ?? null,
    addons: (l.addons ?? []).map((a) => a.name), qty: l.qty, note: l.note ?? null, unitPricePaise: l.unitPricePaise })),
  totalPaise: k.request?.totalPaise ?? null,
});

const board = as("table_board", FRONT, async (q, actor) => {
  const at = [actor.tenantId, actor.branchId];
  const tables = await q("SELECT * FROM restaurent.dining_table WHERE tenant_id = $1 AND branch_id = $2 AND is_active ORDER BY name", at);
  const bills = await q(
    `SELECT o.*, t.ready, t.cooking, (SELECT coalesce(sum(i.qty), 0) FROM restaurent.order_item i WHERE i.order_id = o.id) AS dishes
       FROM restaurent.orders o CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE k.state = 'ready') AS ready, count(*) FILTER (WHERE k.state IN ('accepted','preparing')) AS cooking
           FROM restaurent.kitchen_ticket k WHERE k.id IN (SELECT i.ticket_id FROM restaurent.order_item i WHERE i.order_id = o.id)) t
      WHERE o.tenant_id = $1 AND o.branch_id = $2 AND o.order_type = 'dine_in' AND o.state = 'accepted' ORDER BY o.created_at`, at);
  const requests = await q(
    `SELECT * FROM restaurent.kitchen_ticket WHERE tenant_id = $1 AND branch_id = $2 AND state = 'requested'
        AND created_at > now() - interval '${WAIT_MINUTES} minutes' ORDER BY created_at`, at);
  // Bills whose table was switched off must still be settled.
  const shown = new Set(tables.map((t) => t.id));
  const lost = bills.filter((b) => !shown.has(b.table_id));
  const bill = (b) => ({ orderId: b.id, orderNumber: num(b.order_number), guests: b.guests, totalPaise: num(b.total_paise),
    collectAmountPaise: num(b.collect_amount_paise), billed: b.billed_at !== null, openedAt: iso(b.created_at),
    dishes: Number(b.dishes), cooking: Number(b.cooking), ready: Number(b.ready) });
  return { tables: tables.map((t) => ({
    id: t.id, name: t.name, seats: t.seats, hasCode: t.qr_token !== null, bills: bills.filter((b) => b.table_id === t.id).map(bill),
    requests: requests.filter((r) => r.table_id === t.id).map(requestView) })),
  otherBills: lost.map(bill), now: new Date().toISOString() };
});
const bill = as("table_bill_get", FRONT, async (q, actor, input) => {
  const order = await fetchOrder(q, assertUuid(input.orderId, "orderId"));
  if (order.order_type !== "dine_in") throw new ApiError("NOT_FOUND", "this is not the bill of a table", 404);
  return billView(q, order.id);
});

// --------------------------------------------------------------- pricing --
/** The bill from the dishes as they were ordered. Nothing is written. */
async function priceBill(q, actor, order, input = null, customer = null) {
  const { public: config } = await loadConfig(q, actor);
  const items = await q("SELECT * FROM restaurent.order_item WHERE order_id = $1 ORDER BY created_at, id", [order.id]);
  const quote = (discount) => quoteCart({
    lines: items.map((i) => ({ item_id: i.menu_item_id, name: i.item_name_snapshot, qty: i.qty,
      unit_price_paise: num(i.unit_price_paise), gst_rate_bp: i.gst_rate_bp, hsn_sac: i.hsn_sac })),
    order_type: "dine_in", gst: pricingConfig(config).gst, discount, minimum_order_paise: 0 });
  const full = quote();
  const plan = input ? await planDiscount(q, actor, config, input, full.subtotal_before_discount_paise, customer) : null;
  return { items, plan, quote: plan?.amountPaise ? quote(discountForQuote(plan)) : full };
}
async function savePrice(q, order, { items, quote }) {
  for (const [n, line] of quote.lines.entries()) {
    const i = items[n];
    if (num(i.line_total_paise) === line.line_total_paise && num(i.taxable_paise) === line.taxable_paise
        && num(i.tax_paise) === line.tax_paise) continue;
    await q("UPDATE restaurent.order_item SET line_total_paise = $2, taxable_paise = $3, tax_paise = $4 WHERE id = $1",
      [i.id, line.line_total_paise, line.taxable_paise, line.tax_paise]);
  }
  await q(`UPDATE restaurent.orders SET total_paise = $2, collect_amount_paise = $2, quote_snapshot = $3::jsonb, updated_at = now()
            WHERE id = $1`, [order.id, quote.grand_total_paise, JSON.stringify(quote)]);
}
async function setState(q, actor, order, state, reason = null) {
  const [row] = await q(
    `UPDATE restaurent.orders SET state = $2, state_reason = coalesce($3, state_reason),
            cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END,
            collect_amount_paise = CASE WHEN $2 = 'cancelled' THEN 0 ELSE collect_amount_paise END,
            payment_state = CASE WHEN $2 = 'cancelled' AND payment_state = 'unpaid' THEN 'void' ELSE payment_state END,
            delivered_at = CASE WHEN $2 = 'picked_up' THEN now() ELSE delivered_at END, updated_at = now()
      WHERE id = $1 RETURNING *`, [order.id, state, reason]);
  await statusHistory(q, actor, row, state, reason);
  await audit(q, actor, `order.${state}`, "orders", order.id, { from: order.state, reason, table: true });
  return row;
}
/** After dishes were added, moved or taken off. An empty bill is closed. */
async function reprice(q, actor, order, reason = null) {
  const priced = await priceBillOrNull(q, actor, order);
  if (!priced) return setState(q, actor, order, "cancelled", reason ?? "no dishes left");
  return savePrice(q, order, priced);
}
async function priceBillOrNull(q, actor, order) {
  const [{ n }] = await q("SELECT count(*)::int AS n FROM restaurent.order_item WHERE order_id = $1", [order.id]);
  return n ? priceBill(q, actor, order) : null;
}

// -------------------------------------------------------------- ordering --
async function newBill(q, actor, tableId, guests = null) {
  const id = randomUUID();
  const [order] = await q(
    `INSERT INTO restaurent.orders
       (id, tenant_id, branch_id, order_type, state, payment_state, channel, source, entry_surface, created_by, creator_role,
        accepted_by, accepted_at, collect_amount_paise, total_paise, payment_method, idempotency_key, table_id, guests)
     VALUES ($1,$2,$3,'dine_in','accepted','unpaid','counter','counter','android_app',$4,$5,$4,now(),0,0,'pay_at_counter',$6,$7,$8)
     RETURNING *`, [id, actor.tenantId, actor.branchId, actor.actorId, actor.role, `table:${id}`, tableId, guests]);
  await statusHistory(q, actor, order, "accepted");
  await audit(q, actor, "table.open", "orders", id, { orderNumber: num(order.order_number), tableId });
  return order;
}
/** The bill that more food goes on: the one named, else the table's only open one, else a new one. */
async function billFor(q, actor, table, input) {
  // Two waiters at an empty table must not open two bills.
  await q("SELECT pg_advisory_xact_lock(hashtext('table:' || $1))", [table.id]);
  if (input.orderId) {
    const order = await openBill(q, input.orderId);
    if (order.table_id !== table.id) throw conflict("this bill belongs to another table");
    return order;
  }
  const open = input.newBill === true ? [] : await q(
    `SELECT id FROM restaurent.orders WHERE tenant_id = $1 AND branch_id = $2 AND table_id = $3 AND order_type = 'dine_in'
        AND state = 'accepted' AND billed_at IS NULL ORDER BY created_at`, [actor.tenantId, actor.branchId, table.id]);
  if (open.length > 1) throw conflict("this table has more than one open bill; choose one", { orderIds: open.map((o) => o.id) });
  return open.length ? openBill(q, open[0].id) : newBill(q, actor, table.id, input.guests ?? null);
}
async function addDishes(q, actor, order, ticketId, snapshots, lines) {
  for (const [i, s] of snapshots.entries()) {
    await q(
      `INSERT INTO restaurent.order_item
         (tenant_id, branch_id, order_id, customer_id, menu_item_id, item_name_snapshot, variant_id, variant_name_snapshot,
          addons_snapshot, qty, unit_price_paise, gst_rate_bp, line_total_paise, taxable_paise, tax_paise, notes, hsn_sac, ticket_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [actor.tenantId, actor.branchId, order.id, order.customer_id, s.itemId, s.name, s.variantId, s.variantName, JSON.stringify(s.addons),
        s.qty, s.unitPricePaise, s.gstRateBp, lines[i].line_total_paise, lines[i].taxable_paise, lines[i].tax_paise, s.note, s.hsnSac, ticketId]);
  }
}
const nextRound = async (q, orderId) => (await q(
  "SELECT coalesce(max(round), 0) + 1 AS n FROM restaurent.kitchen_ticket WHERE order_id = $1", [orderId]))[0].n;

const order = as("table_order", FRONT, async (q, actor, input) => {
  const table = await findTable(q, actor, input.tableId);
  const guests = input.guests ?? null;
  if (guests !== null && (!Number.isInteger(guests) || guests < 1 || guests > 100)) throw validationError("guests must be 1..100");
  const note = optionalString(input.note, "note", { max: 300 });
  const key = `${actor.actorId}:${idempotencyKey(input)}`;
  const same = createHash("sha256").update(stableStringify({ lines: input.lines ?? null, tableId: table.id,
    orderId: input.orderId ?? null, note })).digest("hex");
  await q("SELECT pg_advisory_xact_lock(hashtext('table:' || $1))", [table.id]);
  const [again] = await q("SELECT order_id, request FROM restaurent.kitchen_ticket WHERE tenant_id = $1 AND idempotency_key = $2",
    [actor.tenantId, key]);
  if (again) {
    if (again.request?.hash !== same) throw new ApiError("IDEMPOTENCY_CONFLICT", "idempotency key reused with a different order", 409);
    return { ...await billView(q, again.order_id), idempotentReplay: true };
  }
  const { quote, snapshots } = await priceCart(q, actor, { lines: input.lines, orderType: "dine_in", _table: true });
  const to = await billFor(q, actor, table, { ...input, guests });
  if (guests !== null && guests !== to.guests) await q("UPDATE restaurent.orders SET guests = $2 WHERE id = $1", [to.id, guests]);
  const ticketId = randomUUID(), round = await nextRound(q, to.id);
  await q(
    `INSERT INTO restaurent.kitchen_ticket
       (id, tenant_id, branch_id, table_id, order_id, round, state, source, request, note, idempotency_key, created_by, sent_at)
     VALUES ($1,$2,$3,$4,$5,$6,'accepted','staff',$7::jsonb,$8,$9,$10,now())`,
    [ticketId, actor.tenantId, actor.branchId, table.id, to.id, round, JSON.stringify({ hash: same }), note, key, actor.actorId]);
  await addDishes(q, actor, to, ticketId, snapshots, quote.lines);
  await reprice(q, actor, to);
  await audit(q, actor, "table.order", "orders", to.id, { table: table.name, round, dishes: snapshots.length, totalPaise: quote.grand_total_paise });
  return { ...await billView(q, to.id), ticketId };
});

const answer = as("table_request_answer", FRONT, async (q, actor, input) => {
  const id = assertUuid(input.ticketId, "ticketId");
  if (typeof input.accept !== "boolean") throw validationError("accept must be true or false");
  const [k] = await q("SELECT *, created_at < now() - $4::interval AS late FROM restaurent.kitchen_ticket WHERE id = $1 AND tenant_id = $2 AND branch_id = $3 FOR UPDATE",
    [id, actor.tenantId, actor.branchId, `${WAIT_MINUTES} minutes`]);
  if (!k || k.source !== "guest") throw new ApiError("NOT_FOUND", "request not found", 404);
  if (k.state !== "requested") throw conflict("somebody has already answered this request");
  if (!input.accept) {
    const reason = requiredText(input.reason, "reason", 200);
    await q("UPDATE restaurent.kitchen_ticket SET state = 'rejected', reason = $2, updated_at = now() WHERE id = $1", [id, reason]);
    await audit(q, actor, "table.request_reject", "kitchen_ticket", id, { reason });
    return { ticketId: id, accepted: false };
  }
  if (k.late) throw conflict("this request is too old; ask the guests what they want");
  const table = await findTable(q, actor, k.table_id);
  // At the prices the guest saw.
  const { quote, snapshots } = await priceCart(q, actor, { lines: k.request.lines, orderType: "dine_in", _table: true,
    _unitPricesPaise: k.request.lines.map((l) => l.unitPricePaise) });
  const to = await billFor(q, actor, table, input);
  const round = await nextRound(q, to.id);
  await q(`UPDATE restaurent.kitchen_ticket SET state = 'accepted', order_id = $2, round = $3, sent_at = now(), updated_at = now(),
             created_by = $4 WHERE id = $1`, [id, to.id, round, actor.actorId]);
  await addDishes(q, actor, to, id, snapshots, quote.lines);
  await reprice(q, actor, to);
  await audit(q, actor, "table.request_accept", "orders", to.id, { ticketId: id, table: table.name, round });
  return { ticketId: id, accepted: true, bill: await billView(q, to.id) };
});

const served = as("table_ticket_served", FRONT, async (q, actor, input) => {
  const id = assertUuid(input.ticketId, "ticketId");
  const [{ state }] = await q("SELECT restaurent_app.ticket_step($1,'served') AS state", [id]);
  if (!state) throw new ApiError("NOT_FOUND", "ticket not found", 404);
  await audit(q, actor, "table.served", "kitchen_ticket", id, {});
  return { ticketId: id, state };
});

const voidItem = as("table_item_void", FRONT, async (q, actor, input) => {
  const id = assertUuid(input.orderItemId, "orderItemId");
  const reason = requiredText(input.reason, "reason", 300);
  const [item] = await q("SELECT order_id, item_name_snapshot, qty FROM restaurent.order_item WHERE id = $1", [id]);
  if (!item) throw new ApiError("NOT_FOUND", "dish not found", 404);
  const qty = input.qty ?? item.qty;
  const bill = await openBill(q, item.order_id);
  await q("SELECT restaurent_app.table_item_void($1,$2,$3)", [id, qty, reason]);
  await audit(q, actor, "table.item_void", "orders", bill.id, { dish: item.item_name_snapshot, qty, reason });
  await reprice(q, actor, bill, reason);
  return billView(q, bill.id);
});

const move = as("table_move", FRONT, async (q, actor, input) => {
  const bill = await openBill(q, input.orderId, { billed: true });
  const table = await findTable(q, actor, input.tableId);
  if (!table.is_active) throw conflict("this table is switched off");
  await q("UPDATE restaurent.orders SET table_id = $2, updated_at = now() WHERE id = $1", [bill.id, table.id]);
  await q(`UPDATE restaurent.kitchen_ticket SET table_id = $2, updated_at = now()
            WHERE order_id = $1 AND state IN ('accepted','preparing','ready')`, [bill.id, table.id]);
  await audit(q, actor, "table.move", "orders", bill.id, { from: bill.table_id, to: table.id });
  return billView(q, bill.id);
});

/** Some dishes get a bill of their own. To split evenly, take several payments. */
const split = as("table_split", FRONT, async (q, actor, input) => {
  const from = await openBill(q, input.orderId);
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) throw validationError("choose the dishes for the new bill");
  const items = new Map((await q("SELECT * FROM restaurent.order_item WHERE order_id = $1", [from.id])).map((i) => [i.id, i]));
  const wanted = new Map();
  for (const [n, w] of input.items.entries()) {
    assertPlainObject(w, `items[${n}]`);
    const item = items.get(assertUuid(w.orderItemId, `items[${n}].orderItemId`));
    if (!item) throw new ApiError("NOT_FOUND", "this dish is not on the bill", 404);
    const qty = w.qty ?? item.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > item.qty || wanted.has(item.id)) throw validationError(`items[${n}].qty must be 1..${item.qty}`);
    wanted.set(item.id, qty);
  }
  if ([...items.values()].every((i) => wanted.get(i.id) === i.qty)) throw validationError("leave at least one dish on the first bill");
  const to = await newBill(q, actor, from.table_id);
  for (const [id, qty] of wanted) {
    if (qty === items.get(id).qty) await q("UPDATE restaurent.order_item SET order_id = $2 WHERE id = $1", [id, to.id]);
    else {
      await q("UPDATE restaurent.order_item SET qty = qty - $2 WHERE id = $1", [id, qty]);
      await q(
        `INSERT INTO restaurent.order_item
           (tenant_id, branch_id, order_id, customer_id, menu_item_id, item_name_snapshot, variant_id, variant_name_snapshot,
            addons_snapshot, qty, unit_price_paise, gst_rate_bp, line_total_paise, taxable_paise, tax_paise, notes, hsn_sac, ticket_id)
         SELECT tenant_id, branch_id, $2, customer_id, menu_item_id, item_name_snapshot, variant_id, variant_name_snapshot,
                addons_snapshot, $3, unit_price_paise, gst_rate_bp, 0, 0, 0, notes, hsn_sac, ticket_id
           FROM restaurent.order_item WHERE id = $1`, [id, to.id, qty]);
    }
  }
  await reprice(q, actor, from);
  await reprice(q, actor, to);
  await audit(q, actor, "table.split", "orders", from.id, { newOrderId: to.id, dishes: wanted.size });
  return { bills: [await billView(q, from.id), await billView(q, to.id)] };
});

// -------------------------------------------------------------- the bill --
function customerOf(input) {
  if (!input.customerPhone) return null;
  const phone = normalizePhone(input.customerPhone);
  const name = optionalString(input.customerName, "customerName", { max: 100 });
  return { phone, name };
}
/** preview: true shows the bill with its discount; otherwise it is made, with its invoice number. */
const makeBillTool = as("table_bill", FRONT, async (q, actor, input) => {
  const bill = await openBill(q, input.orderId);
  const who = customerOf(input);
  if (input.preview === true) {
    const priced = await priceBill(q, actor, bill, input, who ? { phone: who.phone } : null);
    return { quote: priced.quote, loyalty: priced.plan.loyalty, approvalNeeded: priced.plan.staff?.needsApproval ?? false };
  }
  const [{ n }] = await q(
    `SELECT count(*)::int AS n FROM restaurent.kitchen_ticket WHERE tenant_id = $1 AND table_id = $2 AND state = 'requested'
        AND created_at > now() - interval '${WAIT_MINUTES} minutes'`, [actor.tenantId, bill.table_id]);
  if (n && input.ignoreRequests !== true) throw conflict("guests at this table asked for more food; answer that first", { requests: n });
  let customerId = null;
  if (who) {
    const [row] = await q("SELECT restaurent_app.staff_upsert_customer($1, $2) AS id", [who.phone, who.name]);
    customerId = row.id;
    await q("UPDATE restaurent.orders SET customer_id = $2, customer_name_snapshot = $3, customer_phone_snapshot = $4 WHERE id = $1",
      [bill.id, customerId, who.name, who.phone]);
    await q("UPDATE restaurent.order_item SET customer_id = $2 WHERE order_id = $1", [bill.id, customerId]);
  }
  const priced = await priceBill(q, actor, bill, input, customerId ? { id: customerId } : null);
  const total = priced.quote.grand_total_paise;
  if (input.expectedTotalPaise !== undefined && input.expectedTotalPaise !== null && input.expectedTotalPaise !== total) {
    throw new ApiError("PRICE_CHANGED", "the total has changed; please look at the bill again", 409,
      { expectedTotalPaise: input.expectedTotalPaise, totalPaise: total });
  }
  await takeDiscount(q, actor, priced.plan,
    { orderId: bill.id, subtotalPaise: priced.quote.subtotal_before_discount_paise, customerId });
  await savePrice(q, bill, priced);
  const [done] = await q(
    `UPDATE restaurent.orders SET billed_at = now(), payment_state = CASE WHEN total_paise = 0 THEN 'paid' ELSE payment_state END
      WHERE id = $1 RETURNING *`, [bill.id]);
  await issueInvoice(q, actor, done);
  await audit(q, actor, "table.bill", "orders", bill.id, { totalPaise: total,
    ...(priced.quote.discount.amount_paise ? { discount: { amountPaise: priced.quote.discount.amount_paise,
      reason: priced.quote.discount.reason, approvedBy: priced.plan.staff?.approvedBy ?? null } } : {}) });
  if (total === 0) await hooks.tablePaid(q, actor, bill.id);
  return billView(q, bill.id);
});
const makeBill = (db, actor, input = {}) => countingWrongCodes(actor ?? {}, input, () => makeBillTool(db, actor, input));

// Paid in full: the guests can go. Called after every payment (tools.mjs).
hooks.tablePaid = async (q, actor, orderId) => {
  const order = await fetchOrder(q, orderId);
  if (order.order_type !== "dine_in" || order.state !== "accepted" || !order.billed_at || num(order.collect_amount_paise) > 0) return;
  await setState(q, actor, order, "picked_up");
};

/** The whole bill is a mistake. Before it is made, every dish comes off; after that it is cancelled like an order. */
async function cancel(db, actor, input = {}) {
  const reason = requiredText(input.reason, "reason", 300);
  const open = await inModule(db, actor, { roles: RUN, tool: "table_cancel", module: "dine_in", input }, async (q, who) => {
    const bill = await openBill(q, input.orderId, { billed: true });
    if (bill.billed_at) {
      await q(`UPDATE restaurent.kitchen_ticket k SET state = 'cancelled', updated_at = now()
                WHERE k.order_id = $1 AND k.state IN ('accepted','preparing','ready')
                  AND NOT EXISTS (SELECT 1 FROM restaurent.order_item i WHERE i.ticket_id = k.id AND i.order_id <> $1)`, [bill.id]);
      return { bill, who };
    }
    for (const i of await q("SELECT id, qty FROM restaurent.order_item WHERE order_id = $1", [bill.id])) {
      await q("SELECT restaurent_app.table_item_void($1,$2,$3)", [i.id, i.qty, reason]);
    }
    await reprice(q, who, bill, reason);
    return null;
  });
  if (open) await transitionOrder(db, open.who, open.bill.id, "cancelled", { reason, table: true });
  return { orderId: input.orderId, state: "cancelled" };
}

// ----------------------------------------------------------- the kitchen --
hooks.tickets = async (q) => {
  const byTicket = new Map();
  for (const r of await q("SELECT * FROM restaurent.kitchen_ticket_view ORDER BY kitchen_at, order_item_id")) {
    if (!byTicket.has(r.ticket_id)) {
      byTicket.set(r.ticket_id, { orderId: r.ticket_id, ticketId: r.ticket_id, orderNumber: num(r.order_number), orderType: "dine_in",
        tableName: r.table_name, round: r.round, state: r.state, scheduledFor: null, createdAt: iso(r.kitchen_at),
        kitchenAt: iso(r.kitchen_at), note: r.note, offlineNumber: null, alreadyPrinted: false, items: [] });
    }
    byTicket.get(r.ticket_id).items.push({ name: r.item_name_snapshot, variantName: r.variant_name_snapshot,
      addons: (r.addons_snapshot ?? []).map((a) => ({ name: a.name })), qty: r.qty, note: r.notes });
  }
  return { orders: [...byTicket.values()],
    cancelled: (await q("SELECT * FROM restaurent.kitchen_void_view ORDER BY created_at DESC")).map((v) => ({
      id: v.id, ticketId: v.ticket_id, orderNumber: num(v.order_number), tableName: v.table_name, name: v.item_name,
      variantName: v.variant_name, qty: v.qty, at: iso(v.created_at) })) };
};
hooks.ticketStep = async (q, actor, id, to) => {
  const [{ state }] = await q("SELECT restaurent_app.ticket_step($1,$2) AS state", [assertUuid(id, "orderId"), to]);
  if (!state) return null;
  await audit(q, actor, `table.${to}`, "kitchen_ticket", id, {});
  return { orderId: id, state };
};

// ------------------------------------------------------ the code, guests --
const code = as("table_code", FRONT, async (q, actor, input, config) => {
  let table = await findTable(q, actor, input.tableId);
  if (!table.qr_token || input.renew === true) {
    if (!RUN.includes(actor.role)) throw new ApiError("FORBIDDEN_SCOPE", "the owner or manager makes the code of a table", 403);
    [table] = await q("UPDATE restaurent.dining_table SET qr_token = $2 WHERE id = $1 RETURNING *",
      [table.id, randomBytes(18).toString("base64url")]);
    await audit(q, actor, "table.code", "dining_table", table.id, { renewed: input.renew === true });
  }
  const shop = isPlainObject(config.dine_in) && typeof config.dine_in.shop_url === "string" ? config.dine_in.shop_url.replace(/\/+$/, "") : null;
  const [{ slug }] = await q("SELECT slug FROM restaurent.tenant WHERE id = $1", [actor.tenantId]);
  return { tableId: table.id, tableName: table.name, guestOrders: config.dine_in?.guest_orders === true,
    url: shop ? `${shop}/r/${encodeURIComponent(slug)}?table=${table.qr_token}` : null };
});

const asGuest = (fn) => async (db, actor, input = {}) => {
  const token = typeof input.table === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(input.table) ? input.table : null;
  // Signed-in customers order at a table as anybody else does.
  const who = actor && actor.role !== "customer" ? actor : await guestActor(db, input);
  return withActor(db, who, async (q) => {
    const { public: config } = await loadConfig(q, who);
    requireModule(config, "dine_in");
    const [table] = token ? await q("SELECT * FROM restaurent_app.table_by_token($1)", [token]) : [];
    if (!table) throw new ApiError("NOT_FOUND", "this table code is not valid any more; please ask the staff", 404);
    return fn(q, { ...who, branchId: table.branch_id }, { ...input, table: token }, config, table);
  });
};
const guestInfo = asGuest(async (_q, _who, _input, _config, table) => ({ tableName: table.name }));
const guestOrder = asGuest(async (q, who, input, config, table) => {
  const { quote, snapshots } = await priceCart(q, who, { lines: input.lines, orderType: "dine_in", _table: true });
  if (input.preview === true) return { tableName: table.name, orderType: "dine_in", quote, lines: snapshots };
  await assertOpenNow(q, who, config, snapshots);
  if (input.expectedTotalPaise !== undefined && input.expectedTotalPaise !== null && input.expectedTotalPaise !== quote.grand_total_paise) {
    throw new ApiError("PRICE_CHANGED", "the total has changed; please look at it again", 409, { totalPaise: quote.grand_total_paise });
  }
  const request = { totalPaise: quote.grand_total_paise, lines: snapshots.map((s) => ({
    itemId: s.itemId, variantId: s.variantId, addonIds: s.addons.map((a) => a.id), qty: s.qty, note: s.note,
    name: s.name, variantName: s.variantName, addons: s.addons, unitPricePaise: s.unitPricePaise })) };
  const [{ id }] = await q("SELECT restaurent_app.guest_ticket_create($1,$2::jsonb,$3,$4,$5) AS id",
    [input.table, JSON.stringify(request), optionalString(input.name, "name", { max: 60 }),
      optionalString(input.note, "note", { max: 300 }), idempotencyKey(input)]);
  return { ticketId: id, tableName: table.name, state: "requested", totalPaise: quote.grand_total_paise };
});
const guestStatus = asGuest(async (q, _who, input, _config, table) => {
  const ids = Array.isArray(input.ticketIds) ? input.ticketIds.slice(0, 20).map((t, i) => assertUuid(t, `ticketIds[${i}]`)) : [];
  const rows = ids.length ? await q("SELECT * FROM restaurent_app.guest_ticket_status($1,$2::uuid[])", [input.table, ids]) : [];
  return { tableName: table.name, requests: rows.map((k) => ({ ticketId: k.id, state: k.state, reason: k.reason, at: iso(k.created_at),
    totalPaise: k.request?.totalPaise ?? null, items: (k.request?.lines ?? []).map((l) => ({ name: l.name, variantName: l.variantName ?? null, qty: l.qty })) })) };
});

registerTools({
  table_board: board, table_bill_get: bill, table_order: order, table_request_answer: answer, table_ticket_served: served,
  table_item_void: voidItem, table_move: move, table_split: split, table_bill: makeBill, table_cancel: cancel, table_code: code,
  table_guest_info: guestInfo, table_guest_order: guestOrder, table_guest_status: guestStatus,
}, { guest: ["table_guest_info", "table_guest_order", "table_guest_status"] });
