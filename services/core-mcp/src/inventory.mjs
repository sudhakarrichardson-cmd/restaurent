// Stock and purchase orders (migration 0011).
//
// Stock changes only inside the database functions, so an order, a delivery
// and a count can never leave the balance and its history apart. Bought prices
// are read from owner-only tables: for anyone else the query returns no rows,
// and the answer then has no price field at all.
import { ApiError, normalizePhone } from "./auth.mjs";
import {
  assertUuid, audit, iso, num, optionalString, registerTools, validationError,
} from "./tools.mjs";
import {
  idempotencyKey, inModule, optionalUuid, paise, quantity, requiredText,
} from "./ops-common.mjs";

const RUN = ["owner", "manager"];
const SEE = ["owner", "manager", "cashier", "chef"];
const UNITS = ["kg", "g", "l", "ml", "pc", "pack"];
const MOVES = ["in", "use", "waste", "count"];
const OPEN_PO = ["draft", "ordered", "partially_received"];

const as = (tool, roles, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles, tool, module: "inventory", input },
    (q, who, config) => fn(q, who, input, config));

function rejectPriceFromStaff(actor, value) {
  if (value !== undefined && value !== null && actor.role !== "owner") {
    throw new ApiError("FORBIDDEN_SCOPE", "only the owner can enter a bought price", 403);
  }
}

const itemRow = (r, actor) => ({
  id: r.id, name: r.name, unit: r.unit, qty: num(r.qty_on_hand),
  lowStockLevel: num(r.low_stock_level), reorderQty: num(r.reorder_qty),
  low: r.is_active && num(r.qty_on_hand) <= num(r.low_stock_level), isActive: r.is_active,
  ...(["owner", "manager"].includes(actor.role) ? {
    supplierId: r.supplier_id, supplierName: r.supplier_name ?? null,
    onOrderQty: num(r.on_order ?? 0),
  } : {}),
  ...(actor.role === "owner" ? {
    boughtPricePaise: num(r.bought_price_paise ?? null),
    valuePaise: r.bought_price_paise == null ? null
      : Math.round(Math.max(num(r.qty_on_hand), 0) * num(r.bought_price_paise)),
  } : {}),
});

const itemsQuery = (q, actor, where, params) => q(
  `SELECT s.*, p.name AS supplier_name, c.bought_price_paise,
          (SELECT sum(l.qty_ordered - l.qty_received) FROM restaurent.purchase_order_line l
             JOIN restaurent.purchase_order o ON o.id = l.purchase_order_id
            WHERE l.stock_item_id = s.id AND o.state IN ('draft','ordered','partially_received')) AS on_order
     FROM restaurent.stock_item s
     LEFT JOIN restaurent.supplier p ON p.id = s.supplier_id
     LEFT JOIN restaurent.stock_cost c ON c.stock_item_id = s.id
    WHERE s.tenant_id = $1 AND s.branch_id = $2 ${where} ORDER BY lower(s.name)`,
  [actor.tenantId, actor.branchId, ...params]);

export async function getItem(q, actor, id) {
  const [row] = await itemsQuery(q, actor, "AND s.id = $3", [assertUuid(id, "stockItemId")]);
  if (!row) throw new ApiError("NOT_FOUND", "stock item not found", 404);
  return itemRow(row, actor);
}

const stockList = as("stock_list", SEE, async (q, actor, input) => {
  const rows = await itemsQuery(q, actor, input.includeInactive === true ? "" : "AND s.is_active", []);
  const items = rows.map((r) => itemRow(r, actor));
  const shown = input.lowOnly === true ? items.filter((i) => i.low) : items;
  return {
    items: shown, lowCount: items.filter((i) => i.low).length,
    ...(actor.role === "owner" ? {
      valuePaise: items.reduce((a, i) => a + (i.valuePaise ?? 0), 0),
      withoutPrice: items.filter((i) => i.boughtPricePaise === null).length,
    } : {}),
  };
});

