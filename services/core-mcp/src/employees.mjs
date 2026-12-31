// Attendance, shifts and tasks (migration 0012). Hours only; no salary.
import { ApiError } from "./auth.mjs";
import {
  STAFF, assertUuid, audit, iso, optionalString, registerTools, validationError,
} from "./tools.mjs";
import { dayRange, inModule, optionalUuid, requiredText, timestamp } from "./ops-common.mjs";

const RUN = ["owner", "manager"];
const as = (tool, roles, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles, tool, module: "employee", input },
    (q, who, config) => fn(q, who, input, config));

const minutes = (r) => Math.max(0, Math.round(
  ((r.clock_out_at ? new Date(r.clock_out_at) : new Date()) - new Date(r.clock_in_at)) / 60_000));
const personOf = (r) => ({ membershipId: r.membership_id, name: r.display_name ?? null, role: r.role });
const attendanceRow = (r) => ({
  id: r.id, clockInAt: iso(r.clock_in_at), clockOutAt: iso(r.clock_out_at), minutes: minutes(r),
  correction: r.correction ?? null, ...(r.role ? personOf(r) : {}),
});
const shiftRow = (r) => ({ id: r.id, startsAt: iso(r.starts_at), endsAt: iso(r.ends_at),
  note: r.note, ...(r.role ? personOf(r) : {}) });
const taskRow = (r) => ({
  id: r.id, title: r.title, state: r.state, dueAt: iso(r.due_at),
  assignedTo: r.assigned_to, assignedName: r.assigned_name ?? r.assigned_role ?? null,
  doneBy: r.done_name ?? r.done_role ?? null, doneAt: iso(r.done_at), createdAt: iso(r.created_at),
  late: r.state === "open" && r.due_at !== null && new Date(r.due_at) < new Date(),
});

const openRecord = async (q, actor) => (await q(
  "SELECT * FROM restaurent.attendance WHERE membership_id = $1 AND clock_out_at IS NULL FOR UPDATE",
  [actor.actorId]))[0] ?? null;

const tasksQuery = (q, actor, where, params) => q(
  `SELECT t.*, a.display_name AS assigned_name, a.role AS assigned_role,
          d.display_name AS done_name, d.role AS done_role
     FROM restaurent.staff_task t
     LEFT JOIN restaurent.membership a ON a.id = t.assigned_to AND a.tenant_id = t.tenant_id
     LEFT JOIN restaurent.membership d ON d.id = t.done_by AND d.tenant_id = t.tenant_id
    WHERE t.tenant_id = $1 AND t.branch_id = $2 ${where}
    ORDER BY t.state = 'open' DESC, t.due_at NULLS LAST, t.created_at DESC LIMIT 100`,
  [actor.tenantId, actor.branchId, ...params]);

/** Everything a person needs for their own day, in one call. */
const myWork = as("my_work", STAFF, async (q, actor, _input, config) => {
  const { tz } = await dayRange(q, config, {});
  const open = await openRecord(q, actor);
  const days = await q(
    `SELECT * FROM restaurent.attendance WHERE membership_id = $1
        AND clock_in_at >= ((now() AT TIME ZONE $2)::date - 6)::timestamp AT TIME ZONE $2
      ORDER BY clock_in_at DESC`, [actor.actorId, tz]);
  const shifts = await q(
    `SELECT * FROM restaurent.staff_shift WHERE membership_id = $1 AND cancelled_at IS NULL
        AND ends_at > now() ORDER BY starts_at LIMIT 7`, [actor.actorId]);
  const tasks = await tasksQuery(q, actor,
    "AND t.state = 'open' AND (t.assigned_to IS NULL OR t.assigned_to = $3)", [actor.actorId]);
  return {
    atWork: open !== null, since: iso(open?.clock_in_at ?? null),
    weekMinutes: days.reduce((a, r) => a + minutes(r), 0),
    days: days.map(attendanceRow), shifts: shifts.map(shiftRow), tasks: tasks.map(taskRow),
  };
});

const clock = as("attendance_clock", STAFF, async (q, actor, input) => {
  if (!["in", "out"].includes(input.action)) throw validationError("action must be in or out");
  const open = await openRecord(q, actor);
  if ((input.action === "in") === (open !== null)) {
    // A second tap: say how things stand, change nothing.
    return { atWork: open !== null, since: iso(open?.clock_in_at ?? null), changed: false };
  }
  const [row] = open
    ? await q("UPDATE restaurent.attendance SET clock_out_at = now() WHERE id = $1 RETURNING *", [open.id])
    : await q(
      `INSERT INTO restaurent.attendance (tenant_id, branch_id, membership_id) VALUES ($1,$2,$3) RETURNING *`,
      [actor.tenantId, actor.branchId, actor.actorId]);
  await audit(q, actor, `attendance.${input.action}`, "attendance", row.id, {});
  return { atWork: input.action === "in", since: input.action === "in" ? iso(row.clock_in_at) : null,
    minutes: minutes(row), changed: true };
});

