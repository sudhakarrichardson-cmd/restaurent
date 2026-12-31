// Manual order-taking integration tests (design L20/FR-MAN):
// owner/manager/cashier phone + walk-in entry through
// order_manual_create (same pipeline as web + PA, acceptance at entry).
// Boundary: chef/delivery/customer refused, slot full, duplicate submit
// idempotency, collected payment atomic (failure leaves nothing, retry
// records it, different amount conflicts), anonymous walk-in takeaway,
// capture rules, owner branch choice, malformed payloads 400, bill ==
// server quote, provenance on order/history/audit, spoofing refused.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";

process.env.ALLOW_DEV_AUTH = "1";
delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;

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

const manualBody = (lines, extra = {}) => ({
  entry: "phone",
  entrySurface: "web_console",
  customer: { name: "Manual Customer", phone: "9000000071" },
  orderType: "delivery",
  paymentMethod: "cash_on_delivery",
  address: { line1: "2 Demo Street", area: "Kavali", city: "Kavali", pincode: "524201" },
  lines,
  idempotencyKey: randomUUID(),
  ...extra,
});

before(async () => {
  db = await createDb({});
  await db.migrate();
  seed = await seedDemo(db);
  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const role of ["owner", "manager", "cashier", "chef", "delivery", "customer"]) {
    tokens[role] = (await login(DEMO_PHONES[role])).token;
  }
});

after(async () => {
  server.close();
  await db.close();
});

test("owner phone delivery: bill == quote, accepted at entry + KOT immediately, provenance everywhere", async () => {
  const dosa = await menuItem("Masala Dosa");
  const lines = [{ itemId: dosa.id, qty: 2 }];
  const quote = await tool("cart_quote",
    { tenantSlug: seed.tenantSlug, lines, orderType: "delivery" }, tokens.owner);
  assert.equal(quote.body.ok, true, JSON.stringify(quote.body));

  const res = await tool("order_manual_create", manualBody(lines), tokens.owner);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.channel, "manual_phone");
  assert.equal(d.source, "manual_phone");
  assert.equal(d.entry, "phone");
  assert.equal(d.entrySurface, "web_console");
  assert.equal(d.state, "accepted"); // confirming IS the acceptance
  assert.ok(d.createdBy);
  assert.equal(d.creatorRole, "owner");
  assert.equal(d.acceptedBy, d.createdBy); // creator = acceptor
  assert.equal(d.totalPaise, quote.body.data.quote.grand_total_paise);
  assert.equal(d.customerName, "Manual Customer");
  assert.equal(d.customerPhone, "+919000000071");
  // Bought price/margin never in order entry responses.
  assert.equal(/bought|margin|supplier/i.test(JSON.stringify(res.body)), false);

  const auditRows = await db.query(
    "SELECT actor_role, actor_id, detail FROM restaurent.audit_log WHERE entity_id = $1 AND action = 'order.place'",
    [d.orderId]);
  assert.equal(auditRows[0].actor_role, "owner");
  assert.equal(auditRows[0].detail.source, "manual_phone");
  assert.equal(auditRows[0].detail.entry, "phone");
  assert.equal(auditRows[0].detail.entry_surface, "web_console");
  assert.equal(auditRows[0].detail.created_by, d.createdBy);
  assert.equal(auditRows[0].detail.creator_role, "owner");
  assert.equal(auditRows[0].detail.accepted_by, d.createdBy);
  assert.equal(auditRows[0].actor_id, d.createdBy);

  const orderRows = await db.query(
    `SELECT source, entry_surface, created_by, creator_role, accepted_by,
            accepted_at FROM restaurent.orders WHERE id = $1`, [d.orderId]);
  assert.equal(orderRows[0].source, "manual_phone");
  assert.equal(orderRows[0].entry_surface, "web_console");
  assert.equal(orderRows[0].created_by, d.createdBy);
  assert.equal(orderRows[0].creator_role, "owner");
  assert.equal(orderRows[0].accepted_by, d.createdBy);
  assert.ok(orderRows[0].accepted_at);
  const history = await db.query(
    `SELECT state, source, entry_surface, created_by, creator_role,
            accepted_by FROM restaurent.order_status_history
      WHERE order_id = $1 ORDER BY created_at`, [d.orderId]);
  assert.equal(history.length, 1);
  assert.equal(history[0].state, "accepted");
  assert.equal(history[0].source, "manual_phone");
  assert.equal(history[0].entry_surface, "web_console");
  assert.equal(history[0].created_by, d.createdBy);
  assert.equal(history[0].creator_role, "owner");
  assert.equal(history[0].accepted_by, d.createdBy);

  const queue = await tool("order_queue", {}, tokens.cashier);
  assert.ok(queue.body.data.orders.some((o) => o.orderId === d.orderId
    && o.channel === "manual_phone" && o.state === "accepted"));
  // KOT immediately, with NO separate cashier accept step.
  const kot = await tool("kot_list", {}, tokens.chef);
  assert.ok(kot.body.data.orders.some((o) => o.orderId === d.orderId));
});

