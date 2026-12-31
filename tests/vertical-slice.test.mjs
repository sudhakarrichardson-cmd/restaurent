// Vertical-slice integration tests: real HTTP API + real Postgres (PGlite
// WASM) with migrations 0001+0002 and forced RLS. One shared demo tenant;
// each test uses its own orders/customers so order of tests does not matter
// beyond the shared seed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";

// Explicit dev-auth opt-in (also set by `npm test`); without it there is
// no devOtp/demo seed/dev secret default.
process.env.ALLOW_DEV_AUTH = "1";

let db, server, base, seed;
const tokens = {};

async function call(path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
}

const tool = (name, input, token) => call(`/api/tools/${name}`, input, token);

async function login(phone) {
  const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  assert.equal(req.body.ok, true, JSON.stringify(req.body));
  const verify = await call("/api/auth/otp/verify", {
    phone, tenantSlug: seed.tenantSlug, code: req.body.data.devOtp,
  });
  assert.equal(verify.body.ok, true, JSON.stringify(verify.body));
  return verify.body.data;
}

async function menuItem(name) {
  const menu = await tool("menu_browse", { tenantSlug: seed.tenantSlug });
  return menu.body.data.items.find((i) => i.name === name);
}

async function placeDelivery(token, lines, extra = {}) {
  return tool("order_place", {
    orderType: "delivery",
    paymentMethod: "cash_on_delivery",
    address: { line1: "12 Demo Street", area: "Kavali", city: "Kavali", pincode: "524201", distanceKm: 2.5 },
    lines,
    idempotencyKey: randomUUID(),
    ...extra,
  }, token);
}

before(async () => {
  db = await createDb({});
  await db.migrate();
  seed = await seedDemo(db);
  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const role of ["owner", "manager", "cashier", "chef", "delivery", "delivery2", "customer"]) {
    tokens[role] = (await login(DEMO_PHONES[role])).token;
  }
});

after(async () => {
  server.close();
  await db.close();
});

test("envelope + unknown tool + unauthenticated tool", async () => {
  const unknown = await tool("no_such_tool", {}, tokens.owner);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error.code, "NOT_FOUND");

  const unauth = await tool("order_queue", {});
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.error.code, "UNAUTHENTICATED");

  const badToken = await tool("order_queue", {}, "not-a-token");
  assert.equal(badToken.status, 401);
});

test("guest config/menu are public-audience only; owner sees all sections", async () => {
  const guest = await tool("get_tenant_config", { tenantSlug: seed.tenantSlug });
  assert.equal(guest.body.ok, true);
  assert.equal(guest.body.data.public.name, "Demo Dosa House (fictional)");
  assert.equal(guest.body.data.staff, undefined);
  assert.equal(guest.body.data.owner, undefined);

  const owner = await tool("get_tenant_config", {}, tokens.owner);
  assert.ok(owner.body.data.staff);
  assert.ok(owner.body.data.owner);

  const menu = await tool("menu_browse", { tenantSlug: seed.tenantSlug });
  assert.deepEqual(
    menu.body.data.sessions.map((s) => s.name),
    ["breakfast", "lunch", "snacks", "dinner"],
  );
  const dosa = menu.body.data.items.find((i) => i.name === "Masala Dosa");
  assert.equal(dosa.pricePaise, 12900);
  assert.ok(dosa.variants.length >= 2 && dosa.addons.length >= 1);
  // Bought price must never appear in menu payloads.
  assert.equal(JSON.stringify(menu.body).includes("bought"), false);
});

