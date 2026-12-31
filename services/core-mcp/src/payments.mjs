// Online payment and refunds (migration 0014, docs/state-machines 2 and 5,
// docs/money section 7).
//
// Nobody can tell Core that something is paid except the payment company's
// signed message. The company is called outside a transaction: first we write
// down what we are going to ask, then we ask, then we write the answer. If the
// server stops in between, the refund still stands as "pending" and can be
// sent again, and the company refunds the same part only once.
import { refundQuote } from "../../../packages/contracts/money.mjs";
import { ApiError } from "./auth.mjs";
import { paymentProvider, standIn } from "./payment-provider.mjs";
import {
  FRONT, assertUuid, audit, ensureBranch, fetchOrder, hooks, iso, loadConfig, moduleOn, num, optionalString,
  registerTools, requireRole, transitionOrder, validationError, withActor,
} from "./tools.mjs";
import { idempotencyKey, requiredText } from "./ops-common.mjs";

const PROVIDER = { tenantId: null, role: "provider" };
const ATTEMPT_MINUTES = 15;
const UNPAID_ORDER_MINUTES = 30;
const RUN = ["owner", "manager"];
const warn = (msg, err) => console.log(JSON.stringify({
  ts: new Date().toISOString(), level: "error", service: "core-mcp", msg, error: String(err?.message ?? err) }));

function provider() {
  const p = paymentProvider();
  if (!p) throw new ApiError("MODULE_DISABLED", "online payment is not connected for this restaurant", 403);
  return p;
}

// ---------------------------------------------------------------- paying --
async function start(db, actor, input = {}) {
  requireRole(actor, ["customer", ...FRONT], "payment_online_start");
  const company = provider();
  const orderId = assertUuid(input.orderId, "orderId");
  const { attempt, orderNumber } = await withActor(db, actor, async (q) => {
    await q("SELECT restaurent_app.online_payment_sweep()");
    const [a] = await q("SELECT * FROM restaurent_app.online_payment_start($1,$2,$3)",
      [orderId, company.name, ATTEMPT_MINUTES]);
    return { attempt: a, orderNumber: num((await fetchOrder(q, orderId)).order_number) };
  });
  let { checkout } = attempt;
  if (!attempt.provider_ref) {
    const opened = await company.open({ attemptId: attempt.id, amountPaise: num(attempt.amount_paise), orderNumber });
    checkout = opened.checkout;
    await withActor(db, actor, (q) => q("SELECT restaurent_app.online_payment_opened($1,$2,$3::jsonb)",
      [attempt.id, opened.ref, JSON.stringify(checkout)]));
  }
  return { attemptId: attempt.id, orderId, amountPaise: num(attempt.amount_paise), checkout,
    testMode: company.testMode === true, expiresAt: iso(attempt.expires_at) };
}

/** POST /payments/webhook */
export async function paymentWebhook(db, { headers, rawBody }) {
  const company = provider();
  let event;
  try { event = company.read(headers, rawBody); } catch (err) {
    if (err instanceof ApiError) throw err;
    throw validationError("the payment message is not readable");
  }
  for (const field of ["eventId", "kind", "ref"]) {
    if (typeof event[field] !== "string" || !event[field] || event[field].length > 200) {
      throw validationError(`the payment message has no ${field}`);
    }
  }
  if (event.kind === "payment_paid" && !Number.isSafeInteger(event.amountPaise)) {
    throw validationError("the payment message has no amount");
  }
  const [r] = await withActor(db, PROVIDER, async (q) => {
    const rows = await q("SELECT * FROM restaurent_app.payment_event_apply($1,$2,$3,$4,$5,$6,$7)",
      [company.name, event.eventId, event.kind, event.ref, event.paymentRef ?? null,
       event.amountPaise ?? null, event.failure ?? null]);
    // Rolls back, so that the company sends it again: we may just be slower
    // than it is.
    if (rows[0].outcome === "unknown") throw new ApiError("NOT_FOUND", "unknown payment", 404);
    return rows;
  });
  if (r.refund_id && ["refunding_closed_order", "paid_refunding_extra"].includes(r.outcome)) {
    await sendRefund(db, { ...PROVIDER }, r.refund_id);
  }
  return { outcome: r.outcome };
}

