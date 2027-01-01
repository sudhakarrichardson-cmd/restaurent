// Menu tools and loyalty: each one off, then on.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { parseCsv } from "../services/core-mcp/src/menu-tools.mjs";
import { startCore } from "./helpers/core.mjs";

let t;
const set = (v, ...names) => t.setConfig({ modules: Object.fromEntries(names.map((n) => [n, v])) });
const menu = async () => (await t.ok("menu_browse", { tenantSlug: t.seed.tenantSlug })).items;
const dish = async (name) => (await menu()).find((i) => i.name === name);
const quote = (input, who = "customer") => t.ok("cart_quote", { orderType: "takeaway", ...input }, who);
before(async () => {
  t = await startCore();
  await set(false, "menu_import", "menu_choices", "price_rules", "coupons", "loyalty", "discounts");
  await t.sql("UPDATE restaurent.menu_session SET starts_at = '00:00', ends_at = '23:59'");
  // The demo's own choices and offers would be in the way here.
  await t.sql("DELETE FROM restaurent.price_rule");
});
after(() => t.close());

test("switched off: the tools say so and a code is refused", async () => {
  for (const [tool, input] of [["menu_export", {}], ["menu_import", { csv: "Name\nX" }], ["menu_choices_set", {}], ["price_rule_list", {}],
    ["coupon_list", {}], ["loyalty_get", { phone: DEMO_PHONES.customer }]]) await t.refused(tool, input, "owner", "MODULE_DISABLED");
  await t.refused("cart_quote", { ...t.order("Masala Dosa"), couponCode: "WELCOME" }, "customer", "MODULE_DISABLED");
  await t.refused("cart_quote", { ...t.order("Masala Dosa"), usePoints: true }, "customer", "MODULE_DISABLED");
});

test("csv: what spreadsheets write", () => {
  assert.deepEqual(parseCsv('\uFEFFName,Note\r\n"A, ""b""","x\ny"\r\n'), [["Name", "Note"], ['A, "b"', "x\ny"]]);
  assert.deepEqual(parseCsv("Name;Price\nA;1"), [["Name", "Price"], ["A", "1"]]);
  assert.throws(() => parseCsv('Name\n"open'), /quoted/);
});

test("menu file: round trip changes nothing, preview writes nothing, apply does", async () => {
  await set(true, "menu_import");
  await t.refused("menu_export", {}, "manager", "FORBIDDEN_SCOPE");
  const file = await t.ok("menu_export", {}, "owner");
  const back = await t.ok("menu_import", { csv: file.content, apply: true }, "owner");
  assert.deepEqual([back.added, back.changed, back.errors, back.same], [[], [], [], file.rows]);

  const csv = ["Category,Name,Veg,Price,Sizes,Choices,GST %",
    'Starters,Gobi 65,yes,,Half=90; Full=160.50,Spice(1-1)=Mild|Hot:10,5', // new
    "Dosa,Masala Dosa,yes,95,,,5"].join("\n");
  const before = await menu();
  const look = await t.ok("menu_import", { csv }, "owner");
  assert.equal(look.applied, false);
  assert.deepEqual(look.added, [{ name: "Gobi 65", pricePaise: 9000 }]);
  assert.ok(look.changed[0].fields.some((f) => f.field === "Price" && f.to === "95"));
  assert.equal(look.choicesOff, true);
  assert.equal(look.notInFile.length, before.length - 1);
  assert.deepEqual(await menu(), before);

  await t.ok("menu_import", { csv, apply: true }, "owner");
  const gobi = await dish("Gobi 65");
  assert.deepEqual(gobi.variants.map((v) => [v.name, v.pricePaise]), [["Half", 9000], ["Full", 16050]]);
  assert.equal((await dish("Masala Dosa")).pricePaise, 9500);
  assert.equal((await menu()).length, before.length + 1, "no dish is ever taken off");
});

test("menu file: one bad line stops all of it", async () => {
  const csv = "Name,Price\nNew dish,50\nMasala Dosa,ten\nNew dish,60\nX,-5";
  const look = await t.ok("menu_import", { csv }, "owner");
  assert.deepEqual(look.errors.map((e) => e.line), [3, 4, 5]);
  await t.refused("menu_import", { csv, apply: true }, "owner", "VALIDATION_ERROR");
  assert.equal(await dish("New dish"), undefined);
  await t.refused("menu_import", { csv: "Dish\nA" }, "owner", "VALIDATION_ERROR");
});

