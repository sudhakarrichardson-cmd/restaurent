// Happy hours, coupons and points as the owner sets them up (migration 0017,
// docs/add-ons.md). What they do to a bill is in pricing-addons.mjs.
import { ApiError, normalizePhone } from "./auth.mjs";
import { FRONT, assertUuid, audit, iso, num, registerTools, validationError } from "./tools.mjs";
import { idempotencyKey, inModule, optionalUuid, paise, requiredText, timestamp } from "./ops-common.mjs";
import { loyaltyRules } from "./pricing-addons.mjs";

const as = (tool, module, roles, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles, tool, module, input }, (q, who, config) => fn(q, who, input, config));
const none = (v) => v === undefined || v === null || v === "";
function whole(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw validationError(`${field} must be ${min}..${max}`);
  return value;
}
const clock = (v, field) => {
  if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw validationError(`${field} must be a time like 16:30`);
  return v;
};

// ------------------------------------------------------------ happy hours --
const ruleRow = (r) => ({ id: r.id, name: r.name, percentBp: r.percent_bp, days: r.days,
  startsAt: String(r.starts_at).slice(0, 5), endsAt: String(r.ends_at).slice(0, 5),
  categories: r.categories, itemIds: r.item_ids, isActive: r.is_active });
const ruleList = as("price_rule_list", "price_rules", FRONT, async (q, actor) => ({
  rules: (await q("SELECT * FROM restaurent.price_rule WHERE tenant_id = $1 ORDER BY is_active DESC, name", [actor.tenantId]))
    .map(ruleRow) }));
const ruleSave = as("price_rule_save", "price_rules", ["owner"], async (q, actor, input) => {
  const id = optionalUuid(input.ruleId, "ruleId");
  const list = (v, field, check) => {
    if (none(v)) return [];
    if (!Array.isArray(v) || v.length > 200) throw validationError(`${field} must be a list`);
    return [...new Set(v.map((x, i) => check(x, `${field}[${i}]`)))];
  };
  const days = none(input.days) ? [1, 2, 3, 4, 5, 6, 7] : list(input.days, "days", (d, f) => whole(d, f, 1, 7)).sort();
  if (!days.length) throw validationError("choose at least one day");
  const startsAt = clock(input.startsAt, "startsAt"), endsAt = clock(input.endsAt, "endsAt");
  if (startsAt === endsAt) throw validationError("the end must differ from the start");
  const values = [actor.tenantId, requiredText(input.name, "name", 60), whole(input.percentBp, "percentBp", 1, 9000), days,
    startsAt, endsAt, list(input.categories, "categories", (c, f) => requiredText(c, f, 100)),
    list(input.itemIds, "itemIds", assertUuid), input.isActive !== false];
  const [row] = id
    ? await q(`UPDATE restaurent.price_rule SET name=$2, percent_bp=$3, days=$4::int[], starts_at=$5::time, ends_at=$6::time,
                 categories=$7::text[], item_ids=$8::uuid[], is_active=$9 WHERE tenant_id=$1 AND id=$10 RETURNING *`, [...values, id])
    : await q(`INSERT INTO restaurent.price_rule
                 (tenant_id, name, percent_bp, days, starts_at, ends_at, categories, item_ids, is_active)
               VALUES ($1,$2,$3,$4::int[],$5::time,$6::time,$7::text[],$8::uuid[],$9) RETURNING *`, values);
  if (!row) throw new ApiError("NOT_FOUND", "happy hour not found", 404);
  await audit(q, actor, "price_rule.save", "price_rule", row.id, ruleRow(row));
  return ruleRow(row);
});
const ruleDelete = as("price_rule_delete", "price_rules", ["owner"], async (q, actor, input) => {
  const id = assertUuid(input.ruleId, "ruleId");
  const [row] = await q("DELETE FROM restaurent.price_rule WHERE tenant_id = $1 AND id = $2 RETURNING name", [actor.tenantId, id]);
  if (!row) throw new ApiError("NOT_FOUND", "happy hour not found", 404);
  await audit(q, actor, "price_rule.delete", "price_rule", id, { name: row.name });
  return { deleted: true };
});

// ---------------------------------------------------------------- coupons --
const couponRow = (c) => ({ id: c.id, code: c.code, percentBp: c.percent_bp, amountPaise: num(c.amount_paise),
  maxDiscountPaise: num(c.max_discount_paise), minOrderPaise: num(c.min_order_paise), startsAt: iso(c.starts_at),
  endsAt: iso(c.ends_at), maxUses: c.max_uses, maxPerCustomer: c.max_per_customer, isActive: c.is_active,
  ...(c.uses === undefined ? {} : { uses: Number(c.uses), givenPaise: num(c.given) }) });
