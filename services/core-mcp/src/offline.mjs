// Orders taken by the staff app while the internet was down (migration 0015).
//
// The app keeps each order in a waiting list with its own key, and sends it
// when the connection is back. Three answers are possible, and in each one the
// order is safe on the server:
//   synced     it is an order now (also when it was sent before)
//   conflict   it no longer fits; the owner or manager decides
//   discarded  the owner or manager has already dropped it
// Anything else is an error, and the app keeps the order and tries again.
import { ApiError } from "./auth.mjs";
import {
  FRONT, TOOLS, assertPlainObject, assertUuid, audit, ensureBranch, iso, num,
  optionalString, orderManualCreate, priceCart, registerTools, requireRole, transitionOrder,
  validationError, withActor,
} from "./tools.mjs";
import { requiredText, timestamp } from "./ops-common.mjs";

const OLDEST_DAYS = 7;
// Not the order's fault: the app must try again, or sign in again.
const TRY_AGAIN = ["UNAUTHENTICATED", "IDEMPOTENCY_IN_PROGRESS", "RATE_LIMITED", "INTERNAL"];

const conflictRow = (r) => ({
  id: r.id, offlineNumber: r.offline_number, capturedAt: iso(r.captured_at), code: r.code, message: r.message,
  state: r.state, shownTotalPaise: num(r.shown_total_paise), serverTotalPaise: num(r.server_total_paise),
  takenBy: r.taken_name ?? r.taken_role ?? null, orderId: r.order_id, resolution: r.resolution,
  orderType: r.payload.order.orderType, customerName: r.payload.order.customer?.name ?? null,
  customerPhone: r.payload.order.customer?.phone ?? null, slotId: r.payload.order.slotId ?? null,
  paymentCollected: r.payload.order.paymentCollected ?? null,
  lines: r.payload.shown.lines, deliveryPaise: r.payload.shown.deliveryPaise,
});

function readCapture(input) {
  const order = assertPlainObject(input.order, "order");
  const shown = assertPlainObject(input.shown, "shown");
  if (!Array.isArray(order.lines) || !Array.isArray(shown.lines) || shown.lines.length !== order.lines.length
      || !shown.lines.length || shown.lines.length > 50) {
    throw validationError("shown.lines must match order.lines");
  }
  const money = (v, field) => {
    if (!Number.isSafeInteger(v) || v < 0) throw validationError(`${field} must be a whole number of paise`);
    return v;
  };
  const key = assertUuid(input.offlineKey, "offlineKey");
  const number = requiredText(input.offlineNumber, "offlineNumber", 30);
  // A phone clock that runs ahead must not put a sale into tomorrow.
  const capturedAt = new Date(Math.min(timestamp(input.capturedAt, "capturedAt").getTime(), Date.now()));
  return {
    key, number, capturedAt: capturedAt.toISOString(),
    kotPrinted: input.kotPrinted === true, handedOver: input.handedOver === true,
    order: Object.fromEntries(["entry", "customer", "lines", "orderType", "paymentMethod", "address", "slotId",
      "paymentCollected", "note", "branchId"].filter((k) => order[k] !== undefined && order[k] !== null)
      .map((k) => [k, order[k]])),
    shown: {
      totalPaise: money(shown.totalPaise, "shown.totalPaise"),
      deliveryPaise: money(shown.deliveryPaise ?? 0, "shown.deliveryPaise"),
      lines: shown.lines.map((l, i) => ({
        name: requiredText(l?.name, `shown.lines[${i}].name`, 200), qty: order.lines[i]?.qty ?? null,
        unitPricePaise: money(l.unitPricePaise, `shown.lines[${i}].unitPricePaise`) })),
    },
  };
}

const place = (db, actor, c, extra = {}) => orderManualCreate(db, actor, {
  ...c.order, ...extra.order, entrySurface: "android_app", idempotencyKey: `offline:${c.key}`,
  ...(extra.free ? {} : { expectedTotalPaise: c.shown.totalPaise }),
  _offline: { key: c.key, number: c.number, capturedAt: c.capturedAt, kotPrinted: c.kotPrinted, ...extra.offline },
});

