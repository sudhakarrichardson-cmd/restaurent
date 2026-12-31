// Live client-shape integration tests + reviewer-finding regressions.
//
// Payloads below are copied from the real clients (read-only reference):
//   web     apps/web/app.js        — otp verify {phone, otp, tenantSlug};
//           order_place {tenantSlug, branchId, items[], fulfilment,
//           address{line1,landmark,area,pincode}, customer{name,phone},
//           note, paymentMethod:"cash", idempotencyKey}
//   Android apps/android/lib/api/api_client.dart —
//           redeem_activation_code {code}; otp/request
//           {phone, pending_activation_token}; otp/verify
//           {phone, otp, code, pending_activation_token};
//           order_kitchen_update {order_id, idempotency_key, to_state}
// Each must succeed against the live HTTP API + PGlite/RLS stack.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { withCodePrefixRetry } from "../services/core-mcp/src/tools.mjs";

process.env.ALLOW_DEV_AUTH = "1"; // explicit local-demo opt-in

let db, server, base, seed;
const tokens = {};

async function call(path, body, token, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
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

before(async () => {
  db = await createDb({});
  await db.migrate();
  seed = await seedDemo(db);
  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const role of ["owner", "cashier", "chef", "delivery", "customer"]) {
    tokens[role] = (await login(DEMO_PHONES[role])).token;
  }
});

after(async () => {
  server.close();
  await db.close();
});

test("web shape: otp verify {phone, otp, tenantSlug} + order_place fulfilment/items/customer/note/cash", async () => {
  const phone = "+919000000051";
  const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  assert.equal(req.body.ok, true, JSON.stringify(req.body));
  assert.ok(req.body.data.devOtp, "devOtp under ALLOW_DEV_AUTH=1");
  // Exactly the web client's verify body (otp, not code).
  const verify = await call("/api/auth/otp/verify", {
    phone, otp: req.body.data.devOtp, tenantSlug: seed.tenantSlug,
  });
  assert.equal(verify.body.ok, true, JSON.stringify(verify.body));
  assert.ok(verify.body.data.token);
  assert.equal(verify.body.data.role, "customer");

  const dosa = await menuItem("Masala Dosa");
  const ghee = dosa.variants.find((v) => v.name === "Ghee Roast");
  const chutney = dosa.addons.find((a) => a.name === "Extra Chutney");
  // Exactly the web checkout body.
  const placed = await tool("order_place", {
    tenantSlug: seed.tenantSlug,
    branchId: seed.branchId,
    items: [{ itemId: dosa.id, variantId: ghee.id, addonIds: [chutney.id], qty: 2 }],
    fulfilment: "delivery",
    address: { line1: "12 Demo Street", landmark: "Near temple", area: "Kavali", pincode: "524201" },
    customer: { name: "Web Customer", phone },
    note: "less spicy",
    paymentMethod: "cash",
    idempotencyKey: randomUUID(),
  }, verify.body.data.token);
  assert.equal(placed.body.ok, true, JSON.stringify(placed.body));
  assert.equal(placed.body.data.state, "placed");
  assert.equal(placed.body.data.orderType, "delivery");
  assert.equal(placed.body.data.paymentMethod, "cash_on_delivery");
  assert.equal(placed.body.data.customerName, "Web Customer");
  assert.equal(placed.body.data.note, "less spicy");
  // (15900+2000)*2 + 3000 flat delivery.
  assert.equal(placed.body.data.totalPaise, 38800);

  // Web pickup shape.
  const pickup = await tool("order_place", {
    tenantSlug: seed.tenantSlug,
    items: [{ itemId: dosa.id, qty: 1 }],
    fulfilment: "pickup",
    customer: { name: "Web Customer", phone },
    paymentMethod: "cash",
    idempotencyKey: randomUUID(),
  }, verify.body.data.token);
  assert.equal(pickup.body.ok, true, JSON.stringify(pickup.body));
  assert.equal(pickup.body.data.orderType, "takeaway");
  assert.equal(pickup.body.data.paymentMethod, "pay_at_counter");
  assert.equal(pickup.body.data.totalPaise, 12900);

  // Android kitchen shape on the web order: cashier accepts
  // {order_id, idempotency_key}, chef updates {order_id, idempotency_key, to_state}.
  const orderId = placed.body.data.orderId;
  const accepted = await tool("order_accept",
    { order_id: orderId, idempotency_key: randomUUID() }, tokens.cashier);
  assert.equal(accepted.body.ok, true, JSON.stringify(accepted.body));
  const kitchen = await tool("order_kitchen_update",
    { order_id: orderId, idempotency_key: randomUUID(), to_state: "preparing" }, tokens.chef);
  assert.equal(kitchen.body.ok, true, JSON.stringify(kitchen.body));
  assert.equal(kitchen.body.data.state, "preparing");
  const ready = await tool("order_kitchen_update",
    { order_id: orderId, idempotency_key: randomUUID(), to_state: "ready" }, tokens.chef);
  assert.equal(ready.body.data.state, "ready");
});