/** The local demo's "bank page": sends the same message a company would. */
async function standInComplete(db, actor, input = {}) {
  requireRole(actor, ["customer", ...FRONT], "payment_test_complete");
  if (provider() !== standIn) throw new ApiError("NOT_FOUND", "only for test payments", 404);
  if (!["paid", "failed"].includes(input.outcome)) throw validationError("outcome must be paid or failed");
  const [a] = await withActor(db, actor, (q) => q(
    "SELECT * FROM restaurent.payment_attempt WHERE id = $1", [assertUuid(input.attemptId, "attemptId")]));
  if (!a) throw new ApiError("NOT_FOUND", "payment not found", 404);
  return paymentWebhook(db, standIn.message(input.outcome === "paid"
    ? { kind: "payment_paid", ref: a.provider_ref, paymentRef: `test_pay_${a.id}`, amountPaise: num(a.amount_paise) }
    : { kind: "payment_failed", ref: a.provider_ref }));
}

// --------------------------------------------------------------- refunds --
const partRow = (p) => ({ id: p.id, method: p.method, amountPaise: num(p.amount_paise), state: p.state,
  reference: p.reference, failure: p.failure, settledAt: iso(p.settled_at) });
const refundRow = (r, parts) => ({
  id: r.id, orderId: r.order_id, orderNumber: r.order_number === undefined ? undefined : num(r.order_number),
  customerName: r.customer_name_snapshot, kind: r.kind, state: r.state, amountPaise: num(r.amount_paise),
  reason: r.reason, creditNote: r.credit_note_number ? {
    number: r.credit_note_number, issuedAt: iso(r.credit_note_issued_at), against: r.invoice_number ?? null,
    invoiceIssuedAt: iso(r.invoice_issued_at ?? null), seller: r.invoice_seller ?? null, snapshot: r.snapshot } : null,
  createdAt: iso(r.created_at), parts: parts.filter((p) => p.refund_id === r.id).map(partRow),
});
async function refunds(q, where, params) {
  const rows = await q(
    `SELECT r.*, o.order_number, o.customer_name_snapshot, o.invoice_number, o.invoice_issued_at, o.invoice_seller
       FROM restaurent.refund r JOIN restaurent.orders o ON o.id = r.order_id
      WHERE ${where} ORDER BY r.state = 'done', r.created_at DESC LIMIT 200`, params);
  const parts = await q("SELECT * FROM restaurent.refund_part WHERE refund_id = ANY($1::uuid[]) ORDER BY created_at",
    [rows.map((r) => r.id)]);
  return rows.map((r) => refundRow(r, parts));
}

/** Ask the company for the online parts of a refund. Never throws. */
async function sendRefund(db, actor, refundId, retry = false) {
  try {
    const parts = await withActor(db, actor, (q) => q(
      "SELECT * FROM restaurent_app.refund_to_send($1,$2)", [refundId, retry]));
    for (const part of parts) {
      let answer = null, failure = null;
      try {
        answer = await provider().refund({ partId: part.id, paymentRef: part.payment_ref,
          amountPaise: num(part.amount_paise) });
      } catch (err) { failure = String(err?.message ?? err).slice(0, 300); }
      await withActor(db, PROVIDER, (q) => q("SELECT restaurent_app.refund_sent($1,$2,$3)",
        [part.id, answer?.ref ?? null, failure]));
      if (answer?.message) await paymentWebhook(db, answer.message);
    }
  } catch (err) { warn("refund not sent; it stays open in the refund list", err); }
}

// What is already paid and given back, for refundQuote.
async function moneySoFar(q, orderId) {
  const [{ paid }] = await q(
    `SELECT coalesce(sum(amount_paise),0) AS paid FROM restaurent.payment
      WHERE order_id = $1 AND state IN ('paid','partially_paid')`, [orderId]);
  const old = await q("SELECT kind, amount_paise, snapshot FROM restaurent.refund WHERE order_id = $1", [orderId]);
  const extra = old.filter((r) => r.kind === "overpaid").reduce((a, r) => a + num(r.amount_paise), 0);
  const real = old.filter((r) => r.kind !== "overpaid");
  return {
    paid: num(paid) - extra, back: real.reduce((a, r) => a + num(r.amount_paise), 0),
    lines: real.flatMap((r) => r.snapshot?.lines ?? []),
    delivery: real.some((r) => r.snapshot?.delivery),
  };
}