test("cashier anonymous walk-in takeaway (no name/phone) + UPI collected; duplicate = one order, one payment", async () => {
  const idli = await menuItem("Idli Sambar (4 pc)");
  const body = manualBody([{ itemId: idli.id, qty: 2 }], {
    entry: "walk_in", entrySurface: "android_app",
    orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter",
    paymentCollected: { method: "upi" },
    customer: {},
  });
  const first = await tool("order_manual_create", body, tokens.cashier);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.entry, "walk_in");
  assert.equal(first.body.data.source, "manual_walk_in");
  assert.equal(first.body.data.entrySurface, "android_app");
  assert.equal(first.body.data.state, "accepted");
  assert.equal(first.body.data.customerId, null); // anonymous counter order
  assert.equal(first.body.data.customerName, null);
  assert.equal(first.body.data.customerPhone, null);
  assert.equal(first.body.data.creatorRole, "cashier");
  assert.equal(first.body.data.paymentState, "paid");
  assert.equal(first.body.data.collectAmountPaise, 0);
  assert.equal(first.body.data.payment.paymentState, "paid");
  assert.equal(first.body.data.payment.collectAmountPaise, 0);

  const replay = await tool("order_manual_create", body, tokens.cashier);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.orderId, first.body.data.orderId);
  assert.equal(replay.body.data.idempotentReplay, true);
  // Same payment echoed on replay, never double-recorded.
  assert.equal(replay.body.data.payment.paymentId,
    first.body.data.payment.paymentId);

  const orders = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE idempotency_key = $1",
    [body.idempotencyKey]);
  assert.equal(orders[0].n, 1);
  const payments = await db.query(
    "SELECT count(*)::int AS n, min(method) AS method FROM restaurent.payment WHERE order_id = $1",
    [first.body.data.orderId]);
  assert.equal(payments[0].n, 1);
  assert.equal(payments[0].method, "upi");
});

test("manager scheduled manual order = scheduled (accepted in advance); full slot gets SLOT_FULL", async () => {
  const slotId = randomUUID();
  const starts = new Date(Date.now() + 3 * 60 * 60_000);
  await db.withAdmin((q) => q(
    `INSERT INTO restaurent.slot (id, tenant_id, branch_id, starts_at, ends_at, capacity, cutoff_minutes)
     VALUES ($1,$2,$3,$4,$5,1,30)`,
    [slotId, seed.tenantId, seed.branchId, starts.toISOString(),
     new Date(starts.getTime() + 30 * 60_000).toISOString()]));
  const coffee = await menuItem("Filter Coffee");
  const body = () => manualBody([{ itemId: coffee.id, qty: 3 }], {
    orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter", slotId,
    customer: { name: "Scheduled Cust", phone: "9000000073" },
  });
  const first = await tool("order_manual_create", body(), tokens.manager);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // Scheduled manual = accepted in advance (no pending-acceptance queue).
  assert.equal(first.body.data.state, "scheduled");
  assert.equal(first.body.data.creatorRole, "manager");
  assert.equal(first.body.data.acceptedBy, first.body.data.createdBy);

  const second = await tool("order_manual_create", body(), tokens.cashier);
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "SLOT_FULL");
});