test("Android shape: activation {code} -> pending token -> otp request/verify completes invite", async () => {
  // Exactly the Android client's first call: code only, no phone/otp.
  const activation = await tool("redeem_activation_code", { code: seed.staffInviteCode });
  assert.equal(activation.body.ok, true, JSON.stringify(activation.body));
  const data = activation.body.data;
  assert.equal(data.next_step, "otp_login");
  assert.ok(data.pending_activation_token);
  assert.equal(data.bundle.branding.web_slug, seed.tenantSlug);
  assert.ok(data.bundle.tenant_display_name);
  assert.equal(data.token, undefined, "code alone mints no session");

  const req = await call("/api/auth/otp/request", {
    phone: DEMO_PHONES.inviteCashier,
    pending_activation_token: data.pending_activation_token,
  });
  assert.equal(req.body.ok, true, JSON.stringify(req.body));
  assert.ok(req.body.data.dev_otp, "Android reads dev_otp");

  const verify = await call("/api/auth/otp/verify", {
    phone: DEMO_PHONES.inviteCashier,
    otp: req.body.data.dev_otp,
    code: req.body.data.dev_otp,
    pending_activation_token: data.pending_activation_token,
  });
  assert.equal(verify.body.ok, true, JSON.stringify(verify.body));
  assert.equal(verify.body.data.role, "cashier");
  assert.ok(verify.body.data.token);
  const queue = await tool("order_queue", {}, verify.body.data.token);
  assert.equal(queue.body.ok, true);
});

test("finding 3: OTP attempts persist across wrong tries; correct code then refused", async () => {
  const phone = "+919000000052";
  const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  const good = req.body.data.devOtp;
  const wrongCode = good === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    const wrong = await call("/api/auth/otp/verify",
      { phone, tenantSlug: seed.tenantSlug, code: wrongCode });
    assert.equal(wrong.status, 401);
  }
  const rows = await db.query(
    "SELECT attempts FROM restaurent.otp_challenge WHERE phone_e164 = $1 AND consumed_at IS NULL",
    [phone]);
  assert.equal(rows[0].attempts, 5, "attempt increments must commit, not roll back");
  const correct = await call("/api/auth/otp/verify",
    { phone, tenantSlug: seed.tenantSlug, code: good });
  assert.equal(correct.status, 429);
  assert.match(correct.body.error.message, /too many OTP attempts/);
});

test("finding 3: otp/request rate limit per phone", async () => {
  const phone = "+919000000053";
  for (let i = 0; i < 5; i++) {
    const req = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
    assert.equal(req.body.ok, true, `request ${i + 1}: ${JSON.stringify(req.body)}`);
  }
  const sixth = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  assert.equal(sixth.status, 429);
  assert.equal(sixth.body.error.code, "OTP_RATE_LIMITED");
});