function quoteRefund(order, soFar, requests, refundDelivery) {
  try {
    return refundQuote(order.quote_snapshot, requests, {
      refund_delivery: refundDelivery && !soFar.delivery, invoice_issued: order.invoice_number !== null,
      amount_paid_paise: soFar.paid,
      already_refunded: { total_paise: soFar.back, lines: soFar.lines, delivery_refunded: soFar.delivery },
    });
  } catch (err) {
    if (!err.code) throw err;
    throw new ApiError(err.code, err.code === "REFUND_EXCEEDS_PAID" ? "that is more than was paid on this order"
      : err.message, 400);
  }
}

// Cancelled or refused before the kitchen started: everything goes back.
// Later than that the owner decides, with refund_create.
hooks.orderClosed = async (q, actor, order, from) => {
  if (!["placed", "scheduled_pending_acceptance", "scheduled", "accepted"].includes(from)) return null;
  const soFar = await moneySoFar(q, order.id);
  const amount = soFar.paid - soFar.back;
  if (amount <= 0) return null;
  // The credit note takes back the whole invoice, even if only part was paid.
  const snapshot = quoteRefund(order, { ...soFar, paid: null }, { full: true }, true);
  const [{ id }] = await q("SELECT restaurent_app.refund_open($1,'order_closed',$2,$3::jsonb,$4,$5) AS id",
    [order.id, amount, JSON.stringify(snapshot), order.state_reason ?? `order ${order.state}`, `closed:${order.id}`]);
  await audit(q, actor, "refund.create", "orders", order.id, { refundId: id, amountPaise: amount, automatic: true });
  return id;
};
hooks.sendRefund = sendRefund;
hooks.orderRefunds = (q, orderId) => refunds(q, "r.order_id = $1", [orderId]);
hooks.onlinePayment = () => {
  const p = paymentProvider();
  return p ? { ready: true, testMode: p.testMode === true } : null;
};
// Online orders that nobody paid for do not stay in the queue for ever.
hooks.beforeQueue = async (db, actor) => {
  const stale = await withActor(db, actor, async (q) => {
    if (!moduleOn((await loadConfig(q, actor)).public, "online_payment")) return [];
    await q("SELECT restaurent_app.online_payment_sweep()");
    return q(
      `SELECT id FROM restaurent.orders WHERE tenant_id = $1 AND payment_method = 'online_now'
          AND state IN ('placed','scheduled_pending_acceptance') AND payment_state = 'unpaid'
          AND created_at < now() - make_interval(mins => $2) LIMIT 20`, [actor.tenantId, UNPAID_ORDER_MINUTES]);
  });
  for (const { id } of stale) {
    try {
      await transitionOrder(db, actor, id, "cancelled",
        { reason: "the online payment was not completed", stateMachineActor: "system" });
    } catch (err) { if (err?.code !== "STATE_CONFLICT") throw err; }
  }
};

async function planRefund(q, actor, input) {
  const order = await fetchOrder(q, input.orderId, { forUpdate: true });
  const started = await q(
    "SELECT 1 FROM restaurent.order_status_history WHERE order_id = $1 AND state IN ('preparing','ready') LIMIT 1", [order.id]);
  if (actor.role !== "owner" && started.length && !["delivered", "picked_up"].includes(order.state)) {
    throw new ApiError("FORBIDDEN_SCOPE", "once cooking has started, the owner decides about a refund", 403);
  }
  if (input.full !== true && !Array.isArray(input.lines)) throw validationError("choose full, or the lines to refund");
  const soFar = await moneySoFar(q, order.id);
  const requests = input.full === true ? { full: true } : input.lines.map((l) => ({ line_index: l?.lineIndex, qty: l?.qty }));
  const quote = quoteRefund(order, input.full === true ? { ...soFar, paid: null } : soFar,
    requests, input.refundDelivery === true);
  // "Everything" on a part-paid order is what was paid.
  const amount = Math.min(quote.refund_total_paise, soFar.paid - soFar.back);
  if (amount <= 0) throw new ApiError("REFUND_EXCEEDS_PAID", "nothing is left to give back on this order", 409);
  return { order, soFar, quote, amount };
}
const quoteOut = ({ order, soFar, quote, amount }) => ({
  orderId: order.id, amountPaise: amount, paidPaise: soFar.paid, alreadyRefundedPaise: soFar.back,
  creditNote: quote.credit_note_required,
  lines: quote.lines.map((l) => ({ lineIndex: l.line_index, name: l.name, qty: l.qty, amountPaise: l.gross_paise })),
  deliveryPaise: quote.delivery?.gross_paise ?? 0,
});