test("OTP: wrong code and expired code are refused; roles resolve from membership", async () => {
  const phone = "+919000000031";
  const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  const wrong = await call("/api/auth/otp/verify", {
    phone, tenantSlug: seed.tenantSlug, code: "000000",
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, "OTP_INVALID");

  await db.withAdmin((q) => q(
    "UPDATE restaurent.otp_challenge SET expires_at = now() - interval '1 minute' WHERE phone_e164 = $1",
    [phone],
  ));
  const expired = await call("/api/auth/otp/verify", {
    phone, tenantSlug: seed.tenantSlug, code: req.body.data.devOtp,
  });
  assert.equal(expired.status, 401);
  assert.match(expired.body.error.message, /expired/);

  const chef = await login(DEMO_PHONES.chef);
  assert.equal(chef.role, "chef");
  const customer = await login("+919000000032");
  assert.equal(customer.role, "customer"); // auto-registered on first login
});

test("bill equals quote (GST-inclusive, variant + addon pricing)", async () => {
  const dosa = await menuItem("Masala Dosa");
  const ghee = dosa.variants.find((v) => v.name === "Ghee Roast");
  const chutney = dosa.addons.find((a) => a.name === "Extra Chutney");
  const lines = [{ itemId: dosa.id, variantId: ghee.id, addonIds: [chutney.id], qty: 2 }];

  const quote = await tool("cart_quote", {
    tenantSlug: seed.tenantSlug, orderType: "delivery", distanceKm: 2.5, lines,
  });
  assert.equal(quote.body.ok, true, JSON.stringify(quote.body));
  const q = quote.body.data.quote;
  // (15900 + 2000) * 2 = 35800 merchandise + 3000 flat delivery charge
  // (client distanceKm is ignored for pricing; see reviewer finding 5)
  assert.equal(q.merchandise_total_paise, 35800);
  assert.equal(q.grand_total_paise, 38800);
  assert.equal(q.taxable_total_paise + q.tax_total_paise, q.grand_total_paise);
  assert.equal(q.cgst_total_paise + q.sgst_total_paise, q.tax_total_paise);

  const order = await placeDelivery(tokens.customer, lines);
  assert.equal(order.body.ok, true, JSON.stringify(order.body));
  assert.equal(order.body.data.totalPaise, q.grand_total_paise);
  assert.equal(order.body.data.quote.grand_total_paise, q.grand_total_paise);
  assert.equal(order.body.data.collectAmountPaise, q.grand_total_paise);
});

test("full delivery flow: place -> accept -> KOT -> assign -> deliver -> pay", async () => {
  const biryani = await menuItem("Chicken Biryani");
  const placed = await placeDelivery(tokens.customer, [{ itemId: biryani.id, qty: 1 }]);
  const orderId = placed.body.data.orderId;
  assert.equal(placed.body.data.state, "placed");

  const queue = await tool("order_queue", {}, tokens.cashier);
  assert.ok(queue.body.data.orders.some((o) => o.orderId === orderId));

  const accepted = await tool("order_accept", { orderId }, tokens.cashier);
  assert.equal(accepted.body.data.state, "accepted");

  // Chef KOT: price-free payload (no price/total/collect/phone/address keys).
  const kot = await tool("kot_list", {}, tokens.chef);
  const kotOrder = kot.body.data.orders.find((o) => o.orderId === orderId);
  assert.ok(kotOrder);
  assert.equal(kotOrder.items[0].name, "Chicken Biryani");
  const kotJson = JSON.stringify(kot.body.data);
  for (const banned of ["price", "Price", "total", "collect", "phone", "address", "paise", "Paise"]) {
    assert.equal(kotJson.includes(banned), false, `KOT payload leaks ${banned}`);
  }

  assert.equal((await tool("order_kitchen_update", { orderId, state: "preparing" }, tokens.chef)).body.data.state, "preparing");
  assert.equal((await tool("order_kitchen_update", { orderId, state: "ready" }, tokens.chef)).body.data.state, "ready");

  const assigned = await tool("order_assign_delivery",
    { orderId, deliveryMembershipId: seed.memberships.delivery }, tokens.cashier);
  assert.equal(assigned.body.ok, true, JSON.stringify(assigned.body));

  // Assigned rider sees address + collect only; the other rider sees nothing.
  const mine = await tool("delivery_assigned_list", {}, tokens.delivery);
  const myOrder = mine.body.data.orders.find((o) => o.orderId === orderId);
  assert.ok(myOrder);
  assert.match(myOrder.deliveryAddress, /Demo Street/);
  assert.equal(myOrder.collectAmountPaise, placed.body.data.totalPaise);
  assert.equal("totalPaise" in myOrder, false);
  const theirs = await tool("delivery_assigned_list", {}, tokens.delivery2);
  assert.equal(theirs.body.data.orders.some((o) => o.orderId === orderId), false);

  // Unassigned rider cannot update or collect.
  const stolen = await tool("order_delivery_update",
    { orderId, state: "out_for_delivery" }, tokens.delivery2);
  assert.equal(stolen.body.ok, false);

  assert.equal((await tool("order_delivery_update", { orderId, state: "out_for_delivery" }, tokens.delivery)).body.data.state, "out_for_delivery");

  const total = placed.body.data.totalPaise;
  const partial = await tool("payment_record",
    { orderId, method: "upi", amountPaise: total - 1000, reference: "demo-upi-ref" }, tokens.delivery);
  assert.equal(partial.body.data.paymentState, "partially_paid");
  assert.equal(partial.body.data.collectAmountPaise, 1000);
  const rest = await tool("payment_record",
    { orderId, method: "cash", amountPaise: 1000 }, tokens.delivery);
  assert.equal(rest.body.data.paymentState, "paid");
  assert.equal(rest.body.data.collectAmountPaise, 0);

  assert.equal((await tool("order_delivery_update", { orderId, state: "delivered" }, tokens.delivery)).body.data.state, "delivered");

  const status = await tool("order_status", { orderId }, tokens.customer);
  assert.equal(status.body.data.state, "delivered");
  assert.equal(status.body.data.paymentState, "paid");
  assert.deepEqual(
    status.body.data.statusHistory.map((h) => h.state),
    ["placed", "accepted", "preparing", "ready", "out_for_delivery", "delivered"],
  );
  assert.equal(status.body.data.payments.length, 2);

  // Polling endpoint agrees.
  const poll = await fetch(`${base}/api/orders/${orderId}/status`, {
    headers: { authorization: `Bearer ${tokens.customer}` },
  });
  assert.equal((await poll.json()).data.state, "delivered");
});

test("daily_sales is owner-only; staff are refused", async () => {
  const owner = await tool("daily_sales", {}, tokens.owner);
  assert.equal(owner.body.ok, true);
  assert.ok(owner.body.data.orderCount >= 1);
  assert.ok(owner.body.data.grossPaise > 0);
  for (const role of ["manager", "cashier", "chef", "delivery", "customer"]) {
    const refused = await tool("daily_sales", {}, tokens[role]);
    assert.equal(refused.status, 403, role);
    assert.equal(refused.body.error.code, "FORBIDDEN_SCOPE");
  }
});

test("duplicate idempotency key replays one order; different payload conflicts", async () => {
  const idli = await menuItem("Idli Sambar (4 pc)");
  const key = randomUUID();
  const first = await placeDelivery(tokens.customer, [{ itemId: idli.id, qty: 2 }], { idempotencyKey: key });
  const second = await placeDelivery(tokens.customer, [{ itemId: idli.id, qty: 2 }], { idempotencyKey: key });
  assert.equal(first.body.ok, true);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.data.orderId, first.body.data.orderId);
  assert.equal(second.body.data.idempotentReplay, true);

  const conflict = await placeDelivery(tokens.customer, [{ itemId: idli.id, qty: 3 }], { idempotencyKey: key });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");

  const rows = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE idempotency_key = $1", [key]);
  assert.equal(rows[0].n, 1);
});

