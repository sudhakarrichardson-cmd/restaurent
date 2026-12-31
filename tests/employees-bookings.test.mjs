// Phase 3 attendance, shifts, tasks, and table bookings.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startCore } from "./helpers/core.mjs";

let t;
before(async () => { t = await startCore(); });
after(() => t.close());
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();

test("clock in and out: own time only, and a second tap changes nothing", async () => {
  assert.equal((await t.ok("my_work", {}, "chef")).atWork, false);
  assert.equal((await t.ok("attendance_clock", { action: "in" }, "chef")).changed, true);
  assert.equal((await t.ok("attendance_clock", { action: "in" }, "chef")).changed, false);
  assert.equal((await t.ok("my_work", {}, "chef")).atWork, true);
  const { people } = await t.ok("attendance_list", {}, "manager");
  assert.deepEqual(people.map((p) => [p.role, p.atWork]), [["chef", true]]);
  await t.refused("attendance_list", {}, "chef", "FORBIDDEN_SCOPE");
  assert.equal((await t.ok("attendance_clock", { action: "out" }, "chef")).atWork, false);
  await t.refused("my_work", {}, "customer", "FORBIDDEN_SCOPE");
});

test("corrections: with a reason, by someone else, never overlapping", async () => {
  const [mine] = (await t.ok("staff_list", {}, "owner")).staff.filter((s) => s.role === "manager");
  const [cashier] = (await t.ok("staff_list", {}, "owner")).staff.filter((s) => s.role === "cashier");
  const fix = { membershipId: cashier.membershipId, clockInAt: minutesAgo(180), clockOutAt: minutesAgo(60) };
  await t.refused("attendance_correct", fix, "manager", "VALIDATION_ERROR");
  const made = await t.ok("attendance_correct", { ...fix, reason: "phone was dead" }, "manager");
  assert.equal(made.minutes, 120);
  await t.refused("attendance_correct", { ...fix, reason: "again" }, "manager", "STATE_CONFLICT");
  await t.refused("attendance_correct", { ...fix, membershipId: mine.membershipId, reason: "mine" }, "manager", "FORBIDDEN_SCOPE");
  await t.ok("attendance_correct", { ...fix, membershipId: mine.membershipId, reason: "asked by manager" }, "owner");
});

test("shifts and tasks", async () => {
  const work = await t.ok("my_work", {}, "chef");
  assert.ok(work.shifts.length >= 2);
  assert.deepEqual(work.tasks.map((x) => x.title).sort(), ["Check the gas cylinders", "Wipe the front tables"]);
  // The cashier sees the open one for everybody, not the chef's.
  assert.deepEqual((await t.ok("my_work", {}, "cashier")).tasks.map((x) => x.title), ["Wipe the front tables"]);
  const gas = work.tasks.find((x) => x.assignedTo);
  await t.refused("task_update", { taskId: gas.id, state: "done" }, "cashier", "NOT_FOUND");
  assert.equal((await t.ok("task_update", { taskId: gas.id, state: "done" }, "chef")).state, "done");
  await t.refused("task_create", { title: "x" }, "chef", "FORBIDDEN_SCOPE");

  const { shifts } = await t.ok("shift_list", {}, "manager");
  const s = shifts.find((x) => x.role === "chef");
  await t.refused("shift_save", { membershipId: s.membershipId, startsAt: s.startsAt, endsAt: s.endsAt }, "manager", "STATE_CONFLICT");
  await t.ok("shift_cancel", { shiftId: s.id }, "manager");
  await t.ok("shift_save", { membershipId: s.membershipId, startsAt: s.startsAt, endsAt: s.endsAt, note: "early" }, "manager");
});

// ------------------------------------------------------------- bookings --
const free = async (days, partySize = 2) => {
  const { today } = await t.ok("reservation_availability", { tenantSlug: t.seed.tenantSlug });
  const date = new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
  return (await t.ok("reservation_availability", { tenantSlug: t.seed.tenantSlug, date, partySize })).times;
};
const evening = async (days) => (await free(days)).at(-4).startsAt;
const book = (startsAt, extra = {}) => ({ startsAt, partySize: 2, name: "Ravi", idempotencyKey: randomUUID(), ...extra });