test("chef/delivery/customer/guest cannot create manual orders", async () => {
  const dosa = await menuItem("Masala Dosa");
  for (const role of ["chef", "delivery", "customer"]) {
    const res = await tool("order_manual_create",
      manualBody([{ itemId: dosa.id, qty: 1 }]), tokens[role]);
    assert.equal(res.status, 403, role);
    assert.equal(res.body.error.code, "FORBIDDEN_SCOPE", role);
  }
  const guest = await tool("order_manual_create", manualBody([{ itemId: dosa.id, qty: 1 }]));
  assert.equal(guest.status, 401);
});

test("returning customer by phone is reused, not duplicated; _manual spoof via order_place stays web", async () => {
  const dosa = await menuItem("Masala Dosa");
  const again = await tool("order_manual_create",
    manualBody([{ itemId: dosa.id, qty: 1 }], {
      orderType: "takeaway", address: undefined, paymentMethod: "pay_at_counter",
    }), tokens.cashier);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const customers = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.customer WHERE tenant_id = $1 AND phone_e164 = '+919000000071'",
    [seed.tenantId]);
  assert.equal(customers[0].n, 1);

  // A customer token asking order_place for channel manual + internal
  // flags must not mint a manual order (dispatch strips _-keys).
  const spoof = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    channel: "manual_phone",
    _manual: { source: "manual_phone", entry: "phone", entrySurface: "web_console" },
    _paymentCollected: { method: "cash" },
    _anonymousCustomer: true,
    lines: [{ itemId: dosa.id, qty: 1 }], idempotencyKey: randomUUID(),
  }, tokens.customer);
  assert.equal(spoof.status, 200, JSON.stringify(spoof.body));
  assert.equal(spoof.body.data.channel, "web");
  assert.equal(spoof.body.data.state, "placed"); // no acceptance-at-entry spoof
  assert.equal(spoof.body.data.payment, undefined); // no collected-payment spoof
  assert.equal(spoof.body.data.createdBy, null);
});

test("collected payment atomic: over-total failure leaves nothing, retry records it, different amount conflicts", async () => {
  const idli = await menuItem("Idli Sambar (4 pc)"); // 7900 x2 = 15800 total
  const key = randomUUID();
  const body = (amountPaise) => manualBody([{ itemId: idli.id, qty: 2 }], {
    entry: "walk_in", orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter",
    paymentCollected: { method: "cash", amountPaise },
    customer: { name: "Token 7" },
    idempotencyKey: key,
  });
  // Failure path: amount over the server total -> whole transaction
  // rolls back: no order, no payment, no idempotency record.
  const failed = await tool("order_manual_create", body(999999), tokens.cashier);
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.error.code, "VALIDATION_ERROR");
  for (const [sql, params] of [
    ["SELECT count(*)::int AS n FROM restaurent.orders WHERE idempotency_key = $1", [key]],
    ["SELECT count(*)::int AS n FROM restaurent.idempotency_record WHERE idempotency_key = $1", [key]],
  ]) {
    assert.equal((await db.query(sql, params))[0].n, 0, sql);
  }
  // Retry with the SAME key and corrected amount records order + payment.
  const retried = await tool("order_manual_create", body(15800), tokens.cashier);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.data.customerId, null); // name/token only
  assert.equal(retried.body.data.customerName, "Token 7");
  assert.equal(retried.body.data.payment.amountPaise, 15800);
  assert.equal(retried.body.data.paymentState, "paid");
  // Exact replay: same order, same payment, still one payment row.
  const replay = await tool("order_manual_create", body(15800), tokens.cashier);
  assert.equal(replay.body.data.orderId, retried.body.data.orderId);
  assert.equal(replay.body.data.payment.paymentId,
    retried.body.data.payment.paymentId);
  const payments = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.payment WHERE order_id = $1",
    [retried.body.data.orderId]);
  assert.equal(payments[0].n, 1);
  // Same key, different collected amount -> conflict (hash covers it).
  const conflict = await tool("order_manual_create", body(10000), tokens.cashier);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
  const orders = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE idempotency_key = $1",
    [key]);
  assert.equal(orders[0].n, 1);
});