const stockItemGet = as("stock_item_get", RUN, async (q, actor, input) => {
  const item = await getItem(q, actor, input.stockItemId);
  const moves = await q(
    `SELECT m.*, w.display_name, w.role AS who_role, o.order_number, p.po_number
       FROM restaurent.stock_movement m
       LEFT JOIN restaurent.membership w ON w.id = m.actor_id AND w.tenant_id = m.tenant_id
       LEFT JOIN restaurent.orders o ON o.id = m.order_id
       LEFT JOIN restaurent.purchase_order p ON p.id = m.purchase_order_id
      WHERE m.stock_item_id = $1 ORDER BY m.seq DESC LIMIT 50`, [item.id]);
  const uses = await q(
    `SELECT u.menu_item_id, u.variant_id, u.qty, i.name, v.name AS variant
       FROM restaurent.menu_stock_use u JOIN restaurent.menu_item i ON i.id = u.menu_item_id
       LEFT JOIN restaurent.menu_variant v ON v.id = u.variant_id
      WHERE u.stock_item_id = $1 AND (u.qty > 0 OR u.variant_id IS NOT NULL)
      ORDER BY i.name, v.sort_order`, [item.id]);
  return {
    item,
    movements: moves.map((m) => ({
      id: m.id, kind: m.kind, qty: num(m.qty), balance: num(m.balance_after), reason: m.reason,
      orderNumber: num(m.order_number), poNumber: num(m.po_number),
      by: m.display_name ?? m.who_role ?? m.actor_role, at: iso(m.created_at),
    })),
    usedBy: uses.map((u) => ({ menuItemId: u.menu_item_id, variantId: u.variant_id,
      name: u.variant ? `${u.name} (${u.variant})` : u.name, qty: num(u.qty) })),
  };
});

async function supplierId(q, actor, input) {
  const id = optionalUuid(input.supplierId, "supplierId");
  if (id) {
    const rows = await q("SELECT id FROM restaurent.supplier WHERE id = $1", [id]);
    if (!rows.length) throw new ApiError("NOT_FOUND", "supplier not found", 404);
    return id;
  }
  const name = optionalString(input.supplierName, "supplierName", { max: 120 });
  if (!name) return null;
  const [known] = await q(
    "SELECT id FROM restaurent.supplier WHERE tenant_id = $1 AND lower(name) = lower($2)",
    [actor.tenantId, name]);
  if (known) return known.id;
  const [made] = await q(
    "INSERT INTO restaurent.supplier (tenant_id, name) VALUES ($1,$2) RETURNING id",
    [actor.tenantId, name]);
  await audit(q, actor, "supplier.create", "supplier", made.id, { name });
  return made.id;
}

async function setCost(q, actor, itemId, price) {
  await q(
    `INSERT INTO restaurent.stock_cost AS c (stock_item_id, tenant_id, branch_id, bought_price_paise)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (stock_item_id) DO UPDATE SET bought_price_paise = EXCLUDED.bought_price_paise, updated_at = now()`,
    [itemId, actor.tenantId, actor.branchId, price]);
}