const couponList = as("coupon_list", "coupons", FRONT, async (q, actor) => ({ coupons: (await q(
  `SELECT c.*, u.uses, u.given FROM restaurent.coupon c CROSS JOIN LATERAL (
     SELECT count(*) AS uses, coalesce(sum(x.amount_paise), 0) AS given FROM restaurent.coupon_use x
      WHERE x.coupon_id = c.id AND x.released_at IS NULL) u
    WHERE c.tenant_id = $1 ORDER BY c.is_active DESC, c.created_at DESC LIMIT 500`, [actor.tenantId])).map(couponRow) }));
const couponSave = as("coupon_save", "coupons", ["owner"], async (q, actor, input) => {
  const id = optionalUuid(input.couponId, "couponId");
  const code = typeof input.code === "string" ? input.code.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]{3,20}$/.test(code)) throw validationError("the code must be 3 to 20 letters and digits");
  const percent = none(input.percentBp) ? null : whole(input.percentBp, "percentBp", 1, 10000);
  const above0 = (v, field) => (none(v) ? null : whole(v, field, 1, 1_000_000_000));
  const amount = above0(input.amountPaise, "amountPaise");
  if ((percent === null) === (amount === null)) throw validationError("give a percentage or an amount");
  const time = (v, f) => (none(v) ? null : timestamp(v, f).toISOString());
  const from = time(input.startsAt, "startsAt"), till = time(input.endsAt, "endsAt");
  if (from && till && from >= till) throw validationError("the coupon ends before it starts");
  const values = [actor.tenantId, code, percent, amount, above0(input.maxDiscountPaise, "maxDiscountPaise"),
    none(input.minOrderPaise) ? 0 : paise(input.minOrderPaise, "minOrderPaise"), from, till,
    above0(input.maxUses, "maxUses"), above0(input.maxPerCustomer, "maxPerCustomer"), input.isActive !== false];
  const [taken] = await q("SELECT id FROM restaurent.coupon WHERE tenant_id = $1 AND code = $2", [actor.tenantId, code]);
  if (taken && taken.id !== id) throw new ApiError("STATE_CONFLICT", `there is already a coupon ${code}`, 409);
  const [row] = id
    ? await q(`UPDATE restaurent.coupon SET code=$2, percent_bp=$3, amount_paise=$4, max_discount_paise=$5, min_order_paise=$6,
                 starts_at=$7, ends_at=$8, max_uses=$9, max_per_customer=$10, is_active=$11
                WHERE tenant_id=$1 AND id=$12 RETURNING *`, [...values, id])
    : await q(`INSERT INTO restaurent.coupon (tenant_id, code, percent_bp, amount_paise, max_discount_paise, min_order_paise,
                 starts_at, ends_at, max_uses, max_per_customer, is_active)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, values);
  if (!row) throw new ApiError("NOT_FOUND", "coupon not found", 404);
  await audit(q, actor, "coupon.save", "coupon", row.id, couponRow(row));
  return couponRow(row);
});

// ----------------------------------------------------------------- points --
const KEEP = 50;
const loyaltyGet = as("loyalty_get", "loyalty", ["customer", ...FRONT], async (q, actor, input, config) => {
  const own = actor.role === "customer";
  const phone = own ? null : normalizePhone(requiredText(input.phone, "phone", 30));
  const [who] = await q("SELECT * FROM restaurent_app.loyalty_balance($1,$2)", [own ? actor.customerId : null, phone]);
  if (!who) throw new ApiError("NOT_FOUND", "no customer with this phone number yet", 404);
  const rules = loyaltyRules(config);
  const entries = await q(
    `SELECT e.*, o.order_number FROM restaurent.loyalty_entry e LEFT JOIN restaurent.orders o ON o.id = e.order_id
      WHERE e.customer_id = $1 ORDER BY e.created_at DESC LIMIT ${KEEP}`, [who.customer_id]);
  return { customerId: who.customer_id, name: who.display_name, points: num(who.points),
    worthPaise: Math.max(0, num(who.points)) * rules.pointPaise, rules,
    entries: entries.map((e) => ({ points: e.points, kind: e.kind, reason: e.reason,
      orderNumber: num(e.order_number), at: iso(e.created_at) })) };
});
const loyaltyAdjust = as("loyalty_adjust", "loyalty", ["owner"], async (q, actor, input) => {
  const id = assertUuid(input.customerId, "customerId");
  const points = whole(input.points, "points", -1_000_000, 1_000_000);
  if (!points) throw validationError("points must not be 0");
  const reason = requiredText(input.reason, "reason", 200);
  await q("SELECT restaurent_app.loyalty_adjust($1,$2,$3,$4)", [id, points, reason, `${actor.actorId}:${idempotencyKey(input)}`]);
  await audit(q, actor, "loyalty.adjust", "customer", id, { points, reason });
  const [who] = await q("SELECT * FROM restaurent_app.loyalty_balance($1,NULL)", [id]);
  return { customerId: id, points: num(who.points) };
});

registerTools({
  price_rule_list: ruleList, price_rule_save: ruleSave, price_rule_delete: ruleDelete,
  coupon_list: couponList, coupon_save: couponSave, loyalty_get: loyaltyGet, loyalty_adjust: loyaltyAdjust,
});
