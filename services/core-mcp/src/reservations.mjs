// Table reservations (migration 0013, docs/state-machines section 4).
import { canTransition } from "../../../packages/contracts/state-machines.mjs";
import { ApiError, normalizePhone } from "./auth.mjs";
import {
  FRONT, assertUuid, audit, guestActor, isPlainObject, iso, num, optionalString,
  registerTools, validationError,
} from "./tools.mjs";
import {
  day, dayRange, idempotencyKey, inModule, optionalUuid, requiredText, timestamp,
} from "./ops-common.mjs";

const ALL = ["guest", "customer", ...FRONT];
const ANSWER_MINUTES = 30;
const as = (tool, roles, fn, module = "table_reservations") => async (db, actor, input = {}) =>
  inModule(db, actor ?? await guestActor(db, input), { roles, tool, module, input },
    (q, who, config) => fn(q, who, input, config));

/** public_config.reservations with its defaults. */
export function bookingRules(config) {
  const own = isPlainObject(config.reservations) ? config.reservations : {};
  const whole = (v, min, max, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);
  return {
    minutes: whole(own.duration_minutes, 15, 600, 90),
    maxParty: whole(own.max_party, 1, 100, 12),
    daysAhead: whole(own.days_ahead, 1, 90, 30),
    leadMinutes: whole(own.lead_minutes, 0, 2880, 60),
    graceMinutes: whole(own.grace_minutes, 0, 240, 15),
    autoConfirm: own.auto_confirm === true,
  };
}

const row = (r, actor) => ({
  id: r.id, number: num(r.reservation_number), state: r.state, name: r.customer_name,
  phone: r.customer_phone, partySize: r.party_size, startsAt: iso(r.starts_at), endsAt: iso(r.ends_at),
  requestedStartsAt: iso(r.requested_starts_at), respondBy: iso(r.respond_by),
  note: r.note, reason: r.reason, createdAt: iso(r.created_at),
  ...(actor.role === "customer" ? {} : {
    channel: r.channel, tableIds: r.table_ids, tables: r.tables ?? [],
  }),
});
const find = (q, actor, where, params) => q(
  `SELECT r.*, (SELECT array_agg(t.name ORDER BY t.name) FROM restaurent.dining_table t
                 WHERE t.id = ANY (r.table_ids)) AS tables
     FROM restaurent.reservation r
    WHERE r.tenant_id = $1 AND r.branch_id = $2 ${where} ORDER BY r.starts_at, r.reservation_number LIMIT 500`,
  [actor.tenantId, actor.branchId, ...params]);
async function one(q, actor, id) {
  const [r] = await find(q, actor, "AND r.id = $3", [assertUuid(id, "reservationId")]);
  if (!r) throw new ApiError("NOT_FOUND", "booking not found", 404);
  return r;
}

function party(value, max) {
  if (!Number.isInteger(value) || value < 1) throw validationError("partySize must be a whole number");
  if (value > max) {
    throw new ApiError("VALIDATION_ERROR", `online booking is for up to ${max} people; please call us`, 400,
      { maxParty: max });
  }
  return value;
}

// Every half hour inside opening hours, on one day, in the restaurant's zone.
async function timesOn(q, actor, tz, date) {
  return (await q(
    `SELECT DISTINCT t AT TIME ZONE $4 AS at
       FROM restaurent.menu_session s,
            LATERAL generate_series($3::date + s.starts_at,
              $3::date + s.ends_at + CASE WHEN s.ends_at <= s.starts_at THEN interval '1 day' ELSE interval '0' END
                - interval '30 minutes', interval '30 minutes') AS t
      WHERE s.tenant_id = $1 AND s.is_enabled AND (s.branch_id IS NULL OR s.branch_id = $2)
      ORDER BY 1`, [actor.tenantId, actor.branchId, date, tz])).map((r) => new Date(r.at));
}

const availability = as("reservation_availability", ALL, async (q, actor, input, config) => {
  const rules = bookingRules(config);
  const { tz, today } = await dayRange(q, config, {});
  const date = input.date ? day(input.date, "date") : today;
  const size = party(input.partySize ?? 2, actor.role === "guest" || actor.role === "customer" ? rules.maxParty : 100);
  const ahead = (Date.parse(date) - Date.parse(today)) / 86_400_000;
  const earliest = Date.now() + rules.leadMinutes * 60_000;
  const times = ahead < 0 || ahead > rules.daysAhead ? []
    : (await timesOn(q, actor, tz, date)).filter((t) => t.getTime() >= earliest);
  const free = times.length ? await q("SELECT * FROM restaurent_app.reservation_free($1,$2::timestamptz[],$3,$4)",
    [actor.branchId, times.slice(0, 100).map((t) => t.toISOString()), rules.minutes, size]) : [];
  return { date, today, partySize: size, maxParty: rules.maxParty, daysAhead: rules.daysAhead,
    minutes: rules.minutes, times: free.map((f) => ({ startsAt: iso(f.starts_at), available: f.free })) };
});

