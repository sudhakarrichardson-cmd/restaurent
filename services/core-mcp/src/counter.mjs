// Counter add-ons (migration 0016, docs/add-ons.md): pausing online orders,
// discount approval codes and the cash drawer.
import { randomInt } from "node:crypto";
import { ApiError } from "./auth.mjs";
import { FRONT, assertUuid, audit, iso, isPlainObject, num, optionalString, registerTools, validationError } from "./tools.mjs";
import { idempotencyKey, inModule, paise, requiredText } from "./ops-common.mjs";
import { approvalHmac, discountLimit } from "./pricing-addons.mjs";

const RUN = ["owner", "manager"];
const as = (tool, module, roles, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles, tool, module, input }, (q, who, config) => fn(q, who, input, config));

// ----------------------------------------------------------------- pause --
const MAX_PAUSE = 12 * 60;
const pause = as("orders_pause_set", "pause_orders", FRONT, async (q, actor, input) => {
  const minutes = input.minutes;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_PAUSE) {
    throw validationError(`minutes must be 0 (take orders again) to ${MAX_PAUSE}`);
  }
  const reason = optionalString(input.reason, "reason", { max: 200 });
  const [row] = await q(
    `INSERT INTO restaurent.branch_pause (tenant_id, branch_id, paused_until, reason, set_by)
     VALUES ($1,$2, CASE WHEN $3::int > 0 THEN now() + make_interval(mins => $3::int) END, $4, $5)
     ON CONFLICT (tenant_id, branch_id) DO UPDATE SET paused_until = excluded.paused_until,
       reason = excluded.reason, set_by = excluded.set_by, updated_at = now() RETURNING paused_until`,
    [actor.tenantId, actor.branchId, minutes, minutes ? reason : null, actor.actorId]);
  await audit(q, actor, minutes ? "orders.pause" : "orders.resume", "branch", actor.branchId, { minutes, reason });
  return { pausedUntil: iso(row.paused_until) };
});