async function member(q, actor, id) {
  const [row] = await q(
    `SELECT * FROM restaurent.membership WHERE tenant_id = $1 AND id = $2 AND status = 'active'
        AND (branch_id = $3 OR role = 'owner')`,
    [actor.tenantId, assertUuid(id, "membershipId"), actor.branchId]);
  if (!row) throw new ApiError("NOT_FOUND", "staff member not found in this branch", 404);
  return row;
}

const attendanceList = as("attendance_list", RUN, async (q, actor, input, config) => {
  const { tz, from, to } = await dayRange(q, config, input);
  const rows = await q(
    `SELECT a.*, m.display_name, m.role FROM restaurent.attendance a
       JOIN restaurent.membership m ON m.id = a.membership_id AND m.tenant_id = a.tenant_id
      WHERE a.tenant_id = $1 AND a.branch_id = $2
        AND a.clock_in_at >= ($3::date::timestamp AT TIME ZONE $5)
        AND a.clock_in_at < (($4::date + 1)::timestamp AT TIME ZONE $5)
      ORDER BY a.clock_in_at DESC LIMIT 2000`, [actor.tenantId, actor.branchId, from, to, tz]);
  const people = new Map();
  for (const r of rows) {
    const p = people.get(r.membership_id) ?? { ...personOf(r), minutes: 0, records: 0, atWork: false };
    p.minutes += minutes(r); p.records += 1; p.atWork ||= r.clock_out_at === null;
    people.set(r.membership_id, p);
  }
  return { from, to, records: rows.map(attendanceRow),
    people: [...people.values()].sort((a, b) => b.minutes - a.minutes) };
});