test("slot race: last seat wins, loser gets SLOT_FULL; cancel releases the seat", async () => {
  const slotId = randomUUID();
  const starts = new Date(Date.now() + 3 * 60 * 60_000);
  await db.withAdmin((q) => q(
    `INSERT INTO restaurent.slot (id, tenant_id, branch_id, starts_at, ends_at, capacity, cutoff_minutes)
     VALUES ($1,$2,$3,$4,$5,1,30)`,
    [slotId, seed.tenantId, seed.branchId, starts.toISOString(),
     new Date(starts.getTime() + 30 * 60_000).toISOString()],
  ));
  const coffee = await menuItem("Filter Coffee");
  const other = (await login("+919000000033")).token;
  const scheduled = (token) => tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter", slotId,
    lines: [{ itemId: coffee.id, qty: 3 }],
    idempotencyKey: randomUUID(),
  }, token);

  const [a, b] = await Promise.all([scheduled(tokens.customer), scheduled(other)]);
  const results = [a, b];
  const winners = results.filter((r) => r.body.ok);
  const losers = results.filter((r) => !r.body.ok);
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.body)));
  assert.equal(losers.length, 1);
  assert.equal(losers[0].body.error.code, "SLOT_FULL");
  assert.equal(winners[0].body.data.state, "scheduled_pending_acceptance");

  // Accepting a scheduled order confirms the slot booking.
  const winnerId = winners[0].body.data.orderId;
  const accepted = await tool("order_accept", { orderId: winnerId }, tokens.cashier);
  assert.equal(accepted.body.data.state, "scheduled");

  // Cancelling (staff) releases the seat for the next customer.
  const cancelled = await tool("order_cancel_request",
    { orderId: winnerId, reason: "customer called" }, tokens.cashier);
  assert.equal(cancelled.body.data.state, "cancelled");
  const retry = await scheduled(other);
  assert.equal(retry.body.ok, true, JSON.stringify(retry.body));
});

