// Add-ons that change what something costs: happy hours, required choices,
// staff discounts, coupons and points (migrations 0016 and 0017,
// docs/add-ons.md). tools.mjs calls these from its one pricing path, so the
// web shop, the staff app, a table and a chat all get the same price. With
// every switch off, each function here returns "nothing to change".
import { ApiError, hmacHex, codePepper, normalizePhone } from "./auth.mjs";
import {
  FRONT, assertPlainObject, assertUuid, businessTimezone, isPlainObject, moduleOn, num, optionalString, validationError,
} from "./tools.mjs";

// ------------------------------------------------------------ happy hour --
/**
 * (item, listPaise) => the price at this moment. The database clock in the
 * restaurant's own time zone decides; the best matching rule wins.
 */
export async function happyHour(q, actor, config, at = null) {
  if (!moduleOn(config, "price_rules")) return { rules: [], price: (_item, list) => list };
  // A rule that runs past midnight belongs to the day it started on.
  const rules = await q(
    `SELECT r.*, to_char(r.ends_at, 'HH24:MI') AS till FROM restaurent.price_rule r,
            LATERAL (SELECT (coalesce($2::timestamptz, now()) AT TIME ZONE $3) AS t) n
      WHERE r.tenant_id = $1 AND r.is_active
        AND CASE WHEN r.starts_at < r.ends_at
              THEN n.t::time >= r.starts_at AND n.t::time < r.ends_at
                   AND extract(isodow FROM n.t)::int = ANY (r.days)
              ELSE n.t::time >= r.starts_at AND extract(isodow FROM n.t)::int = ANY (r.days)
                   OR n.t::time < r.ends_at AND extract(isodow FROM n.t - interval '1 day')::int = ANY (r.days) END
      ORDER BY r.percent_bp DESC, r.created_at`, [actor.tenantId, at, businessTimezone(config)]);
  const fits = (r, item) => (!r.categories.length && !r.item_ids.length) || r.item_ids.includes(item.id)
    || r.categories.includes(item.category);
  return { rules, price: (item, list) => {
    const rule = rules.find((r) => fits(r, item));
    if (!rule) return list;
    const less = list * (10000 - rule.percent_bp) / 10000;
    // A menu in whole rupees stays one.
    return list % 100 === 0 ? Math.round(less / 100) * 100 : Math.round(less);
  } };
}

// --------------------------------------------------------------- choices --
/** Map of dish id -> [{ id, name, min, max }], empty while switched off. */
export async function choiceGroups(q, actor, config, itemIds = null) {
  const byItem = new Map();
  if (!moduleOn(config, "menu_choices")) return byItem;
  for (const g of await q(
    `SELECT * FROM restaurent.menu_choice_group WHERE tenant_id = $1 AND ($2::uuid[] IS NULL OR menu_item_id = ANY($2))
      ORDER BY sort_order, name`, [actor.tenantId, itemIds])) {
    byItem.set(g.menu_item_id, [...(byItem.get(g.menu_item_id) ?? []),
      { id: g.id, name: g.name, min: g.min_pick, max: g.max_pick }]);
  }
  return byItem;
}

export function checkChoices(groups, item, picked) {
  for (const g of groups) {
    const n = picked.filter((a) => a.group_id === g.id).length;
    if (n >= g.min && n <= g.max) continue;
    const want = g.min === g.max ? `${g.min}` : n < g.min ? `at least ${g.min}` : `at most ${g.max}`;
    throw new ApiError("CHOICE_REQUIRED", `${item.name}: choose ${want} of "${g.name}"`, 400,
      { itemId: item.id, groupId: g.id, min: g.min, max: g.max });
  }
}

// ------------------------------------------------------------- discounts --
/** How much a role may take off by itself, in hundredths of a percent. */
export function discountLimit(config, role) {
  const own = isPlainObject(config.discounts) ? config.discounts : {};
  const percent = (v, fallback) => (Number.isInteger(v) && v >= 0 && v <= 100 ? v : fallback);
  return { owner: 100, manager: percent(own.manager_max_percent, 10),
    cashier: percent(own.cashier_max_percent, 0) }[role] * 100 || 0;
}