const attendanceCorrect = as("attendance_correct", RUN, async (q, actor, input) => {
  const reason = requiredText(input.reason, "reason", 300);
  const clockIn = timestamp(input.clockInAt, "clockInAt");
  const clockOut = input.clockOutAt == null ? null : timestamp(input.clockOutAt, "clockOutAt");
  if (clockOut && (clockOut < clockIn || clockOut - clockIn > 24 * 3_600_000)) {
    throw validationError("clock-out must be after clock-in, and within 24 hours");
  }
  const id = optionalUuid(input.attendanceId, "attendanceId");
  const [before] = id ? await q(
    "SELECT * FROM restaurent.attendance WHERE id = $1 AND branch_id = $2 FOR UPDATE", [id, actor.branchId]) : [null];
  if (id && !before) throw new ApiError("NOT_FOUND", "attendance record not found", 404);
  const who = await member(q, actor, before?.membership_id ?? input.membershipId);
  // No second record over the same hours.
  const clash = await q(
    `SELECT 1 FROM restaurent.attendance WHERE membership_id = $1 AND id IS DISTINCT FROM $2::uuid
        AND clock_in_at < coalesce($4::timestamptz, 'infinity') AND coalesce(clock_out_at, 'infinity') > $3::timestamptz`,
    [who.id, id, clockIn.toISOString(), clockOut?.toISOString() ?? null]);
  if (clash.length) throw new ApiError("STATE_CONFLICT", "this overlaps another attendance record", 409);
  const values = [clockIn.toISOString(), clockOut?.toISOString() ?? null, actor.actorId, reason];
  const [row] = before
    ? await q(`UPDATE restaurent.attendance SET clock_in_at=$1, clock_out_at=$2, corrected_by=$3, correction=$4
                WHERE id=$5 RETURNING *`, [...values, id])
    : await q(`INSERT INTO restaurent.attendance
                 (clock_in_at, clock_out_at, corrected_by, correction, tenant_id, branch_id, membership_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [...values, actor.tenantId, actor.branchId, who.id]);
  await audit(q, actor, "attendance.correct", "attendance", row.id, {
    before: before && { in: iso(before.clock_in_at), out: iso(before.clock_out_at) },
    after: { in: iso(row.clock_in_at), out: iso(row.clock_out_at) }, reason, membershipId: who.id });
  return attendanceRow({ ...row, display_name: who.display_name, role: who.role });
});

const shiftList = as("shift_list", RUN, async (q, actor, input, config) => {
  const { tz, from, to } = await dayRange(q, config, input);
  const rows = await q(
    `SELECT s.*, m.display_name, m.role FROM restaurent.staff_shift s
       JOIN restaurent.membership m ON m.id = s.membership_id AND m.tenant_id = s.tenant_id
      WHERE s.tenant_id = $1 AND s.branch_id = $2 AND s.cancelled_at IS NULL
        AND s.starts_at >= ($3::date::timestamp AT TIME ZONE $5)
        AND s.starts_at < (($4::date + 1)::timestamp AT TIME ZONE $5)
      ORDER BY s.starts_at, m.display_name LIMIT 1000`, [actor.tenantId, actor.branchId, from, to, tz]);
  return { from, to, shifts: rows.map(shiftRow) };
});

const shiftSave = as("shift_save", RUN, async (q, actor, input) => {
  const id = optionalUuid(input.shiftId, "shiftId");
  const [before] = id ? await q(
    "SELECT * FROM restaurent.staff_shift WHERE id = $1 AND branch_id = $2 AND cancelled_at IS NULL FOR UPDATE",
    [id, actor.branchId]) : [null];
  if (id && !before) throw new ApiError("NOT_FOUND", "shift not found", 404);
  const who = await member(q, actor, before?.membership_id ?? input.membershipId);
  const starts = timestamp(input.startsAt, "startsAt");
  const ends = timestamp(input.endsAt, "endsAt");
  if (ends <= starts || ends - starts > 16 * 3_600_000) {
    throw validationError("a shift ends after it starts, and lasts at most 16 hours");
  }
  await q("SELECT pg_advisory_xact_lock(hashtext('shift:' || $1))", [who.id]);
  const clash = await q(
    `SELECT 1 FROM restaurent.staff_shift WHERE membership_id = $1 AND cancelled_at IS NULL
        AND id IS DISTINCT FROM $2::uuid AND starts_at < $4 AND ends_at > $3`,
    [who.id, id, starts.toISOString(), ends.toISOString()]);
  if (clash.length) throw new ApiError("STATE_CONFLICT", "this person already has a shift at that time", 409);
  const note = optionalString(input.note, "note", { max: 200 });
  const values = [starts.toISOString(), ends.toISOString(), note];
  const [row] = before
    ? await q("UPDATE restaurent.staff_shift SET starts_at=$1, ends_at=$2, note=$3 WHERE id=$4 RETURNING *",
      [...values, id])
    : await q(`INSERT INTO restaurent.staff_shift
                 (starts_at, ends_at, note, tenant_id, branch_id, membership_id, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [...values, actor.tenantId, actor.branchId, who.id, actor.actorId]);
  await audit(q, actor, before ? "shift.update" : "shift.create", "staff_shift", row.id,
    { membershipId: who.id, startsAt: iso(row.starts_at), endsAt: iso(row.ends_at) });
  return shiftRow({ ...row, display_name: who.display_name, role: who.role });
});

const shiftCancel = as("shift_cancel", RUN, async (q, actor, input) => {
  const [row] = await q(
    `UPDATE restaurent.staff_shift SET cancelled_at = now()
      WHERE id = $1 AND branch_id = $2 AND cancelled_at IS NULL RETURNING id`,
    [assertUuid(input.shiftId, "shiftId"), actor.branchId]);
  if (!row) throw new ApiError("NOT_FOUND", "shift not found", 404);
  await audit(q, actor, "shift.cancel", "staff_shift", row.id, {});
  return { cancelled: true };
});

const taskList = as("task_list", STAFF, async (q, actor, input) => ({
  tasks: (await tasksQuery(q, actor, input.openOnly === true ? "AND t.state = 'open'"
    : "AND (t.state = 'open' OR t.created_at > now() - interval '14 days')", [])).map(taskRow),
}));

const taskCreate = as("task_create", RUN, async (q, actor, input) => {
  const title = requiredText(input.title, "title", 200);
  const who = input.assignedTo ? await member(q, actor, input.assignedTo) : null;
  const due = input.dueAt == null ? null : timestamp(input.dueAt, "dueAt").toISOString();
  const [row] = await q(
    `INSERT INTO restaurent.staff_task (tenant_id, branch_id, title, assigned_to, due_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [actor.tenantId, actor.branchId, title, who?.id ?? null, due, actor.actorId]);
  await audit(q, actor, "task.create", "staff_task", row.id, { title, assignedTo: who?.id ?? null });
  return taskRow((await tasksQuery(q, actor, "AND t.id = $3", [row.id]))[0]);
});

const taskUpdate = as("task_update", STAFF, async (q, actor, input) => {
  const id = assertUuid(input.taskId, "taskId");
  if (!["done", "cancelled"].includes(input.state)) throw validationError("state must be done or cancelled");
  if (input.state === "cancelled" && !RUN.includes(actor.role)) {
    throw new ApiError("FORBIDDEN_SCOPE", "only the owner or manager can drop a task", 403);
  }
  const [before] = await tasksQuery(q, actor, "AND t.id = $3", [id]);
  if (!before) throw new ApiError("NOT_FOUND", "task not found", 404);
  if (before.state === input.state) return taskRow(before);
  const rows = await q(
    `UPDATE restaurent.staff_task SET state = $2, done_by = $3, done_at = now()
      WHERE id = $1 AND state = 'open' RETURNING id`, [id, input.state, actor.actorId]);
  if (!rows.length) throw new ApiError("STATE_CONFLICT", `this task is already ${before.state}`, 409);
  await audit(q, actor, `task.${input.state}`, "staff_task", id, { title: before.title });
  return taskRow((await tasksQuery(q, actor, "AND t.id = $3", [id]))[0]);
});

registerTools({
  my_work: myWork, attendance_clock: clock, attendance_list: attendanceList,
  attendance_correct: attendanceCorrect, shift_list: shiftList, shift_save: shiftSave,
  shift_cancel: shiftCancel, task_list: taskList, task_create: taskCreate, task_update: taskUpdate,
});