test("cancel window: fresh customer cancel ok, stale cancel refused, staff can cancel", async () => {
  const vada = await menuItem("Medu Vada (2 pc)");
  const fresh = await placeDelivery(tokens.customer, [{ itemId: vada.id, qty: 2 }]);
  const cancelled = await tool("order_cancel_request",
    { orderId: fresh.body.data.orderId, reason: "changed mind" }, tokens.customer);
  assert.equal(cancelled.body.data.state, "cancelled");
  assert.equal(cancelled.body.data.paymentState, "void");

  // Accepted, but not cooking yet: still the customer's choice.
  const early = (await placeDelivery(tokens.customer, [{ itemId: vada.id, qty: 2 }])).body.data.orderId;
  await tool("order_accept", { orderId: early }, tokens.cashier);
  assert.equal((await tool("order_cancel_request", { orderId: early }, tokens.customer))
    .body.data?.state, "cancelled");
  const cooking = (await placeDelivery(tokens.customer, [{ itemId: vada.id, qty: 2 }])).body.data.orderId;
  await tool("order_accept", { orderId: cooking }, tokens.cashier);
  await tool("order_kitchen_update", { orderId: cooking, state: "preparing" }, tokens.chef);
  const late = await tool("order_cancel_request", { orderId: cooking }, tokens.customer);
  assert.equal(late.body.error.code, "STATE_CONFLICT");
  assert.match(late.body.error.message, /call the restaurant/);

  const stale = await placeDelivery(tokens.customer, [{ itemId: vada.id, qty: 2 }]);
  await db.withAdmin((q) => q(
    "UPDATE restaurent.orders SET created_at = now() - interval '60 minutes' WHERE id = $1",
    [stale.body.data.orderId],
  ));
  const refused = await tool("order_cancel_request",
    { orderId: stale.body.data.orderId }, tokens.customer);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.error.code, "STATE_CONFLICT");
  const staffCancel = await tool("order_cancel_request",
    { orderId: stale.body.data.orderId, reason: "staff cancel" }, tokens.cashier);
  assert.equal(staffCancel.body.data.state, "cancelled");
});