export function loyaltyRules(config) {
  const own = isPlainObject(config.loyalty) ? config.loyalty : {};
  const whole = (v, min, max, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);
  return {
    pointsPer100: whole(own.points_per_100, 0, 1000, 5),
    pointPaise: whole(own.point_paise, 1, 10000, 50),
    minPoints: whole(own.min_points, 1, 100000, 50),
    maxPercent: whole(own.max_percent, 1, 100, 50),
  };
}

export const approvalHmac = (actor, code) => hmacHex(codePepper(), `discount:${actor.tenantId}:${actor.branchId}:${code}`);

// Six digits can be guessed, so a person gets 5 wrong tries in 15 minutes.
const wrongCodes = new Map();
const WRONG_LIMIT = 5, WRONG_MINUTES = 15;
export async function countingWrongCodes(actor, input, work) {
  if (!input?.discount?.approvalCode) return work();
  const recent = (wrongCodes.get(actor.actorId) ?? []).filter((t) => t > Date.now() - WRONG_MINUTES * 60_000);
  if (recent.length >= WRONG_LIMIT) {
    throw new ApiError("RATE_LIMITED", `too many wrong codes; try again in ${WRONG_MINUTES} minutes`, 429);
  }
  try { return await work(); } catch (err) {
    if (err?.code === "APPROVAL_INVALID") wrongCodes.set(actor.actorId, [...recent, Date.now()]);
    throw err;
  }
}

function readStaffDiscount(raw) {
  if (raw === undefined || raw === null) return null;
  assertPlainObject(raw, "discount");
  const bp = raw.percentBp ?? null, amount = raw.amountPaise ?? null;
  if ((bp === null) === (amount === null)) throw validationError("discount needs percentBp or amountPaise");
  if (bp !== null && !(Number.isInteger(bp) && bp >= 1 && bp <= 10000)) throw validationError("discount.percentBp must be 1..10000");
  if (amount !== null && !(Number.isSafeInteger(amount) && amount > 0)) throw validationError("discount.amountPaise must be above 0");
  const reason = optionalString(raw.reason, "discount.reason", { max: 200 });
  if (!reason) throw validationError("say why this discount is given");
  const code = raw.approvalCode === undefined || raw.approvalCode === null || raw.approvalCode === ""
    ? null : String(raw.approvalCode).replace(/\s/g, "");
  if (code !== null && !/^\d{6}$/.test(code)) throw validationError("the approval code has 6 digits");
  return { bp, amount, reason, code };
}

const needModule = (config, name) => {
  if (!moduleOn(config, name)) {
    throw new ApiError("MODULE_DISABLED", `${name.replaceAll("_", " ")} is switched off for this restaurant`, 403);
  }
};

/** Anything in this cart that could lower the bill? */
export const wantsDiscount = (input) => Boolean(input.discount || input.couponCode || input.usePoints === true);

/**
 * What comes off a bill of subtotalPaise: first what staff give, then the
 * coupon on what is left, then points. Nothing is written here.
 * customer: { id } or { phone }, when known.
 */