test("finding 4: without ALLOW_DEV_AUTH=1 no devOtp, no wildcard CORS, no demo seed", async () => {
  delete process.env.ALLOW_DEV_AUTH;
  process.env.ACTIVATION_CODE_PEPPER = "test-pepper-not-a-real-secret";
  process.env.CORE_TOKEN_SECRET = "test-token-secret-not-real";
  try {
    const req = await call("/api/auth/otp/request",
      { phone: "+919000000054", tenantSlug: seed.tenantSlug },
      null, { origin: "https://evil.example" });
    // With no sender set up, nobody could receive the code, so say so.
    assert.equal(req.body.error?.code, "LOGIN_CODES_OFF", JSON.stringify(req.body));
    assert.doesNotMatch(JSON.stringify(req.body), /otp|\d{6}/i);
    assert.equal(req.headers.get("access-control-allow-origin"), null);

    await assert.rejects(seedDemo(db), /ALLOW_DEV_AUTH=1/);
  } finally {
    delete process.env.ACTIVATION_CODE_PEPPER;
    delete process.env.CORE_TOKEN_SECRET;
    process.env.ALLOW_DEV_AUTH = "1";
  }
  // And with the opt-in, wildcard CORS is back for the local demo.
  const health = await fetch(`${base}/health`, { headers: { origin: "http://localhost:5173" } });
  assert.equal(health.headers.get("access-control-allow-origin"), "*");
});