test("invalid transitions and mandatory reasons", async () => {
  const lassi = await menuItem("Sweet Lassi");
  const placed = await placeDelivery(tokens.customer, [{ itemId: lassi.id, qty: 2 }]);
  const orderId = placed.body.data.orderId;

  // Chef cannot start an unaccepted order.
  const kitchen = await tool("order_kitchen_update", { orderId, state: "preparing" }, tokens.chef);
  assert.equal(kitchen.body.ok, false);
  assert.equal(kitchen.body.error.code, "STATE_CONFLICT");

  // Reject needs a reason.
  const noReason = await tool("order_reject", { orderId }, tokens.cashier);
  assert.equal(noReason.body.error.code, "VALIDATION_ERROR");
  const rejected = await tool("order_reject",
    { orderId, reason: "kitchen closed" }, tokens.cashier);
  assert.equal(rejected.body.data.state, "rejected");
  assert.equal(rejected.body.data.paymentState, "void");

  // Terminal orders do not move again.
  const again = await tool("order_accept", { orderId }, tokens.cashier);
  assert.equal(again.body.ok, false);
  assert.equal(again.body.error.code, "STATE_CONFLICT");

  // Overpayment is refused.
  const placed2 = await placeDelivery(tokens.customer, [{ itemId: lassi.id, qty: 2 }]);
  const overpay = await tool("payment_record",
    { orderId: placed2.body.data.orderId, method: "cash", amountPaise: 99999999 }, tokens.cashier);
  assert.equal(overpay.body.error.code, "VALIDATION_ERROR");
});

test("cross-tenant denial: other tenant sees nothing of the demo tenant", async () => {
  const tenantB = randomUUID();
  const branchB = randomUUID();
  await db.withAdmin(async (q) => {
    await q("INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES ($1,'other-tenant','Other','active')", [tenantB]);
    await q("INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,'B Main')", [branchB, tenantB]);
    await q(
      `INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config)
       VALUES ($1, '{"name":"Other","slug":"other-tenant"}'::jsonb, '{}'::jsonb, '{}'::jsonb)`, [tenantB]);
    await q(
      `INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
       VALUES ($1,NULL,$2,'+919000000201','owner')`, [tenantB, randomUUID()]);
    await q(
      `INSERT INTO restaurent.menu_item (tenant_id, name, price_paise) VALUES ($1,'B Only Item',10000)`,
      [tenantB]);
  });
  const req = await call("/api/auth/otp/request", { phone: "+919000000201", tenantSlug: "other-tenant" });
  const verify = await call("/api/auth/otp/verify", {
    phone: "+919000000201", tenantSlug: "other-tenant", code: req.body.data.devOtp,
  });
  const tokenB = verify.body.data.token;
  assert.equal(verify.body.data.role, "owner");

  const dosa = await menuItem("Masala Dosa");
  const placed = await placeDelivery(tokens.customer, [{ itemId: dosa.id, qty: 1 }]);
  const peek = await tool("order_status", { orderId: placed.body.data.orderId }, tokenB);
  assert.equal(peek.status, 404);

  const menuB = await tool("menu_browse", {}, tokenB);
  assert.deepEqual(menuB.body.data.items.map((i) => i.name), ["B Only Item"]);

  const salesB = await tool("daily_sales", {}, tokenB);
  assert.equal(salesB.body.data.orderCount, 0);
  assert.equal(salesB.body.data.grossPaise, 0);
});