test("capture rules: phone takeaway + delivery need name/phone; walk-in takeaway optional", async () => {
  const dosa = await menuItem("Masala Dosa");
  const lines = [{ itemId: dosa.id, qty: 1 }];
  const phoneNoPhone = await tool("order_manual_create", manualBody(lines, {
    orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter", customer: { name: "No Phone" },
  }), tokens.cashier);
  assert.equal(phoneNoPhone.status, 400);
  const walkInDeliveryNoName = await tool("order_manual_create",
    manualBody(lines, {
      entry: "walk_in", customer: { phone: "9000000074" },
    }), tokens.cashier);
  assert.equal(walkInDeliveryNoName.status, 400);
  const walkInPhoneOnly = await tool("order_manual_create", manualBody(lines, {
    entry: "walk_in", orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter", customer: { phone: "9000000075" },
  }), tokens.cashier);
  assert.equal(walkInPhoneOnly.status, 200, JSON.stringify(walkInPhoneOnly.body));
  assert.ok(walkInPhoneOnly.body.data.customerId); // phone resolves a customer
  assert.equal(walkInPhoneOnly.body.data.customerPhone, "+919000000075");
});

test("owner branch choice; manager/cashier bound to assigned branch", async () => {
  const branch2 = randomUUID();
  await db.withAdmin((q) => q(
    "INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,'Second Branch')",
    [branch2, seed.tenantId]));
  const dosa = await menuItem("Masala Dosa");
  const body = () => manualBody([{ itemId: dosa.id, qty: 1 }], {
    entry: "walk_in", orderType: "takeaway", address: undefined,
    paymentMethod: "pay_at_counter", customer: {}, branchId: branch2,
  });
  const ownerOrder = await tool("order_manual_create", body(), tokens.owner);
  assert.equal(ownerOrder.status, 200, JSON.stringify(ownerOrder.body));
  assert.equal(ownerOrder.body.data.branchId, branch2);
  const rows = await db.query(
    "SELECT branch_id, source, created_by FROM restaurent.orders WHERE id = $1",
    [ownerOrder.body.data.orderId]);
  assert.equal(rows[0].branch_id, branch2);
  for (const role of ["manager", "cashier"]) {
    const refused = await tool("order_manual_create", body(), tokens[role]);
    assert.equal(refused.status, 403, role);
    assert.equal(refused.body.error.code, "FORBIDDEN_SCOPE", role);
  }
  const badBranch = await tool("order_manual_create",
    manualBody([{ itemId: dosa.id, qty: 1 }], { branchId: randomUUID() }),
    tokens.owner);
  assert.equal(badBranch.status, 404);
});

test("malformed manual payloads are 400, never 500", async () => {
  const dosa = await menuItem("Masala Dosa");
  const lines = [{ itemId: dosa.id, qty: 1 }];
  const cases = [
    manualBody(lines, { entrySurface: undefined }),
    manualBody(lines, { entrySurface: "carrier_pigeon" }),
    manualBody(lines, { entry: "whatsapp" }),
    manualBody(lines, { customer: "Manual Customer" }),
    manualBody(lines, { customer: { name: 42, phone: "9000000071" } }),
    manualBody(lines, { paymentCollected: "cash" }),
    manualBody(lines, { paymentCollected: { method: "card" } }),
    manualBody(lines, { paymentCollected: { method: "cash", amountPaise: "15800" } }),
    manualBody(lines, { paymentCollected: { method: "cash", amountPaise: -5 } }),
    manualBody([null]),
    manualBody([{ itemId: "not-a-uuid", qty: 1 }]),
    manualBody([{ itemId: dosa.id, qty: "2" }]),
    manualBody([{ itemId: dosa.id, qty: 1, addonIds: "x" }]),
    manualBody(lines, { branchId: "not-a-uuid" }),
    manualBody(lines, { slotId: 123 }),
    manualBody(lines, { address: "2 Demo Street" }),
    manualBody(lines, { orderType: 5 }),
    { ...manualBody(lines), lines: "x" },
  ];
  for (const [i, body] of cases.entries()) {
    const res = await tool("order_manual_create", body, tokens.cashier);
    assert.equal(res.status, 400, `case ${i}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, "VALIDATION_ERROR", `case ${i}`);
  }
  // Non-object JSON body.
  const raw = await fetch(`${base}/api/tools/order_manual_create`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${tokens.cashier}`,
    },
    body: JSON.stringify(["not", "an", "object"]),
  });
  assert.equal(raw.status, 400);
});