const orderByKey = async (q, actor, key) => (await q(
  "SELECT id FROM restaurent.orders WHERE tenant_id = $1 AND offline_key = $2", [actor.tenantId, key]))[0]?.id ?? null;
const conflicts = (q, actor, where, params) => q(
  `SELECT c.*, m.display_name AS taken_name, m.role AS taken_role FROM restaurent.offline_conflict c
     LEFT JOIN restaurent.membership m ON m.id = c.taken_by AND m.tenant_id = c.tenant_id
    WHERE c.tenant_id = $1 AND c.branch_id = $2 ${where} ORDER BY c.created_at DESC LIMIT 200`,
  [actor.tenantId, actor.branchId, ...params]);

// A counter order that the customer has already taken away does not go through
// the kitchen screen again. If a step is refused, the order simply stays in
// the queue and staff close it by hand.
async function finish(db, actor, orderId, handedOver) {
  if (handedOver) {
    const now = await TOOLS.order_status(db, actor, { orderId });
    const steps = { accepted: ["ready", "picked_up"], ready: ["picked_up"] }[now.state] ?? [];
    if (now.orderType === "takeaway" && now.collectAmountPaise === 0) {
      for (const to of steps) await transitionOrder(db, actor, orderId, to, { reason: "handed over while offline" });
    }
  }
  return TOOLS.order_status(db, actor, { orderId });
}

async function known(db, actor, key) {
  return withActor(db, actor, async (q) => ({
    orderId: await orderByKey(q, actor, key),
    conflict: (await conflicts(q, actor, "AND c.offline_key = $3", [key]))[0] ?? null,
  }));
}

async function sync(db, actor, input = {}) {
  requireRole(actor, FRONT, "offline_order_sync");
  assertPlainObject(input, "input");
  const c = readCapture(input);
  const effective = await ensureBranch(db, actor, c.order);
  const before = await known(db, effective, c.key);
  if (before.orderId) {
    return { status: "synced", replayed: true, order: await finish(db, effective, before.orderId, c.handedOver) };
  }
  if (before.conflict) {
    return { status: before.conflict.state === "discarded" ? "discarded" : "conflict",
      conflict: conflictRow(before.conflict) };
  }
  let problem;
  if (Date.now() - Date.parse(c.capturedAt) > OLDEST_DAYS * 86_400_000) {
    problem = new ApiError("TOO_OLD", `taken more than ${OLDEST_DAYS} days ago`, 409);
  } else {
    try {
      const placed = await place(db, effective, c);
      return { status: "synced", replayed: placed.idempotentReplay === true,
        order: await finish(db, effective, placed.orderId, c.handedOver) };
    } catch (err) {
      // Two phones, or two tries, at the same moment: the first one counts.
      const now = await known(db, effective, c.key);
      if (now.orderId) {
        return { status: "synced", replayed: true, order: await finish(db, effective, now.orderId, c.handedOver) };
      }
      if (!(err instanceof ApiError) || err.status >= 500 || TRY_AGAIN.includes(err.code)) throw err;
      problem = err;
    }
  }
  const row = await withActor(db, effective, async (q) => {
    const made = await q(
      `INSERT INTO restaurent.offline_conflict
         (tenant_id, branch_id, offline_key, offline_number, captured_at, code, message, payload,
          shown_total_paise, server_total_paise, taken_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
       ON CONFLICT (tenant_id, offline_key) DO NOTHING RETURNING id`,
      [effective.tenantId, effective.branchId, c.key, c.number, c.capturedAt, problem.code, problem.message,
       JSON.stringify(c), c.shown.totalPaise, problem.details?.totalPaise ?? null, effective.actorId]);
    if (made.length) {
      await audit(q, effective, "offline.conflict", "offline_conflict", made[0].id,
        { offlineNumber: c.number, code: problem.code });
    }
    return (await conflicts(q, effective, "AND c.offline_key = $3", [c.key]))[0];
  });
  return { status: "conflict", conflict: conflictRow(row) };
}