test("finding 5: client distanceKm ignored (flat + free-above); zone by area/pincode", async () => {
  const biryani = await menuItem("Chicken Biryani");
  const quote = (distanceKm) => tool("cart_quote", {
    tenantSlug: seed.tenantSlug, orderType: "delivery", distanceKm,
    lines: [{ itemId: biryani.id, qty: 1 }],
  });
  const near = await quote(0.01);
  const far = await quote(999);
  assert.equal(near.body.ok, true, JSON.stringify(near.body));
  assert.equal(far.body.ok, true, JSON.stringify(far.body));
  assert.equal(near.body.data.quote.grand_total_paise, 24900 + 3000);
  assert.equal(far.body.data.quote.grand_total_paise, near.body.data.quote.grand_total_paise);

  // Free above 49900: family pack 69900 -> delivery 0.
  const family = biryani.variants.find((v) => v.name === "Family Pack");
  const free = await tool("cart_quote", {
    tenantSlug: seed.tenantSlug, orderType: "delivery", distanceKm: 999,
    lines: [{ itemId: biryani.id, variantId: family.id, qty: 1 }],
  });
  assert.equal(free.body.data.quote.delivery.total_paise, 0);
  assert.equal(free.body.data.quote.grand_total_paise, 69900);

  // Outside the configured zone: refused even with a tiny claimed distance.
  const outside = await tool("order_place", {
    orderType: "delivery", paymentMethod: "cash_on_delivery", distanceKm: 0.01,
    address: { line1: "1 Far Away", area: "Elsewhere", pincode: "999999" },
    lines: [{ itemId: biryani.id, qty: 1 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  assert.equal(outside.body.ok, false);
  assert.equal(outside.body.error.code, "OUTSIDE_DELIVERY_AREA");
});

test("finding 7: idempotency hash covers note/channel/customer/distance; slot branch checked", async () => {
  const idli = await menuItem("Idli Sambar (4 pc)");
  const key = randomUUID();
  const basePayload = {
    orderType: "delivery", paymentMethod: "cash_on_delivery", channel: "web",
    address: { line1: "12 Demo Street", area: "Kavali", pincode: "524201" },
    lines: [{ itemId: idli.id, qty: 2 }], idempotencyKey: key, note: "first",
  };
  const first = await tool("order_place", basePayload, tokens.customer);
  assert.equal(first.body.ok, true, JSON.stringify(first.body));
  const replay = await tool("order_place", basePayload, tokens.customer);
  assert.equal(replay.body.data.orderId, first.body.data.orderId);
  assert.equal(replay.body.data.idempotentReplay, true);

  for (const change of [
    { note: "changed" },
    { channel: "whatsapp" },
    { distanceKm: 42 },
    { customer: { name: "Someone Else", phone: "+919000000021" } },
    { address: { line1: "12 Demo Street", area: "Kavali", pincode: "524201", distanceKm: 42 } },
  ]) {
    const conflict = await tool("order_place", { ...basePayload, ...change }, tokens.customer);
    assert.equal(conflict.status, 409, JSON.stringify(change));
    assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
  }

  // Slot from another branch cannot book against this branch's order.
  const branch2 = randomUUID();
  const slotId = randomUUID();
  const starts = new Date(Date.now() + 3 * 60 * 60_000);
  await db.withAdmin(async (q) => {
    await q("INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,'Second Branch')",
      [branch2, seed.tenantId]);
    await q(
      `INSERT INTO restaurent.slot (id, tenant_id, branch_id, starts_at, ends_at, capacity, cutoff_minutes)
       VALUES ($1,$2,$3,$4,$5,10,30)`,
      [slotId, seed.tenantId, branch2, starts.toISOString(),
       new Date(starts.getTime() + 30 * 60_000).toISOString()]);
  });
  const coffee = await menuItem("Filter Coffee");
  const wrongBranch = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter", slotId,
    lines: [{ itemId: coffee.id, qty: 3 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  assert.equal(wrongBranch.body.ok, false);
  assert.match(wrongBranch.body.error.message, /different branch/);
});

test("findings 6+10: assign only in valid states; concurrent payment/transition single-winner", async () => {
  const naan = await menuItem("Butter Naan (2 pc)");
  const placed = await tool("order_place", {
    orderType: "delivery", paymentMethod: "cash_on_delivery",
    address: { line1: "12 Demo Street", area: "Kavali", pincode: "524201" },
    lines: [{ itemId: naan.id, qty: 2 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  const orderId = placed.body.data.orderId;

  const tooEarly = await tool("order_assign_delivery",
    { orderId, deliveryMembershipId: seed.memberships.delivery }, tokens.cashier);
  assert.equal(tooEarly.status, 409);
  assert.equal(tooEarly.body.error.code, "STATE_CONFLICT");

  // Concurrent accept vs reject: exactly one wins.
  const [a, b] = await Promise.all([
    tool("order_accept", { orderId }, tokens.cashier),
    tool("order_reject", { orderId, reason: "race" }, tokens.cashier),
  ]);
  assert.equal([a, b].filter((r) => r.body.ok).length, 1, JSON.stringify([a.body, b.body]));

  const status = await tool("order_status", { orderId }, tokens.cashier);
  if (status.body.data.state === "accepted") {
    const assigned = await tool("order_assign_delivery",
      { orderId, deliveryMembershipId: seed.memberships.delivery }, tokens.cashier);
    assert.equal(assigned.body.ok, true, JSON.stringify(assigned.body));
    // Concurrent full payments: exactly one collects.
    const total = placed.body.data.totalPaise;
    const [p1, p2] = await Promise.all([
      tool("payment_record", { orderId, method: "cash", amountPaise: total }, tokens.cashier),
      tool("payment_record", { orderId, method: "cash", amountPaise: total }, tokens.cashier),
    ]);
    assert.equal([p1, p2].filter((r) => r.body.ok).length, 1, JSON.stringify([p1.body, p2.body]));
    const afterPay = await tool("order_status", { orderId }, tokens.cashier);
    assert.equal(afterPay.body.data.paymentState, "paid");
    assert.equal(afterPay.body.data.collectAmountPaise, 0);
    assert.equal(afterPay.body.data.payments.length, 1);
  } else {
    const assignRejected = await tool("order_assign_delivery",
      { orderId, deliveryMembershipId: seed.memberships.delivery }, tokens.cashier);
    assert.equal(assignRejected.status, 409);
  }
});

test("finding 8+9: bought-price rejected on update; prefix collision retries", async () => {
  const dosa = await menuItem("Masala Dosa");
  const update = await tool("menu_item_update",
    { itemId: dosa.id, pricePaise: 12900, bought_price_paise: 5000 }, tokens.owner);
  assert.equal(update.body.ok, false);
  assert.equal(update.body.error.code, "VALIDATION_ERROR");

  // First insert collides (empty rows), retry generates a fresh code.
  const seen = [];
  const result = await withCodePrefixRetry(async (code) => {
    seen.push(code);
    return seen.length === 1 ? [] : [{ id: "row-1" }];
  });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].slice(0, 4), undefined);
  assert.equal(result.code, seen[1]);
  assert.equal(result.rows[0].id, "row-1");
});