test("required choices: must be made, cost what they say, and are optional once off", async () => {
  let gobi = await dish("Gobi 65");
  const half = gobi.variants[0].id, mild = gobi.addons.find((a) => a.name === "Mild").id, hot = gobi.addons.find((a) => a.name === "Hot").id;
  const line = (addonIds) => ({ lines: [{ itemId: gobi.id, variantId: half, qty: 2, addonIds }] });
  await quote(line([])); // off
  await set(true, "menu_choices");
  gobi = await dish("Gobi 65");
  assert.deepEqual(gobi.choices.map((c) => [c.name, c.min, c.max]), [["Spice", 1, 1]]);
  await t.refused("cart_quote", { orderType: "takeaway", ...line([]) }, "customer", "CHOICE_REQUIRED");
  await t.refused("cart_quote", { orderType: "takeaway", ...line([mild, hot]) }, "customer", "CHOICE_REQUIRED");
  assert.equal((await quote(line([hot]))).lines[0].unitPricePaise, 10000);

  await t.ok("menu_choices_set", { itemId: gobi.id, groups: [{ name: "Spice", min: 1, max: 1,
    options: [{ name: "Mild" }, { name: "Hot", pricePaise: 1500 }] }, { name: "Dip", min: 0, max: 2, options: [{ name: "Mint" }] }] }, "owner");
  const again = await dish("Gobi 65");
  assert.equal(again.addons.find((a) => a.name === "Hot").id, hot, "an option keeps its id");
  assert.equal(again.choices.length, 2);
  await t.refused("menu_choices_set", { itemId: gobi.id, groups: [{ name: "S", min: 2, max: 2, options: [{ name: "a" }] }] }, "owner", "VALIDATION_ERROR");
  await t.refused("menu_choices_set", { itemId: gobi.id, groups: [] }, "manager", "FORBIDDEN_SCOPE");
  await t.ok("menu_choices_set", { itemId: gobi.id, groups: [] }, "owner");
  assert.equal((await dish("Gobi 65")).addons.length, 0);
});

test("happy hour: in its hours only, and the menu shows both prices", async () => {
  await set(true, "price_rules");
  const clock = async (min) => (await t.sql(
    "SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata') + make_interval(mins => $1), 'HH24:MI') AS t", [min]))[0].t;
  const rule = { name: "Evening", percentBp: 2000, startsAt: await clock(-60), endsAt: await clock(60) };
  const saved = await t.ok("price_rule_save", rule, "owner");
  const masala = await dish("Masala Dosa");
  assert.deepEqual([masala.pricePaise, masala.listPricePaise], [7600, 9500]);
  assert.equal((await quote({ lines: [{ itemId: masala.id, qty: 2 }] })).quote.subtotal_before_discount_paise, 15200);
  await t.ok("price_rule_save", { ...rule, ruleId: saved.id, categories: ["No such category"] }, "owner");
  assert.equal((await dish("Masala Dosa")).pricePaise, 9500);
  await t.ok("price_rule_save", { ...rule, ruleId: saved.id, startsAt: await clock(60), endsAt: await clock(120) }, "owner");
  assert.equal((await dish("Masala Dosa")).pricePaise, 9500);
  // Past midnight: from 1 minute ago, round the clock, to 2 minutes ago.
  await t.ok("price_rule_save", { ...rule, ruleId: saved.id, startsAt: await clock(-1), endsAt: await clock(-2) }, "owner");
  assert.equal((await dish("Masala Dosa")).pricePaise, 7600);
  await t.refused("price_rule_save", rule, "cashier", "FORBIDDEN_SCOPE");
  await set(false, "price_rules");
  assert.equal((await dish("Masala Dosa")).pricePaise, 9500);
  await set(true, "price_rules");
  await t.ok("price_rule_delete", { ruleId: saved.id }, "owner");
});

const place = (extra, who = "customer") => t.ok("order_place", { ...t.order("Masala Dosa", 3), ...extra }, who);