async function refundPreview(db, actor, input = {}) {
  requireRole(actor, RUN, "refund_quote");
  return withActor(db, actor, async (q) => quoteOut(await planRefund(q, actor, input)));
}

async function refundCreate(db, actor, input = {}) {
  requireRole(actor, RUN, "refund_create");
  const reason = requiredText(input.reason, "reason", 300);
  const key = `${actor.actorId}:${idempotencyKey(input)}`;
  const id = await withActor(db, actor, async (q) => {
    assertUuid(input.orderId, "orderId");
    await fetchOrder(q, input.orderId, { forUpdate: true });
    const [again] = await q("SELECT id FROM restaurent.refund WHERE tenant_id = $1 AND idempotency_key = $2 AND order_id = $3",
      [actor.tenantId, key, input.orderId]);
    if (again) return again.id;
    const { order, quote, amount } = await planRefund(q, actor, input);
    const [made] = await q("SELECT restaurent_app.refund_open($1,'items',$2,$3::jsonb,$4,$5) AS id",
      [order.id, amount, JSON.stringify(quote), reason, key]);
    await audit(q, actor, "refund.create", "orders", order.id,
      { refundId: made.id, amountPaise: amount, reason });
    return made.id;
  });
  await sendRefund(db, actor, id);
  return withActor(db, actor, async (q) => (await refunds(q, "r.id = $1", [id]))[0]);
}

async function refundList(db, actor, input = {}) {
  requireRole(actor, FRONT, "refund_list");
  const effective = await ensureBranch(db, actor, input);
  return withActor(db, effective, async (q) => {
    const list = await refunds(q, `r.tenant_id = $1 AND r.branch_id = $2 ${input.openOnly === true ? "AND r.state <> 'done'" : ""}`,
      [effective.tenantId, effective.branchId]);
    return { refunds: list, open: list.filter((r) => r.state !== "done").length };
  });
}

async function refundSettle(db, actor, input = {}) {
  requireRole(actor, RUN, "refund_settle");
  const partId = assertUuid(input.partId, "partId");
  const reference = optionalString(input.reference, "reference", { max: 100 });
  return withActor(db, actor, async (q) => {
    await q("SELECT restaurent_app.refund_settle($1,$2)", [partId, reference]);
    const [r] = await refunds(q, "r.id = (SELECT refund_id FROM restaurent.refund_part WHERE id = $1)", [partId]);
    await audit(q, actor, "refund.settle", "orders", r.orderId, { refundId: r.id, partId });
    return r;
  });
}

async function refundRetry(db, actor, input = {}) {
  requireRole(actor, RUN, "refund_retry");
  const id = assertUuid(input.refundId, "refundId");
  await sendRefund(db, actor, id, true);
  return withActor(db, actor, async (q) => {
    const [r] = await refunds(q, "r.id = $1", [id]);
    if (!r) throw new ApiError("NOT_FOUND", "refund not found", 404);
    await audit(q, actor, "refund.retry", "orders", r.orderId, { refundId: id, state: r.state });
    return r;
  });
}

registerTools({
  payment_online_start: start, payment_test_complete: standInComplete,
  refund_quote: refundPreview, refund_create: refundCreate, refund_list: refundList,
  refund_settle: refundSettle, refund_retry: refundRetry,
});