export async function planDiscount(q, actor, config, input, subtotalPaise, customer = null) {
  const plan = { amountPaise: 0, parts: [], staff: null, coupon: null, points: 0, loyalty: null };
  const left = () => subtotalPaise - plan.amountPaise;
  const add = (part) => { plan.parts.push(part); plan.amountPaise += part.amount_paise; };

  const staff = readStaffDiscount(input.discount);
  if (staff) {
    needModule(config, "discounts");
    if (!FRONT.includes(actor.role)) throw new ApiError("FORBIDDEN_SCOPE", "only staff can give a discount", 403);
    const amount = Math.min(subtotalPaise, staff.amount ?? Math.round(subtotalPaise * staff.bp / 10000));
    const bp = staff.bp ?? Math.min(10000, Math.ceil(amount * 10000 / Math.max(subtotalPaise, 1)));
    plan.staff = { bp, code: staff.code, needsApproval: bp > discountLimit(config, actor.role) };
    add({ kind: "staff", amount_paise: amount, label: staff.reason });
  }

  if (input.couponCode !== undefined && input.couponCode !== null && input.couponCode !== "") {
    needModule(config, "coupons");
    const code = String(input.couponCode).trim().toUpperCase();
    if (!/^[A-Z0-9]{3,20}$/.test(code)) throw new ApiError("COUPON_INVALID", "this coupon is not valid", 409);
    const [c] = await q("SELECT * FROM restaurent_app.coupon_apply($1,$2,$3,NULL,NULL)",
      [code, customer?.id ?? null, subtotalPaise]);
    let amount = c.amount_paise === null ? Math.round(left() * c.percent_bp / 10000) : num(c.amount_paise);
    if (c.max_discount_paise !== null) amount = Math.min(amount, num(c.max_discount_paise));
    amount = Math.min(amount, left());
    plan.coupon = { code, amountPaise: amount };
    add({ kind: "coupon", amount_paise: amount, label: code });
  }

  // Shown to whoever is signed in, used only when they say so.
  if (moduleOn(config, "loyalty") && customer && ["customer", ...FRONT].includes(actor.role)) {
    const rules = loyaltyRules(config);
    const [who] = await q("SELECT * FROM restaurent_app.loyalty_balance($1,$2)", [customer.id ?? null, customer.phone ?? null]);
    const balance = Math.max(0, num(who?.points ?? 0));
    const most = Math.floor(Math.min(left(), subtotalPaise * rules.maxPercent / 100) / rules.pointPaise);
    const usable = balance < rules.minPoints ? 0 : Math.min(balance, most);
    plan.loyalty = { balance, usablePoints: usable, usableAmountPaise: usable * rules.pointPaise, minPoints: rules.minPoints };
    if (input.usePoints === true && usable > 0) {
      plan.points = usable;
      add({ kind: "points", amount_paise: usable * rules.pointPaise, label: `${usable} points` });
    }
  } else if (input.usePoints === true) needModule(config, "loyalty");
  return plan;
}

/** As quoteCart wants it. */
export const discountForQuote = (plan) => (plan?.amountPaise > 0 ? {
  amount_paise: plan.amountPaise, actor_role: "add_on",
  reason: plan.parts.map((p) => `${{ staff: "Discount", coupon: "Coupon", points: "Points" }[p.kind]}: ${p.label}`).join("; "),
  parts: plan.parts,
} : undefined);

/** Writes down what the plan uses up, in the transaction of the order. */
export async function takeDiscount(q, actor, plan, { orderId, subtotalPaise, customerId }) {
  if (plan.staff?.needsApproval) {
    if (!plan.staff.code) {
      throw new ApiError("APPROVAL_NEEDED", "this discount needs a code from the manager or owner", 403);
    }
    const [{ by }] = await q("SELECT restaurent_app.discount_approval_use($1,$2,$3,$4) AS by",
      [actor.branchId, approvalHmac(actor, plan.staff.code), plan.staff.bp, orderId]);
    if (!by) throw new ApiError("APPROVAL_INVALID", "this code is wrong, used, too old, or for a smaller discount", 403);
    plan.staff.approvedBy = by;
  }
  if (plan.coupon) {
    await q("SELECT restaurent_app.coupon_apply($1,$2,$3,$4,$5)",
      [plan.coupon.code, customerId ?? null, subtotalPaise, orderId, plan.coupon.amountPaise]);
  }
  if (plan.points > 0) await q("SELECT restaurent_app.loyalty_use($1,$2)", [orderId, plan.points]);
}

/** The customer a quote is for, from what the caller may know about them. */
export function quoteCustomer(actor, input) {
  if (actor.role === "customer") return { id: actor.customerId };
  if (!FRONT.includes(actor.role)) return null;
  if (input.customerId) return { id: assertUuid(input.customerId, "customerId") };
  const phone = input.customerPhone ?? (isPlainObject(input.customer) ? input.customer.phone : null);
  return phone ? { phone: normalizePhone(phone) } : null;
}