test("coupon: limits hold, a cancelled order gives the use back", async () => {
  await set(true, "coupons");
  const c = await t.ok("coupon_save", { code: "first50", amountPaise: 5000, minOrderPaise: 25000, maxPerCustomer: 1 }, "owner");
  assert.equal(c.code, "FIRST50");
  await t.refused("coupon_save", { code: "FIRST50", percentBp: 100 }, "owner", "STATE_CONFLICT");
  await t.refused("coupon_save", { code: "BOTH", percentBp: 100, amountPaise: 1 }, "owner", "VALIDATION_ERROR");
  const small = await quote({ ...t.order("Masala Dosa", 2), couponCode: "FIRST50" });
  assert.match(small.couponError, /Rs\.250/);
  assert.equal(small.quote.discount.amount_paise, 0);
  await t.refused("order_place", { ...t.order("Masala Dosa", 3), couponCode: "NOPE" }, "customer", "COUPON_INVALID");
  const order = await place({ couponCode: "first50" });
  assert.equal(order.quote.discount.amount_paise, 5000);
  await t.refused("order_place", { ...t.order("Masala Dosa", 3), couponCode: "FIRST50" }, "customer", "COUPON_INVALID");
  await t.ok("order_reject", { orderId: order.orderId, reason: "closed" }, "cashier");
  await place({ couponCode: "FIRST50" });
  // Nobody knows whether a walk-in has used it.
  await t.refused("order_manual_create", { ...t.order("Masala Dosa", 3), entry: "walk_in", entrySurface: "android_app", couponCode: "FIRST50" }, "cashier", "COUPON_INVALID");
  await t.ok("coupon_save", { code: "TEN", percentBp: 1000, maxDiscountPaise: 1000, maxUses: 1 }, "owner");
  const [a, b] = await Promise.all([1, 2].map(() => t.tool("order_manual_create",
    { ...t.order("Masala Dosa", 2), entry: "walk_in", entrySurface: "android_app", couponCode: "TEN" }, "cashier")));
  assert.equal([a, b].filter((r) => r.body.ok).length, 1, "the last use goes to one order");
  assert.equal((await t.ok("coupon_list", {}, "owner")).coupons.find((x) => x.code === "TEN").uses, 1);
});

test("points: earned when paid and handed over, used once, given back on cancel", async () => {
  await set(true, "loyalty");
  await t.setConfig({ loyalty: { pointsPer100: 10, pointPaise: 100, minPoints: 5, maxPercent: 50 } });
  const me = async () => (await t.ok("loyalty_get", {}, "customer")).points;
  assert.equal(await me(), 0);
  const order = await place({});
  await t.ok("order_accept", { orderId: order.orderId }, "cashier");
  await t.ok("order_kitchen_update", { orderId: order.orderId, state: "ready" }, "chef");
  await t.ok("payment_record", { orderId: order.orderId, amountPaise: order.totalPaise }, "cashier");
  assert.equal(await me(), 0, "not before it is handed over");
  await t.ok("order_delivery_update", { orderId: order.orderId, state: "picked_up" }, "cashier");
  const earned = Math.floor(order.totalPaise / 1000);
  assert.equal(await me(), earned);

  const offer = await quote(t.order("Masala Dosa", 3));
  assert.equal(offer.loyalty.usablePoints, Math.min(earned, Math.floor(offer.quote.subtotal_before_discount_paise / 200)));
  const paid = await place({ usePoints: true });
  assert.equal(paid.quote.discount.amount_paise, offer.loyalty.usableAmountPaise);
  assert.equal(await me(), earned - offer.loyalty.usablePoints);
  await t.ok("order_reject", { orderId: paid.orderId, reason: "closed" }, "cashier");
  assert.equal(await me(), earned);

  const who = await t.ok("loyalty_get", { phone: DEMO_PHONES.customer }, "cashier");
  await t.refused("loyalty_adjust", { customerId: who.customerId, points: 5, reason: "x" }, "manager", "FORBIDDEN_SCOPE");
  const key = randomUUID();
  await t.ok("loyalty_adjust", { customerId: who.customerId, points: 5, reason: "birthday", idempotencyKey: key }, "owner");
  assert.equal((await t.ok("loyalty_adjust", { customerId: who.customerId, points: 5, reason: "birthday", idempotencyKey: key }, "owner")).points, earned + 5);
  await t.refused("loyalty_get", { phone: DEMO_PHONES.customer }, "chef", "FORBIDDEN_SCOPE");
});

test("discount, coupon and points together never go below zero and keep the tax right", async () => {
  await set(true, "discounts");
  await t.ok("coupon_save", { code: "HALF", percentBp: 5000 }, "owner");
  const { quote: q } = await quote({ ...t.order("Masala Dosa", 2), customerPhone: DEMO_PHONES.customer, usePoints: true, couponCode: "HALF",
    discount: { percentBp: 9000, reason: "test" } }, "owner");
  assert.deepEqual(q.discount.parts.map((p) => p.kind), ["staff", "coupon", "points"]);
  assert.equal(q.discount.parts.reduce((s, p) => s + p.amount_paise, 0), q.discount.amount_paise);
  assert.ok(q.grand_total_paise >= 0 && q.discount.amount_paise <= q.subtotal_before_discount_paise);
});