async function openTime(q, actor, config, startsAt) {
  const rules = bookingRules(config);
  const { tz, today } = await dayRange(q, config, {});
  const [{ date }] = await q("SELECT ($1::timestamptz AT TIME ZONE $2)::date::text AS date",
    [startsAt.toISOString(), tz]);
  // An evening that runs past midnight belongs to the day before.
  const [{ before }] = await q("SELECT ($1::date - 1)::text AS before", [date]);
  const times = [...await timesOn(q, actor, tz, before), ...await timesOn(q, actor, tz, date)];
  if (!times.some((t) => t.getTime() === startsAt.getTime())) {
    throw new ApiError("SLOT_CLOSED", "tables cannot be booked at that time", 409);
  }
  if (startsAt.getTime() < Date.now() + rules.leadMinutes * 60_000) {
    throw new ApiError("SLOT_CLOSED", "that is too soon to book; please call us", 409);
  }
  if ((Date.parse(date) - Date.parse(today)) / 86_400_000 > rules.daysAhead) {
    throw new ApiError("SLOT_CLOSED", `bookings open ${rules.daysAhead} days ahead`, 409);
  }
}

const hold = (q, id, startsAt, minutes, tables = null) => q(
  "SELECT restaurent_app.reservation_hold($1,$2,$3,$4::uuid[]) AS tables",
  [id, startsAt.toISOString(), minutes, tables]);

function tableIds(input) {
  if (input.tableIds === undefined || input.tableIds === null) return null;
  if (!Array.isArray(input.tableIds) || !input.tableIds.length || input.tableIds.length > 20) {
    throw validationError("tableIds must be a list of tables");
  }
  return [...new Set(input.tableIds.map((t, i) => assertUuid(t, `tableIds[${i}]`)))];
}

/** A customer asks; staff book directly (that is the confirmation). */
const create = as("reservation_create", ["customer", ...FRONT], async (q, actor, input, config) => {
  const rules = bookingRules(config);
  const customer = actor.role === "customer";
  const startsAt = timestamp(input.startsAt, "startsAt");
  const size = party(input.partySize, customer ? rules.maxParty : 100);
  const name = requiredText(input.name, "name", 100);
  const phone = customer ? actor.phone : input.phone ? normalizePhone(input.phone) : null;
  const note = optionalString(input.note, "note", { max: 300 });
  const key = `${actor.actorId}:${idempotencyKey(input)}`;
  const [again] = await find(q, actor, "AND r.idempotency_key = $3", [key]);
  if (again) return { ...row(again, actor), idempotentReplay: true };
  await q("SELECT restaurent_app.reservations_sweep($1)", [actor.branchId]);
  if (customer) {
    await openTime(q, actor, config, startsAt);
    const [{ n }] = await q(
      `SELECT count(*)::int AS n FROM restaurent.reservation
        WHERE customer_id = $1 AND state IN ('requested','counter_proposed','confirmed')`, [actor.customerId]);
    if (n >= 3) throw new ApiError("STATE_CONFLICT", "you already have 3 bookings; cancel one first", 409);
  } else if (startsAt.getTime() < Date.now() - 15 * 60_000) {
    throw validationError("startsAt is in the past");
  }
  const respondBy = new Date(Math.min(Date.now() + ANSWER_MINUTES * 60_000, startsAt.getTime()));
  const [made] = await q(
    `INSERT INTO restaurent.reservation
       (tenant_id, branch_id, customer_id, customer_name, customer_phone, party_size, starts_at, ends_at,
        requested_starts_at, state, respond_by, note, channel, created_by, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz + make_interval(mins => $8),$7,'requested',$9,$10,$11,$12,$13)
     RETURNING id`,
    [actor.tenantId, actor.branchId, customer ? actor.customerId : null, name, phone, size,
     startsAt.toISOString(), rules.minutes, respondBy.toISOString(), note,
     customer ? actor.chat?.channel ?? "web" : "staff", customer ? null : actor.actorId, key]);
  await hold(q, made.id, startsAt, rules.minutes, customer ? null : tableIds(input));
  if (!customer) {
    await q(`UPDATE restaurent.reservation SET state = 'confirmed', handled_by = $2, respond_by = NULL,
               updated_at = now() WHERE id = $1`, [made.id, actor.actorId]);
  } else if (rules.autoConfirm) {
    await q("SELECT restaurent_app.reservation_auto_confirm($1)", [made.id]);
  }
  await audit(q, actor, "reservation.create", "reservation", made.id,
    { startsAt: startsAt.toISOString(), partySize: size });
  return row(await one(q, actor, made.id), actor);
});

const list = as("reservation_list", ["customer", ...FRONT], async (q, actor, input, config) => {
  await q("SELECT restaurent_app.reservations_sweep($1)", [actor.branchId]);
  if (actor.role === "customer") {
    const mine = await find(q, actor, "AND r.customer_id = $3 AND r.ends_at > now() - interval '30 days'", [actor.customerId]);
    return { reservations: mine.reverse().map((r) => row(r, actor)) };
  }
  const { tz, from, to } = await dayRange(q, config, input);
  const rows = await find(q, actor,
    `AND (r.starts_at >= ($3::date::timestamp AT TIME ZONE $5)
          AND r.starts_at < (($4::date + 1)::timestamp AT TIME ZONE $5)
          OR r.state = 'requested')`, [from, to, tz]);
  return { from, to, reservations: rows.map((r) => row(r, actor)),
    waiting: rows.filter((r) => r.state === "requested").length };
});