test("activation + staff invite: wrong code, redeem once, reuse refused", async () => {
  const wrong = await call("/api/auth/activation/redeem", {
    code: "2222-2222-2222-2222", phone: DEMO_PHONES.inviteCashier, otp: "123456",
  });
  assert.equal(wrong.body.ok, false);
  assert.equal(wrong.body.error.code, "ACTIVATION_CODE_INVALID");

  // Seeded staff invite (cashier) redeems with OTP -> working cashier token.
  const req = await call("/api/auth/otp/request",
    { phone: DEMO_PHONES.inviteCashier, tenantSlug: seed.tenantSlug });
  const redeemed = await call("/api/auth/activation/redeem", {
    code: seed.staffInviteCode, phone: DEMO_PHONES.inviteCashier,
    otp: req.body.data.devOtp, deviceInstallationId: "test-device-1",
  });
  assert.equal(redeemed.body.ok, true, JSON.stringify(redeemed.body));
  assert.equal(redeemed.body.data.role, "cashier");
  assert.ok(redeemed.body.data.deviceCredential);
  const queue = await tool("order_queue", {}, redeemed.body.data.token);
  assert.equal(queue.body.ok, true);

  // Second redeem of the same code: used.
  const req2 = await call("/api/auth/otp/request",
    { phone: DEMO_PHONES.inviteCashier, tenantSlug: seed.tenantSlug });
  const reuse = await call("/api/auth/activation/redeem", {
    code: seed.staffInviteCode, phone: DEMO_PHONES.inviteCashier,
    otp: req2.body.data.devOtp, deviceInstallationId: "test-device-2",
  });
  assert.equal(reuse.body.ok, false);
  assert.equal(reuse.body.error.code, "ACTIVATION_CODE_USED");

  // Seeded owner activation code mints an owner.
  const req3 = await call("/api/auth/otp/request",
    { phone: DEMO_PHONES.activationOwner, tenantSlug: seed.tenantSlug });
  const ownerRedeem = await call("/api/auth/activation/redeem", {
    code: seed.activationCode, phone: DEMO_PHONES.activationOwner,
    otp: req3.body.data.devOtp, deviceInstallationId: "test-device-3",
  });
  assert.equal(ownerRedeem.body.ok, true, JSON.stringify(ownerRedeem.body));
  assert.equal(ownerRedeem.body.data.role, "owner");
});

test("create_staff_invite: owner invites chef; owner-role invites refused", async () => {
  const bad = await tool("create_staff_invite",
    { role: "owner", phone: "+919000000041" }, tokens.owner);
  assert.equal(bad.body.error.code, "VALIDATION_ERROR");

  const invite = await tool("create_staff_invite",
    { role: "chef", phone: "+919000000041" }, tokens.owner);
  assert.equal(invite.body.ok, true, JSON.stringify(invite.body));
  assert.match(invite.body.data.code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);

  const req = await call("/api/auth/otp/request",
    { phone: "+919000000041", tenantSlug: seed.tenantSlug });
  const redeemed = await call("/api/auth/activation/redeem", {
    code: invite.body.data.code, phone: "+919000000041", otp: req.body.data.devOtp,
  });
  assert.equal(redeemed.body.data.role, "chef");
});