const stockItemSave = as("stock_item_save", RUN, async (q, actor, input) => {
  rejectPriceFromStaff(actor, input.boughtPricePaise);
  const id = optionalUuid(input.stockItemId, "stockItemId");
  const before = id ? await getItem(q, actor, id) : null;
  const name = input.name === undefined && before ? before.name : requiredText(input.name, "name", 120);
  const unit = input.unit ?? before?.unit;
  if (!UNITS.includes(unit)) throw validationError(`unit must be one of ${UNITS.join(", ")}`);
  if (before && unit !== before.unit && before.qty !== 0) {
    throw new ApiError("STATE_CONFLICT", "count this item to 0 before changing its unit", 409);
  }
  const low = quantity(input.lowStockLevel ?? before?.lowStockLevel ?? 0, "lowStockLevel", { zero: true });
  const reorder = quantity(input.reorderQty ?? before?.reorderQty ?? 0, "reorderQty", { zero: true });
  if (input.isActive !== undefined && typeof input.isActive !== "boolean") {
    throw validationError("isActive must be true or false");
  }
  const supplier = input.supplierId === undefined && input.supplierName === undefined
    ? before?.supplierId ?? null : await supplierId(q, actor, input);
  const params = [actor.tenantId, actor.branchId, name, unit, low, reorder, supplier,
    input.isActive ?? before?.isActive ?? true];
  const [row] = before
    ? await q(
      `UPDATE restaurent.stock_item SET name=$3, unit=$4, low_stock_level=$5, reorder_qty=$6,
              supplier_id=$7, is_active=$8, updated_at=now()
        WHERE tenant_id=$1 AND branch_id=$2 AND id=$9 RETURNING id`, [...params, id])
    : await q(
      `INSERT INTO restaurent.stock_item
         (tenant_id, branch_id, name, unit, low_stock_level, reorder_qty, supplier_id, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, params);
  if (!before && input.openingQty !== undefined) {
    const opening = quantity(input.openingQty, "openingQty", { zero: true });
    if (opening > 0) {
      await q("SELECT * FROM restaurent_app.stock_move($1,'count',$2,'opening stock',$3)",
        [row.id, opening, `opening:${row.id}`]);
    }
  }
  if (input.boughtPricePaise !== undefined && input.boughtPricePaise !== null) {
    await setCost(q, actor, row.id, paise(input.boughtPricePaise, "boughtPricePaise"));
  }
  const after = await getItem(q, actor, row.id);
  // The audit log is owner-only, but a price still has no place in it here.
  await audit(q, actor, before ? "stock.item_update" : "stock.item_create", "stock_item", row.id,
    { name, unit, lowStockLevel: low, reorderQty: reorder, isActive: after.isActive,
      priceChanged: input.boughtPricePaise != null });
  return after;
});

const stockMove = as("stock_move", SEE, async (q, actor, input) => {
  const id = assertUuid(input.stockItemId, "stockItemId");
  if (!MOVES.includes(input.kind)) throw validationError(`kind must be one of ${MOVES.join(", ")}`);
  const qty = quantity(input.qty, "qty", { zero: input.kind === "count" });
  const reason = optionalString(input.reason, "reason", { max: 200 });
  if (input.kind === "waste" && !reason) throw validationError("say why it was thrown away");
  const [r] = await q("SELECT * FROM restaurent_app.stock_move($1,$2,$3,$4,$5)",
    [id, input.kind, qty, reason, idempotencyKey(input)]);
  if (!r.replayed) {
    await audit(q, actor, `stock.${input.kind}`, "stock_item", id,
      { qty, before: num(r.qty_before), after: num(r.qty_after), reason });
  }
  return { item: await getItem(q, actor, id), qtyBefore: num(r.qty_before), qtyAfter: num(r.qty_after),
    replayed: r.replayed };
});

const menuStockSet = as("menu_stock_set", RUN, async (q, actor, input) => {
  const item = await getItem(q, actor, input.stockItemId);
  const dish = assertUuid(input.menuItemId, "menuItemId");
  const variant = optionalUuid(input.variantId, "variantId");
  const qty = quantity(input.qty, "qty", { zero: true });
  const [known] = await q(
    `SELECT i.name, v.id AS variant_id, v.name AS variant FROM restaurent.menu_item i
       LEFT JOIN restaurent.menu_variant v ON v.menu_item_id = i.id AND v.id = $3
      WHERE i.tenant_id = $1 AND i.id = $2`, [actor.tenantId, dish, variant]);
  if (!known || (variant && !known.variant_id)) throw new ApiError("NOT_FOUND", "dish not found", 404);
  await q(
    `INSERT INTO restaurent.menu_stock_use (tenant_id, branch_id, menu_item_id, variant_id, stock_item_id, qty)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, stock_item_id, menu_item_id,
                  coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
     DO UPDATE SET qty = EXCLUDED.qty`,
    [actor.tenantId, actor.branchId, dish, variant, item.id, qty]);
  await audit(q, actor, "stock.dish_use", "stock_item", item.id, { dish: known.name, size: known.variant, qty });
  return { stockItemId: item.id, menuItemId: dish, variantId: variant, qty };
});

const supplierRow = (r) => ({ id: r.id, name: r.name, phone: r.phone, isActive: r.is_active });
const supplierList = as("supplier_list", RUN, async (q, actor) => ({
  suppliers: (await q(
    "SELECT * FROM restaurent.supplier WHERE tenant_id = $1 AND is_active ORDER BY lower(name)",
    [actor.tenantId])).map(supplierRow),
}));
const supplierSave = as("supplier_save", RUN, async (q, actor, input) => {
  const id = optionalUuid(input.supplierId, "supplierId");
  const name = requiredText(input.name, "name", 120);
  const phone = input.phone ? normalizePhone(input.phone) : null;
  const [row] = id
    ? await q(`UPDATE restaurent.supplier SET name=$3, phone=$4, is_active=$5
                WHERE tenant_id=$1 AND id=$2 RETURNING *`,
    [actor.tenantId, id, name, phone, input.isActive !== false])
    : await q("INSERT INTO restaurent.supplier (tenant_id, name, phone) VALUES ($1,$2,$3) RETURNING *",
      [actor.tenantId, name, phone]);
  if (!row) throw new ApiError("NOT_FOUND", "supplier not found", 404);
  await audit(q, actor, id ? "supplier.update" : "supplier.create", "supplier", row.id, { name });
  return supplierRow(row);
});

// --------------------------------------------------------- purchase orders --
async function purchaseOrders(q, actor, where, params) {
  const orders = await q(
    `SELECT p.*, s.name AS supplier_name, s.phone AS supplier_phone,
            a.display_name AS created_name, a.role AS created_role
       FROM restaurent.purchase_order p
       LEFT JOIN restaurent.supplier s ON s.id = p.supplier_id
       LEFT JOIN restaurent.membership a ON a.id = p.created_by AND a.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND p.branch_id = $2 ${where} ORDER BY p.created_at DESC, p.po_number DESC LIMIT 100`,
    [actor.tenantId, actor.branchId, ...params]);
  const lines = await q(
    `SELECT l.*, s.name, s.unit, c.bought_price_paise, k.bought_price_paise AS last_price
       FROM restaurent.purchase_order_line l JOIN restaurent.stock_item s ON s.id = l.stock_item_id
       LEFT JOIN restaurent.purchase_order_cost c ON c.line_id = l.id
       LEFT JOIN restaurent.stock_cost k ON k.stock_item_id = l.stock_item_id
      WHERE l.purchase_order_id = ANY($1::uuid[]) AND l.qty_ordered > 0 ORDER BY lower(s.name)`,
    [orders.map((o) => o.id)]);
  const owner = actor.role === "owner";
  return orders.map((o) => {
    const own = lines.filter((l) => l.purchase_order_id === o.id);
    const priced = own.map((l) => (l.bought_price_paise == null ? null
      : Math.round(num(l.qty_ordered) * num(l.bought_price_paise))));
    return {
      id: o.id, poNumber: num(o.po_number), state: o.state, source: o.source, note: o.note,
      supplierId: o.supplier_id, supplierName: o.supplier_name, supplierPhone: o.supplier_phone,
      createdBy: o.created_name ?? o.created_role, createdAt: iso(o.created_at),
      confirmedAt: iso(o.confirmed_at), receivedAt: iso(o.received_at),
      lines: own.map((l) => ({
        id: l.id, stockItemId: l.stock_item_id, name: l.name, unit: l.unit,
        qty: num(l.qty_ordered), receivedQty: num(l.qty_received),
        ...(owner ? { boughtPricePaise: num(l.bought_price_paise), lastBoughtPricePaise: num(l.last_price) } : {}),
      })),
      ...(owner ? { totalPaise: priced.some((p) => p === null) ? null : priced.reduce((a, p) => a + p, 0) } : {}),
    };
  });
}

export async function getPurchase(q, actor, id) {
  const [po] = await purchaseOrders(q, actor, "AND p.id = $3", [assertUuid(id, "purchaseOrderId")]);
  if (!po) throw new ApiError("NOT_FOUND", "purchase order not found", 404);
  return po;
}

function poLines(actor, input) {
  if (!Array.isArray(input.lines) || input.lines.length > 100) throw validationError("lines must be a list");
  const seen = new Set();
  return input.lines.map((l, i) => {
    const stockItemId = assertUuid(l?.stockItemId, `lines[${i}].stockItemId`);
    if (seen.has(stockItemId)) throw validationError("each item can be on a purchase order once");
    seen.add(stockItemId);
    rejectPriceFromStaff(actor, l.boughtPricePaise);
    return { stockItemId, qty: quantity(l.qty, `lines[${i}].qty`),
      price: l.boughtPricePaise == null ? null : paise(l.boughtPricePaise, `lines[${i}].boughtPricePaise`) };
  });
}

async function writeLines(q, actor, poId, lines) {
  const known = await q(
    "SELECT id FROM restaurent.stock_item WHERE tenant_id = $1 AND branch_id = $2 AND is_active AND id = ANY($3::uuid[])",
    [actor.tenantId, actor.branchId, lines.map((l) => l.stockItemId)]);
  if (known.length !== lines.length) throw new ApiError("NOT_FOUND", "stock item not found", 404);
  await q("UPDATE restaurent.purchase_order_line SET qty_ordered = 0 WHERE purchase_order_id = $1", [poId]);
  for (const l of lines) {
    const [row] = await q(
      `INSERT INTO restaurent.purchase_order_line
         (tenant_id, branch_id, purchase_order_id, stock_item_id, qty_ordered) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (purchase_order_id, stock_item_id) DO UPDATE SET qty_ordered = EXCLUDED.qty_ordered
       RETURNING id`, [actor.tenantId, actor.branchId, poId, l.stockItemId, l.qty]);
    if (l.price !== null) await setLinePrice(q, actor, row.id, l.price);
  }
}
const setLinePrice = (q, actor, lineId, price) => q(
  `INSERT INTO restaurent.purchase_order_cost AS c (line_id, tenant_id, branch_id, bought_price_paise)
   VALUES ($1,$2,$3,$4)
   ON CONFLICT (line_id) DO UPDATE SET bought_price_paise = EXCLUDED.bought_price_paise, updated_at = now()`,
  [lineId, actor.tenantId, actor.branchId, price]);

async function newDraft(q, actor, { supplier, note, lines, source }) {
  const [po] = await q(
    `INSERT INTO restaurent.purchase_order (tenant_id, branch_id, supplier_id, source, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, po_number`,
    [actor.tenantId, actor.branchId, supplier, source, note, actor.actorId]);
  await writeLines(q, actor, po.id, lines);
  await audit(q, actor, "purchase.draft", "purchase_order", po.id,
    { poNumber: num(po.po_number), items: lines.length, source });
  return getPurchase(q, actor, po.id);
}

const purchaseSave = as("purchase_order_save", RUN, async (q, actor, input) => {
  const lines = poLines(actor, input);
  if (!lines.length) throw validationError("a purchase order needs at least one item");
  const supplier = await supplierId(q, actor, input);
  const note = optionalString(input.note, "note", { max: 500 });
  if (!input.purchaseOrderId) return newDraft(q, actor, { supplier, note, lines, source: "manual" });
  const po = await getPurchase(q, actor, input.purchaseOrderId);
  await q(`UPDATE restaurent.purchase_order SET supplier_id = $2, note = $3, updated_at = now() WHERE id = $1`,
    [po.id, supplier, note]);
  await writeLines(q, actor, po.id, lines);
  await audit(q, actor, "purchase.edit", "purchase_order", po.id, { poNumber: po.poNumber, items: lines.length });
  return getPurchase(q, actor, po.id);
});

/** Low items that nobody has ordered yet, and how much to buy of each. */
export async function lowStockPlan(q, actor) {
  const items = (await itemsQuery(q, actor, "AND s.is_active", [])).map((r) => itemRow(r, actor));
  return items.filter((i) => i.low && i.onOrderQty === 0).map((i) => ({
    ...i,
    // Enough to get above the line again, even when no usual amount is set.
    buyQty: quantity(Math.max(i.reorderQty, Math.ceil(i.lowStockLevel - i.qty), 1), "qty"),
  }));
}

const draftLowStock = as("purchase_order_draft_low_stock", RUN, async (q, actor) => {
  // One at a time per branch, so that two people do not draft the same goods.
  await q("SELECT pg_advisory_xact_lock(hashtext('low_stock:' || $1))", [actor.branchId]);
  const plan = await lowStockPlan(q, actor);
  const drafts = [];
  for (const supplier of new Set(plan.map((i) => i.supplierId))) {
    drafts.push(await newDraft(q, actor, {
      supplier, note: null, source: "low_stock",
      lines: plan.filter((i) => i.supplierId === supplier).map((i) => ({
        stockItemId: i.id, qty: i.buyQty, price: i.boughtPricePaise ?? null })),
    }));
  }
  return { drafts };
});

const purchaseList = as("purchase_order_list", RUN, async (q, actor, input) => ({
  purchaseOrders: await purchaseOrders(q, actor,
    input.openOnly === true ? "AND p.state = ANY($3::text[])" : "", input.openOnly === true ? [OPEN_PO] : []),
}));

const purchaseConfirm = as("purchase_order_confirm", ["owner"], async (q, actor, input) => {
  const id = assertUuid(input.purchaseOrderId, "purchaseOrderId");
  await q("SELECT 1 FROM restaurent.purchase_order WHERE id = $1 FOR UPDATE", [id]);
  const po = await getPurchase(q, actor, id);
  if (po.state === "ordered") return po; // a second tap
  if (!po.lines.length) throw validationError("this purchase order is empty");
  for (const p of input.prices ?? []) {
    if (!po.lines.some((l) => l.id === p?.lineId)) throw validationError("prices has an unknown lineId");
    await setLinePrice(q, actor, p.lineId, paise(p.boughtPricePaise, "boughtPricePaise"));
  }
  await q(`UPDATE restaurent.purchase_order SET state = 'ordered', confirmed_by = $2, confirmed_at = now(),
             updated_at = now() WHERE id = $1`, [id, actor.actorId]);
  await audit(q, actor, "purchase.confirm", "purchase_order", id, { poNumber: po.poNumber });
  return getPurchase(q, actor, id);
});

const purchaseCancel = as("purchase_order_cancel", RUN, async (q, actor, input) => {
  const po = await getPurchase(q, actor, input.purchaseOrderId);
  if (po.state === "cancelled") return po;
  await q("UPDATE restaurent.purchase_order SET state = 'cancelled', updated_at = now() WHERE id = $1", [po.id]);
  await audit(q, actor, "purchase.cancel", "purchase_order", po.id, { poNumber: po.poNumber, from: po.state });
  return getPurchase(q, actor, po.id);
});

const purchaseReceive = as("purchase_order_receive", RUN, async (q, actor, input) => {
  const po = await getPurchase(q, actor, input.purchaseOrderId);
  // No lines = everything that is still to come.
  const lines = input.lines === undefined
    ? po.lines.filter((l) => l.qty > l.receivedQty)
      .map((l) => ({ lineId: l.id, qty: quantity(Math.round((l.qty - l.receivedQty) * 1000) / 1000, "qty") }))
    : (Array.isArray(input.lines) ? input.lines : []).map((l, i) => ({
      lineId: assertUuid(l?.lineId, `lines[${i}].lineId`), qty: quantity(l.qty, `lines[${i}].qty`) }));
  if (!lines.length && input.close !== true) throw validationError("nothing to receive");
  const [{ state }] = await q("SELECT restaurent_app.purchase_order_receive($1,$2::jsonb,$3,$4) AS state",
    [po.id, JSON.stringify(lines), input.close === true, idempotencyKey(input)]);
  await audit(q, actor, "purchase.receive", "purchase_order", po.id,
    { poNumber: po.poNumber, state, items: lines.length });
  return getPurchase(q, actor, po.id);
});

registerTools({
  stock_list: stockList, stock_item_get: stockItemGet, stock_item_save: stockItemSave,
  stock_move: stockMove, menu_stock_set: menuStockSet,
  supplier_list: supplierList, supplier_save: supplierSave,
  purchase_order_list: purchaseList, purchase_order_save: purchaseSave,
  purchase_order_draft_low_stock: draftLowStock, purchase_order_confirm: purchaseConfirm,
  purchase_order_cancel: purchaseCancel, purchase_order_receive: purchaseReceive,
});