async function list(db, actor, input = {}) {
  requireRole(actor, FRONT, "offline_conflict_list");
  const effective = await ensureBranch(db, actor, input);
  return withActor(db, effective, async (q) => {
    const rows = await conflicts(q, effective, input.openOnly === false ? "" : "AND c.state = 'open'", []);
    return { conflicts: rows.map(conflictRow), open: rows.filter((r) => r.state === "open").length };
  });
}

/**
 * as_taken       it stands with the prices the customer was told
 * current_price  it stands with today's prices
 * discard        it is dropped, with a reason
 */
async function resolve(db, actor, input = {}) {
  requireRole(actor, ["owner", "manager"], "offline_conflict_resolve");
  const id = assertUuid(input.conflictId, "conflictId");
  if (!["as_taken", "current_price", "discard"].includes(input.action)) {
    throw validationError("action must be as_taken, current_price or discard");
  }
  const reason = optionalString(input.reason, "reason", { max: 300 });
  if (input.action === "discard" && !reason) throw validationError("say why this order is dropped");
  const effective = await ensureBranch(db, actor, input);
  const row = await withActor(db, effective, async (q) => (await conflicts(q, effective, "AND c.id = $3", [id]))[0]);
  if (!row) throw new ApiError("NOT_FOUND", "not found", 404);
  if (row.state !== "open") throw new ApiError("STATE_CONFLICT", `already ${row.state}`, 409);
  const c = row.payload;
  let order = null;
  if (input.action !== "discard") {
    const asTaken = input.action === "as_taken"
      ? { unitPricesPaise: c.shown.lines.map((l) => l.unitPricePaise), deliveryPaise: c.shown.deliveryPaise } : null;
    // A booked time that is full: another one, or none (cook it now).
    const slot = input.slotId === undefined ? {} : { slotId: input.slotId };
    const extra = { free: true, order: slot, offline: { approved: true, asTaken } };
    const { quote } = await withActor(db, effective,
      (q) => priceCart(q, effective, { ...c.order, _offline: extra.offline }));
    // The customer paid what they were told; a dearer order still has the rest due.
    const paid = c.order.paymentCollected;
    if (paid) {
      extra.order.paymentCollected = { ...paid,
        amountPaise: Math.min(paid.amountPaise ?? c.shown.totalPaise, quote.grand_total_paise) };
    }
    if (asTaken) {
      if (quote.grand_total_paise !== c.shown.totalPaise) {
        throw new ApiError("STATE_CONFLICT",
          "the tax settings have changed since, so the old total cannot be kept; use today's prices", 409,
          { totalPaise: quote.grand_total_paise });
      }
    }
    const done = await known(db, effective, c.key);
    order = await finish(db, effective,
      done.orderId ?? (await place(db, effective, c, extra)).orderId, c.handedOver);
  }
  return withActor(db, effective, async (q) => {
    const changed = await q(
      `UPDATE restaurent.offline_conflict SET state = $2, order_id = $3, resolved_by = $4, resolved_at = now(), resolution = $5
        WHERE id = $1 AND state = 'open' RETURNING id`,
      [id, order ? "accepted" : "discarded", order?.orderId ?? null, effective.actorId,
       order ? input.action : reason]);
    if (changed.length) {
      await audit(q, effective, `offline.${input.action}`, "offline_conflict", id,
        { offlineNumber: row.offline_number, orderId: order?.orderId ?? null, reason,
          shownTotalPaise: num(row.shown_total_paise), totalPaise: order?.totalPaise ?? null });
    }
    return { conflict: conflictRow((await conflicts(q, effective, "AND c.id = $3", [id]))[0]), order };
  });
}

registerTools({ offline_order_sync: sync, offline_conflict_list: list, offline_conflict_resolve: resolve });