test("menu admin: owner creates/updates, staff refused, snapshot prices frozen", async () => {
  const refused = await tool("menu_item_create",
    { name: "Staff Item", pricePaise: 1000 }, tokens.cashier);
  assert.equal(refused.status, 403);

  // Contract alignment (finding 8): bought-price field is rejected.
  const withBought = await tool("menu_item_create", {
    name: "Test Uttapam", pricePaise: 11900, boughtPricePaise: 5000,
  }, tokens.owner);
  assert.equal(withBought.body.ok, false);
  assert.equal(withBought.body.error.code, "VALIDATION_ERROR");

  const created = await tool("menu_item_create", {
    name: "Test Uttapam", category: "Tiffins", pricePaise: 11900,
    isVeg: true, sessions: ["breakfast", "dinner"],
  }, tokens.owner);
  assert.equal(created.body.ok, true, JSON.stringify(created.body));
  const itemId = created.body.data.itemId;

  const placed = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    lines: [{ itemId, qty: 1 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  assert.equal(placed.body.data.totalPaise, 11900);

  const updated = await tool("menu_item_update",
    { itemId, pricePaise: 12900 }, tokens.owner);
  assert.equal(updated.body.data.pricePaise, 12900);

  // Existing order keeps its snapshot; new quote uses the new price.
  const status = await tool("order_status", { orderId: placed.body.data.orderId }, tokens.customer);
  assert.equal(status.body.data.totalPaise, 11900);
  assert.equal(status.body.data.items[0].unitPricePaise, 11900);
  const quote = await tool("cart_quote", {
    tenantSlug: seed.tenantSlug, orderType: "takeaway", lines: [{ itemId, qty: 1 }],
  });
  assert.equal(quote.body.data.quote.grand_total_paise, 12900);

  // An item with sizes: the size is what the customer pays.
  const vague = await tool("menu_item_update", { itemId: (await menuItem("Masala Dosa")).id, pricePaise: 100 }, tokens.owner);
  assert.equal(vague.body.error.code, "VALIDATION_ERROR");
  const dosa = await menuItem("Masala Dosa");
  const ghee = dosa.variants.find((v) => v.name === "Ghee Roast");
  const priced = async () => (await tool("cart_quote", { tenantSlug: seed.tenantSlug,
    orderType: "takeaway", lines: [{ itemId: dosa.id, variantId: ghee.id, qty: 1 }] }))
    .body.data.quote.grand_total_paise;
  await tool("menu_item_update", { itemId: dosa.id, variantId: ghee.id, pricePaise: 16900 }, tokens.owner);
  assert.equal(await priced(), 16900);
  assert.equal((await menuItem("Masala Dosa")).pricePaise, 12900, "lowest size price");
  await tool("menu_item_update", { itemId: dosa.id, variantId: ghee.id, pricePaise: 15900 }, tokens.owner);

  // Chef sold-out toggle, then ordering the item fails OUT_OF_STOCK.
  const off = await tool("menu_item_availability_set",
    { itemId, isAvailable: false }, tokens.chef);
  assert.equal(off.body.ok, true, JSON.stringify(off.body));
  const blocked = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    lines: [{ itemId, qty: 1 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  assert.equal(blocked.body.error.code, "OUT_OF_STOCK");
  await tool("menu_item_availability_set", { itemId, isAvailable: true }, tokens.owner);
});

test("takeaway flow ends in picked_up; audit log records writes", async () => {
  const naan = await menuItem("Butter Naan (2 pc)");
  const placed = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    lines: [{ itemId: naan.id, qty: 2 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  const orderId = placed.body.data.orderId;
  await tool("order_accept", { orderId }, tokens.cashier);
  await tool("order_kitchen_update", { orderId, state: "ready" }, tokens.chef);
  const paid = await tool("payment_record",
    { orderId, method: "upi", amountPaise: placed.body.data.totalPaise }, tokens.cashier);
  assert.equal(paid.body.data.paymentState, "paid");
  const picked = await tool("order_delivery_update",
    { orderId, state: "picked_up" }, tokens.cashier);
  assert.equal(picked.body.data.state, "picked_up");

  const auditRows = await db.query(
    "SELECT action FROM restaurent.audit_log WHERE entity_id = $1 OR detail->>'orderId' = $2",
    [orderId, orderId],
  );
  const actions = auditRows.map((r) => r.action);
  assert.ok(actions.includes("order.place"));
  assert.ok(actions.includes("order.accepted"));
  assert.ok(actions.includes("payment.record"));
});

test("RLS direct: chef/delivery have no base-table order access; item_cost owner-only; anon denied", async () => {
  const chefOrders = await db.withClaims(
    { tenantId: seed.tenantId, branchId: seed.branchId, role: "chef", actorId: seed.memberships.chef },
    (q) => q("SELECT count(*)::int AS n FROM restaurent.orders"),
  );
  assert.equal(chefOrders[0].n, 0);

  const cashierCost = await db.withClaims(
    { tenantId: seed.tenantId, branchId: seed.branchId, role: "cashier", actorId: seed.memberships.cashier },
    (q) => q("SELECT count(*)::int AS n FROM restaurent.item_cost"),
  );
  assert.equal(cashierCost[0].n, 0);

  const ownerCost = await db.withClaims(
    { tenantId: seed.tenantId, role: "owner", actorId: seed.memberships.owner },
    (q) => q("SELECT count(*)::int AS n FROM restaurent.item_cost"),
  );
  assert.ok(ownerCost[0].n >= 2);

  await assert.rejects(
    db.withAdmin(async (q) => {
      await q("SET LOCAL ROLE anon");
      return q("SELECT * FROM restaurent.menu_item LIMIT 1");
    }),
    /permission denied/i,
  );
});