// ------------------------------------------------------------- discounts --
const CODE_MINUTES = 10;
/** A manager's or owner's code for one discount that is above a limit. */
const approve = as("discount_approve", "discounts", RUN, async (q, actor, input, config) => {
  const bp = input.maxPercentBp;
  const limit = discountLimit(config, actor.role);
  if (!Number.isInteger(bp) || bp < 1 || bp > 10000) throw validationError("maxPercentBp must be 1..10000");
  if (bp > limit) {
    throw new ApiError("FORBIDDEN_SCOPE", `you can approve at most ${limit / 100}%; ask the owner`, 403, { limitBp: limit });
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const [row] = await q(
    `INSERT INTO restaurent.discount_approval
       (tenant_id, branch_id, code_hmac, max_percent_bp, approved_by, approved_role, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7::int)) RETURNING id, expires_at`,
    [actor.tenantId, actor.branchId, approvalHmac(actor, code), bp, actor.actorId, actor.role, CODE_MINUTES]);
  await audit(q, actor, "discount.approve", "discount_approval", row.id, { maxPercentBp: bp });
  return { code, maxPercentBp: bp, expiresAt: iso(row.expires_at) };
});

// ----------------------------------------------------------- cash drawer --
const openDay = async (q, actor) => (await q(
  "SELECT * FROM restaurent.cash_day WHERE tenant_id = $1 AND branch_id = $2 AND closed_at IS NULL",
  [actor.tenantId, actor.branchId]))[0] ?? null;
async function needOpenDay(q, actor) {
  const day = await openDay(q, actor);
  if (!day) throw new ApiError("STATE_CONFLICT", "the cash drawer is not open yet", 409);
  return day;
}
const moves = async (q, dayId) => (await q(
  "SELECT * FROM restaurent.cash_move WHERE cash_day_id = $1 ORDER BY created_at DESC LIMIT 200", [dayId]))
  .map((m) => ({ id: m.id, amountPaise: num(m.amount_paise), reason: m.reason, at: iso(m.created_at) }));

/** The cashier sees what they did, never what ought to be in the drawer. */
async function dayView(q, actor, day) {
  if (!day) return { open: null };
  const sees = RUN.includes(actor.role);
  const [sum] = sees ? await q("SELECT restaurent_app.cash_day_expected($1) AS s", [day.id]) : [];
  return { open: { id: day.id, openedAt: iso(day.opened_at), openingPaise: num(day.opening_paise),
    moves: await moves(q, day.id), ...(sees ? { summary: sum.s } : {}) } };
}
const status = as("cash_day_status", "day_close", FRONT, async (q, actor) => dayView(q, actor, await openDay(q, actor)));
const open = as("cash_day_open", "day_close", FRONT, async (q, actor, input) => {
  if (await openDay(q, actor)) throw new ApiError("STATE_CONFLICT", "the cash drawer is already open", 409);
  const amount = paise(input.openingPaise, "openingPaise");
  const [row] = await q(
    `INSERT INTO restaurent.cash_day (tenant_id, branch_id, opening_paise, opened_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id, branch_id) WHERE closed_at IS NULL DO NOTHING RETURNING *`,
    [actor.tenantId, actor.branchId, amount, actor.actorId]);
  if (!row) throw new ApiError("STATE_CONFLICT", "the cash drawer is already open", 409);
  await audit(q, actor, "cash_day.open", "cash_day", row.id, { openingPaise: amount });
  return dayView(q, actor, row);
});
const move = as("cash_day_move", "day_close", FRONT, async (q, actor, input) => {
  const amount = input.amountPaise;
  if (!Number.isSafeInteger(amount) || amount === 0) {
    throw validationError("amountPaise must be above 0 to put cash in, or below 0 to take it out");
  }
  const reason = requiredText(input.reason, "reason", 200);
  const day = await needOpenDay(q, actor);
  const [row] = await q(
    `INSERT INTO restaurent.cash_move (tenant_id, branch_id, cash_day_id, amount_paise, reason, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id`,
    [actor.tenantId, actor.branchId, day.id, amount, reason, `${actor.actorId}:${idempotencyKey(input)}`, actor.actorId]);
  if (row) await audit(q, actor, "cash_day.move", "cash_day", day.id, { amountPaise: amount, reason });
  return dayView(q, actor, day);
});
const finish = as("cash_day_close", "day_close", FRONT, async (q, actor, input) => {
  const counted = paise(input.countedPaise, "countedPaise");
  const note = optionalString(input.note, "note", { max: 300 });
  const day = await needOpenDay(q, actor);
  await q("SELECT restaurent_app.cash_day_close($1,$2,$3)", [day.id, counted, note]);
  await audit(q, actor, "cash_day.close", "cash_day", day.id, { countedPaise: counted });
  if (!RUN.includes(actor.role)) return { id: day.id, countedPaise: counted };
  const [row] = await q("SELECT * FROM restaurent.cash_day WHERE id = $1", [day.id]);
  return dayRow(row);
});
const dayRow = (d) => ({
  id: d.id, openedAt: iso(d.opened_at), closedAt: iso(d.closed_at), openingPaise: num(d.opening_paise),
  countedPaise: num(d.counted_paise), expectedPaise: num(d.expected_paise),
  differencePaise: num(d.counted_paise) - num(d.expected_paise),
  summary: isPlainObject(d.summary) ? d.summary : null, note: d.note, openedBy: d.opened_by, closedBy: d.closed_by,
});
const days = as("cash_day_list", "day_close", RUN, async (q, actor, input) => {
  if (input.cashDayId) {
    const id = assertUuid(input.cashDayId, "cashDayId");
    const [row] = await q("SELECT * FROM restaurent.cash_day WHERE id = $1 AND branch_id = $2 AND closed_at IS NOT NULL",
      [id, actor.branchId]);
    if (!row) throw new ApiError("NOT_FOUND", "day not found", 404);
    return { days: [{ ...dayRow(row), moves: await moves(q, id) }] };
  }
  return { days: (await q(
    `SELECT * FROM restaurent.cash_day WHERE tenant_id = $1 AND branch_id = $2 AND closed_at IS NOT NULL
      ORDER BY opened_at DESC LIMIT 62`, [actor.tenantId, actor.branchId])).map(dayRow) };
});

registerTools({
  orders_pause_set: pause, discount_approve: approve,
  cash_day_status: status, cash_day_open: open, cash_day_move: move, cash_day_close: finish, cash_day_list: days,
});