test("a guest sees free times, a customer asks, staff confirm, seat and close", async () => {
  const startsAt = await evening(1);
  await t.refused("reservation_create", book(startsAt), null, "UNAUTHENTICATED");
  const ask = book(startsAt);
  const asked = await t.ok("reservation_create", ask, "customer");
  assert.equal(asked.state, "requested");
  assert.equal(asked.tables, undefined);
  assert.equal((await t.ok("reservation_create", ask, "customer")).id, asked.id);
  await t.refused("reservation_update", { reservationId: asked.id, state: "confirmed" }, "customer", "FORBIDDEN_SCOPE");
  assert.equal((await t.ok("reservation_list", {}, "cashier")).waiting, 1);
  const yes = await t.ok("reservation_update", { reservationId: asked.id, state: "confirmed" }, "cashier");
  assert.deepEqual(yes.tables, ["T1"]);
  await t.ok("reservation_update", { reservationId: asked.id, state: "seated" }, "cashier");
  await t.ok("reservation_update", { reservationId: asked.id, state: "completed" }, "cashier");
  await t.refused("reservation_update", { reservationId: asked.id, state: "cancelled" }, "owner", "STATE_CONFLICT");
});

test("no table is booked twice, and big parties get tables together", async () => {
  const startsAt = await evening(2);
  // 2+2+4+4+6 = 18 seats.
  const big = await t.ok("reservation_create", book(startsAt, { partySize: 10 }), "cashier");
  assert.equal(big.state, "confirmed");
  assert.equal(big.tables.length, 2);
  await Promise.all([1, 2, 3].map(() => t.ok("reservation_create", book(startsAt), "cashier")));
  const list = (await t.ok("reservation_list", { from: startsAt.slice(0, 10), to: startsAt.slice(0, 10) }, "owner")).reservations;
  const tables = list.flatMap((r) => r.tables);
  assert.equal(tables.length, 5);
  assert.equal(new Set(tables).size, 5);
  await t.refused("reservation_create", book(startsAt), "cashier", "SLOT_FULL");
  assert.equal((await free(2)).find((f) => f.startsAt === startsAt).available, false);
  await t.ok("reservation_update", { reservationId: big.id, state: "cancelled", reason: "rain" }, "cashier");
  assert.equal((await free(2)).find((f) => f.startsAt === startsAt).available, true);
});

test("another time is offered; the customer decides", async () => {
  const [startsAt, other] = [await evening(3), await evening(4)];
  const asked = await t.ok("reservation_create", book(startsAt), "customer");
  const offer = await t.ok("reservation_update", { reservationId: asked.id, state: "counter_proposed", startsAt: other }, "manager");
  assert.equal(offer.startsAt, other);
  assert.equal(offer.requestedStartsAt, startsAt);
  assert.equal((await t.ok("reservation_update", { reservationId: asked.id, state: "confirmed" }, "customer")).state, "confirmed");
  await t.refused("reservation_update", { reservationId: asked.id, state: "no_show" }, "cashier", "STATE_CONFLICT");
  await t.ok("reservation_update", { reservationId: asked.id, state: "cancelled" }, "customer");
});

test("a booking nobody answers ends by itself and frees its table", async () => {
  const startsAt = await evening(5);
  const asked = await t.ok("reservation_create", book(startsAt), "customer");
  await t.sql("UPDATE restaurent.reservation SET respond_by = now() - interval '1 minute' WHERE id = $1", [asked.id]);
  const mine = (await t.ok("reservation_list", {}, "customer")).reservations.find((r) => r.id === asked.id);
  assert.equal(mine.state, "expired");
  await t.refused("reservation_update", { reservationId: asked.id, state: "confirmed" }, "cashier", "STATE_CONFLICT");
});

test("booking rules: closed hours, too big, too many, automatic yes, switched off", async () => {
  const startsAt = await evening(6);
  const night = new Date(Date.parse(startsAt.slice(0, 10)) - 2 * 3_600_000).toISOString(); // 03:30 in India
  await t.refused("reservation_create", book(night), "customer", "SLOT_CLOSED");
  await t.refused("reservation_create", book(startsAt, { partySize: 13 }), "customer", "VALIDATION_ERROR");
  await t.setConfig({ reservations: { autoConfirm: true } });
  assert.equal((await t.ok("reservation_create", book(startsAt), "customer")).state, "confirmed");
  await t.refused("config_update", { expectedVersion: (await t.ok("get_tenant_config", {}, "owner")).configVersion,
    changes: { reservations: { maxParty: 0 } } }, "owner", "VALIDATION_ERROR");
  await t.setConfig({ modules: { table_reservations: false, employee: false } });
  await t.refused("reservation_availability", { tenantSlug: t.seed.tenantSlug }, null, "MODULE_DISABLED");
  await t.refused("my_work", {}, "chef", "MODULE_DISABLED");
});