const update = as("reservation_update", ["customer", ...FRONT], async (q, actor, input, config) => {
  await q("SELECT restaurent_app.reservations_sweep($1)", [actor.branchId]);
  const before = await one(q, actor, input.reservationId);
  const rules = bookingRules(config);
  const staff = actor.role !== "customer";
  const to = input.state;
  if (typeof to !== "string") throw validationError("state is required");
  const reason = optionalString(input.reason, "reason", { max: 300 });
  let check;
  try {
    check = canTransition("reservation", before.state, to, { actor: actor.role, reason });
  } catch (err) { throw validationError(err.message); }
  if (!check.ok) {
    throw new ApiError(check.code, before.state === "expired" ? "nobody answered in time, so this booking has ended"
      : check.message, check.code === "FORBIDDEN_SCOPE" ? 403 : 409, { current_state: before.state });
  }
  if (to === "rejected" && !reason) throw validationError("say why, so that the guest knows");
  const tables = staff ? tableIds(input) : null;
  if (check.idempotent_repeat && !tables) return row(before, actor);
  if (to === "no_show" && Date.now() < new Date(before.starts_at).getTime() + rules.graceMinutes * 60_000) {
    throw new ApiError("STATE_CONFLICT", `wait ${rules.graceMinutes} minutes after the booked time`, 409);
  }
  if (to === "cancelled" && !staff && new Date(before.starts_at) <= new Date()) {
    throw new ApiError("STATE_CONFLICT", "the booked time has passed; please call us", 409);
  }
  if (to === "counter_proposed") {
    const offered = timestamp(input.startsAt, "startsAt");
    if (offered <= new Date()) throw validationError("offer a time that is still to come");
    await hold(q, before.id, offered, rules.minutes, tables);
  } else if (tables && ["confirmed", "seated"].includes(to)) {
    if (before.state === "seated") throw new ApiError("STATE_CONFLICT", "this party is already seated", 409);
    await hold(q, before.id, new Date(before.starts_at),
      Math.round((new Date(before.ends_at) - new Date(before.starts_at)) / 60_000), tables);
  }
  if (!check.idempotent_repeat) {
    const respondBy = to === "counter_proposed" ? new Date(Date.now() + ANSWER_MINUTES * 60_000).toISOString() : null;
    const done = await q(
      `UPDATE restaurent.reservation SET state = $2, reason = coalesce($3, reason), respond_by = $4,
              handled_by = CASE WHEN $5 THEN $6::uuid ELSE handled_by END, updated_at = now()
        WHERE id = $1 AND state = $7 RETURNING id`,
      [before.id, to, reason, respondBy, staff, actor.actorId, before.state]);
    if (!done.length) throw new ApiError("STATE_CONFLICT", "this booking has just changed; reload", 409);
  }
  await audit(q, actor, `reservation.${check.idempotent_repeat ? "tables" : to}`, "reservation", before.id,
    { from: before.state, reason });
  return row(await one(q, actor, before.id), actor);
});

const tableRow = (t) => ({ id: t.id, name: t.name, seats: t.seats, isActive: t.is_active });
const tableList = as("table_list", FRONT, async (q, actor) => ({
  tables: (await q(
    "SELECT * FROM restaurent.dining_table WHERE tenant_id = $1 AND branch_id = $2 ORDER BY is_active DESC, name",
    [actor.tenantId, actor.branchId])).map(tableRow),
}), ["table_reservations", "dine_in"]);
const tableSave = as("table_save", ["owner", "manager"], async (q, actor, input) => {
  const id = optionalUuid(input.tableId, "tableId");
  const name = requiredText(input.name, "name", 40);
  if (!Number.isInteger(input.seats) || input.seats < 1 || input.seats > 50) throw validationError("seats must be 1..50");
  const values = [actor.tenantId, actor.branchId, name, input.seats, input.isActive !== false];
  const [t] = id
    ? await q(`UPDATE restaurent.dining_table SET name=$3, seats=$4, is_active=$5
                WHERE tenant_id=$1 AND branch_id=$2 AND id=$6 RETURNING *`, [...values, id])
    : await q(`INSERT INTO restaurent.dining_table (tenant_id, branch_id, name, seats, is_active)
               VALUES ($1,$2,$3,$4,$5) RETURNING *`, values);
  if (!t) throw new ApiError("NOT_FOUND", "table not found", 404);
  await audit(q, actor, id ? "table.update" : "table.create", "dining_table", t.id,
    { name, seats: input.seats, isActive: t.is_active });
  return tableRow(t);
}, ["table_reservations", "dine_in"]);

registerTools({
  reservation_availability: availability, reservation_create: create, reservation_list: list,
  reservation_update: update, table_list: tableList, table_save: tableSave,
}, { guest: ["reservation_availability"] });
