// PA Connector integration tests: real HTTP POST /pa/inbound + real
// Postgres (PGlite) with migrations incl. 0004 and forced RLS.
// Error/boundary cases are first-class: switch off, wrong secret, unknown
// app_id, stale timestamp, outside service area, sold-out item, slot full,
// duplicate pa_request_id, cancel outside window / capability off, plan
// gating, rate limit, Rule 7 (no cost/margin/supplier/history in any PA
// response), tenant isolation.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES, DEMO_PA_APP_ID } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { paSignature, resetPaRateLimits } from "../services/core-mcp/src/pa-connector.mjs";

process.env.ALLOW_DEV_AUTH = "1";
process.env.PA_DEMO_SECRET = "test-pa-secret-123";
process.env.PA_OTHER_SECRET = "test-other-pa-secret-456";
delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;

const APP = DEMO_PA_APP_ID;
const SECRET = process.env.PA_DEMO_SECRET;
let db, server, base, seed, other;
const paResponses = []; // every PA response body, for the Rule 7 scan

async function pa(body, { secret = SECRET, timestamp = null, sign = true } = {}) {
  const raw = JSON.stringify(body);
  const ts = timestamp ?? String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${base}/pa/inbound`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(sign ? {
        "x-pa-timestamp": ts,
        "x-pa-signature": `sha256=${paSignature(secret, ts, raw)}`,
      } : {}),
    },
    body: raw,
  });
  const parsed = await res.json();
  paResponses.push(parsed);
  return { status: res.status, body: parsed };
}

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
  return verify.body.data.token;
}

// Read-modify-write tenant_config sections (provisioning path, test only).
async function patchConfig(tenantId, patch) {
  await db.withAdmin(async (q) => {
    const rows = await q(
      "SELECT public_config, owner_config FROM restaurent.tenant_config WHERE tenant_id = $1",
      [tenantId]);
    const pub = rows[0].public_config;
    const own = rows[0].owner_config;
    patch(pub, own);
    await q(
      `UPDATE restaurent.tenant_config SET public_config = $2::jsonb,
         owner_config = $3::jsonb WHERE tenant_id = $1`,
      [tenantId, JSON.stringify(pub), JSON.stringify(own)]);
  });
}
const setPaEnabled = (tenantId, enabled) =>
  patchConfig(tenantId, (pub) => { pub.modules.pa_connector.enabled = enabled; });

const checkBody = (extra = {}) => ({
  app_id: APP, action: "check_availability", order_type: "delivery",
  address: { pincode: "524201" },
  items: [{ name: "Masala Dosa", qty: 2 }],
  ...extra,
});
const placeBody = (extra = {}) => ({
  app_id: APP, action: "place_order", pa_request_id: `req-${randomUUID()}`,
  order_type: "delivery",
  customer: { name: "PA Customer", phone: "9000000051" },
  address: { line1: "1 Demo Street", area: "Kavali", city: "Kavali", pincode: "524201" },
  items: [{ name: "Masala Dosa", qty: 1 }],
  ...extra,
});

before(async () => {
  db = await createDb({});
  await db.migrate();
  seed = await seedDemo(db); // PA connector OFF by default
  assert.equal(seed.paConnector.enabled, false);

  // Second tenant with PA enabled, for isolation checks.
  other = { tenantId: randomUUID(), branchId: randomUUID(), itemId: randomUUID() };
  await db.withAdmin(async (q) => {
    await q("INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES ($1,'other-pa-house','Other PA House (fictional)','demo')",
      [other.tenantId]);
    await q("INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,'Other Branch')",
      [other.branchId, other.tenantId]);
    await q(
      `INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config)
       VALUES ($1,$2::jsonb,'{}'::jsonb,$3::jsonb)`,
      [other.tenantId,
       JSON.stringify({
         name: "Other PA House (fictional)", currency: "INR",
         order_types: ["delivery", "takeaway"],
         payment_methods: ["cash_on_delivery", "pay_at_counter"],
         modules: { pa_connector: { enabled: true, capabilities: { cancel: true }, cancel_window_minutes: 10 } },
         gst: { enabled: true, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
         delivery: { flat_charge_paise: 2000, free_above_paise: null, service_pincodes: ["524202"], service_areas: [] },
         minimum_order_paise: 0, cancel_window_minutes: 10,
       }),
       JSON.stringify({
         plan: "demo",
         pa_connector: {
           app_id: "other-pa-app", secret_env: "PA_OTHER_SECRET",
           branch_id: other.branchId, service_pincodes: ["524202"],
           rate_limit_per_minute: 60,
         },
       })]);
    await q(
      `INSERT INTO restaurent.menu_item (id, tenant_id, name, category, is_veg, price_paise, gst_rate_bp, hsn_sac)
       VALUES ($1,$2,'Other Dosa','Dosas',true,10000,500,'9963')`,
      [other.itemId, other.tenantId]);
  });

  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await db.close();
});

test("switch OFF by default: clean rejection, no data; owner sees config, guest sees only the switch", async () => {
  const res = await pa(checkBody());
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "MODULE_DISABLED");
  assert.equal(JSON.stringify(res.body).includes("Masala"), false);
  assert.equal(JSON.stringify(res.body).includes("total_paise"), false);

  const ownerToken = await login(DEMO_PHONES.owner);
  const ownerCfg = await tool("get_tenant_config", {}, ownerToken);
  assert.equal(ownerCfg.body.data.public.modules.pa_connector.enabled, false);
  assert.equal(ownerCfg.body.data.owner.pa_connector.app_id, APP);
  assert.equal(ownerCfg.body.data.owner.pa_connector.secret_env, "PA_DEMO_SECRET");
  assert.equal(JSON.stringify(ownerCfg.body).includes(SECRET), false);

  const guestCfg = await tool("get_tenant_config", { tenantSlug: seed.tenantSlug });
  assert.equal(guestCfg.body.data.public.modules.pa_connector.enabled, false);
  assert.equal(guestCfg.body.data.owner, undefined);
  assert.equal(JSON.stringify(guestCfg.body).includes(APP), false);
});

test("auth boundary: unknown app_id, wrong secret, missing signature, stale timestamp", async () => {
  await setPaEnabled(seed.tenantId, true);
  try {
    const unknown = await pa(checkBody({ app_id: "no-such-app" }));
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.code, "PA_UNAUTHENTICATED");

    const wrong = await pa(checkBody(), { secret: "wrong-secret" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, "PA_UNAUTHENTICATED");
    // Unknown app and wrong secret are indistinguishable (no existence leak).
    assert.equal(unknown.body.error.message, wrong.body.error.message);

    const unsigned = await pa(checkBody(), { sign: false });
    assert.equal(unsigned.status, 401);

    const stale = await pa(checkBody(), {
      timestamp: String(Math.floor(Date.now() / 1000) - 3600),
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.body.error.code, "PA_TIMESTAMP_STALE");
    // Stale + WRONG secret must not leak existence: same generic 401 as
    // unknown app_id (signature is verified before staleness).
    const staleWrong = await pa(checkBody(), {
      secret: "wrong-secret",
      timestamp: String(Math.floor(Date.now() / 1000) - 3600),
    });
    assert.equal(staleWrong.status, 401);
    assert.equal(staleWrong.body.error.code, "PA_UNAUTHENTICATED");
    assert.equal(staleWrong.body.error.message, unknown.body.error.message);
    const staleUnknown = await pa(checkBody({ app_id: "no-such-app" }), {
      timestamp: String(Math.floor(Date.now() / 1000) - 3600),
    });
    assert.equal(staleUnknown.body.error.code, "PA_UNAUTHENTICATED");
    assert.equal(staleUnknown.body.error.message, unknown.body.error.message);
  } finally {
    await setPaEnabled(seed.tenantId, false);
  }
});

test("check_availability: available/partial/unavailable per item, server totals, read-only", async () => {
  await setPaEnabled(seed.tenantId, true);
  const before = await db.query("SELECT count(*)::int AS n FROM restaurent.orders");
  const res = await pa(checkBody({
    items: [
      { name: "Masala Dosa", qty: 2 },
      { name: "Chicken Biryani", variant_name: "No Such Variant", qty: 1 },
      { name: "Does Not Exist", qty: 1 },
    ],
  }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.availability, "partial");
  assert.deepEqual(d.items.map((i) => i.status), ["available", "partial", "unavailable"]);
  assert.equal(d.items[0].rate_paise, 12900);
  assert.equal(d.items[0].amount_paise, 25800);
  assert.equal(d.items[2].amount_paise, 0);
  assert.equal(d.subtotal_paise, 25800 + 24900);
  assert.equal(d.total_paise, d.subtotal_paise + d.delivery_paise);
  assert.equal(d.minimum_order_met, true);
  const afterCount = await db.query("SELECT count(*)::int AS n FROM restaurent.orders");
  assert.equal(afterCount[0].n, before[0].n); // read-only: no order written
});

test("sold-out item: unavailable in check, place_order refused, no order written", async () => {
  await db.withAdmin((q) => q(
    "UPDATE restaurent.menu_item SET is_available = false WHERE tenant_id = $1 AND name = 'Sweet Lassi'",
    [seed.tenantId]));
  try {
    const check = await pa(checkBody({ items: [{ name: "Sweet Lassi", qty: 1 }] }));
    assert.equal(check.body.data.availability, "unavailable");
    assert.equal(check.body.data.items[0].status, "unavailable");
    assert.equal(check.body.data.total_paise, 0);

    const placed = await pa(placeBody({ items: [{ name: "Sweet Lassi", qty: 1 }] }));
    assert.equal(placed.status, 409);
    assert.equal(placed.body.error.code, "OUT_OF_STOCK");
  } finally {
    await db.withAdmin((q) => q(
      "UPDATE restaurent.menu_item SET is_available = true WHERE tenant_id = $1 AND name = 'Sweet Lassi'",
      [seed.tenantId]));
  }
});

test("outside service area: check and place both refused on pincode", async () => {
  const check = await pa(checkBody({ address: { pincode: "500001" } }));
  assert.equal(check.status, 400);
  assert.equal(check.body.error.code, "OUTSIDE_SERVICE_AREA");

  const placed = await pa(placeBody({
    address: { line1: "Far Away", area: "Kavali", pincode: "500001" },
  }));
  assert.equal(placed.status, 400);
  assert.equal(placed.body.error.code, "OUTSIDE_SERVICE_AREA");
});

test("place_order enters the same pipeline: cashier queue/accept/KOT, audit source=pa, snapshots stored", async () => {
  const res = await pa(placeBody());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.status, "placed");
  assert.ok(d.app_order_id);
  assert.equal(d.total_paise, 12900 + 3000);
  assert.equal(d.idempotent_replay, false);

  const rows = await db.query(
    `SELECT channel, customer_name_snapshot, customer_phone_snapshot, delivery_address
       FROM restaurent.orders WHERE id = $1`, [d.app_order_id]);
  assert.equal(rows[0].channel, "pa");
  assert.equal(rows[0].customer_name_snapshot, "PA Customer");
  assert.equal(rows[0].customer_phone_snapshot, "+919000000051");
  assert.ok(rows[0].delivery_address.includes("524201"));

  const auditRows = await db.query(
    "SELECT actor_role, detail FROM restaurent.audit_log WHERE entity_id = $1 AND action = 'order.place'",
    [d.app_order_id]);
  assert.equal(auditRows[0].actor_role, "pa");
  assert.equal(auditRows[0].detail.source, "pa");

  // Cashier sees it in the normal queue and accepts; chef KOT then shows it.
  const cashier = await login(DEMO_PHONES.cashier);
  const queue = await tool("order_queue", {}, cashier);
  assert.ok(queue.body.data.orders.some((o) => o.orderId === d.app_order_id
    && o.channel === "pa"));
  const accepted = await tool("order_accept", { orderId: d.app_order_id }, cashier);
  assert.equal(accepted.body.data.state, "accepted");
  const chef = await login(DEMO_PHONES.chef);
  const kot = await tool("kot_list", {}, chef);
  assert.ok(kot.body.data.orders.some((o) => o.orderId === d.app_order_id));
  assert.equal(JSON.stringify(kot.body).includes("12900"), false); // KOT price-free

  const status = await pa({ app_id: APP, action: "order_status", app_order_id: d.app_order_id });
  assert.equal(status.body.data.status, "accepted");
  assert.equal(status.body.data.status_text, "Order accepted by the restaurant.");
});

test("duplicate pa_request_id = one order; same id with different payload conflicts", async () => {
  const body = placeBody({ order_type: "takeaway", address: undefined });
  const first = await pa(body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replay = await pa(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.app_order_id, first.body.data.app_order_id);
  assert.equal(replay.body.data.idempotent_replay, true);

  const count = await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE idempotency_key = $1",
    [body.pa_request_id]);
  assert.equal(count[0].n, 1);

  const conflict = await pa({ ...body, items: [{ name: "Idli Sambar (4 pc)", qty: 1 }] });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
});

test("scheduled takeaway: slot reserved atomically, next order gets SLOT_FULL", async () => {
  const slotId = randomUUID();
  const starts = new Date(Date.now() + 2 * 60 * 60_000);
  await db.withAdmin((q) => q(
    `INSERT INTO restaurent.slot (id, tenant_id, branch_id, starts_at, ends_at, capacity, cutoff_minutes)
     VALUES ($1,$2,$3,$4,$5,1,30)`,
    [slotId, seed.tenantId, seed.branchId, starts.toISOString(),
     new Date(starts.getTime() + 30 * 60_000).toISOString()]));

  const check = await pa(checkBody({
    order_type: "takeaway", address: undefined, slot_id: slotId,
  }));
  assert.equal(check.body.data.slot.status, "available");

  const first = await pa(placeBody({
    order_type: "takeaway", address: undefined, scheduled_for: starts.toISOString(),
  }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.status, "scheduled_pending_acceptance");
  assert.equal(first.body.data.scheduled_for, starts.toISOString());

  const second = await pa(placeBody({
    order_type: "takeaway", address: undefined, slot_id: slotId,
  }));
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "SLOT_FULL");

  const checkFull = await pa(checkBody({
    order_type: "takeaway", address: undefined, slot_id: slotId,
  }));
  assert.equal(checkFull.body.data.slot.status, "full");
});

test("cancel: inside window works; outside window and capability-off refused", async () => {
  const placed = await pa(placeBody({ order_type: "takeaway", address: undefined }));
  const cancelled = await pa({
    app_id: APP, action: "cancel", app_order_id: placed.body.data.app_order_id,
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.data.status, "cancelled");
  const again = await pa({
    app_id: APP, action: "cancel", app_order_id: placed.body.data.app_order_id,
  });
  assert.equal(again.body.data.idempotent_replay, true);

  // Outside window: backdate an ASAP order beyond cancel_window_minutes.
  const old = await pa(placeBody({ order_type: "takeaway", address: undefined }));
  await db.withAdmin((q) => q(
    "UPDATE restaurent.orders SET created_at = now() - interval '2 hours' WHERE id = $1",
    [old.body.data.app_order_id]));
  const late = await pa({
    app_id: APP, action: "cancel", app_order_id: old.body.data.app_order_id,
  });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, "PA_CANCEL_WINDOW_CLOSED");

  // Capability not declared -> cancel refused even inside the window.
  await patchConfig(seed.tenantId, (pub) => {
    pub.modules.pa_connector.capabilities.cancel = false;
  });
  try {
    const fresh = await pa(placeBody({ order_type: "takeaway", address: undefined }));
    const refused = await pa({
      app_id: APP, action: "cancel", app_order_id: fresh.body.data.app_order_id,
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, "PA_CANCEL_NOT_SUPPORTED");
  } finally {
    await patchConfig(seed.tenantId, (pub) => {
      pub.modules.pa_connector.capabilities.cancel = true;
    });
  }
});

test("plan gating: addons configured without pa_connector refuses; with it, works", async () => {
  await patchConfig(seed.tenantId, (_pub, own) => { own.plan_addons = ["inventory"]; });
  try {
    const refused = await pa(checkBody());
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, "PA_PLAN_NOT_INCLUDED");
  } finally {
    await patchConfig(seed.tenantId, (_pub, own) => { delete own.plan_addons; });
  }
  const okRes = await pa(checkBody());
  assert.equal(okRes.status, 200);
});

test("rate limit: per-app fixed window, 429 past the configured limit", async () => {
  await patchConfig(seed.tenantId, (_pub, own) => {
    own.pa_connector.rate_limit_per_minute = 3;
  });
  resetPaRateLimits();
  try {
    for (let i = 0; i < 3; i++) {
      const res = await pa(checkBody());
      assert.equal(res.status, 200, `request ${i + 1}`);
    }
    const limited = await pa(checkBody());
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, "RATE_LIMITED");
  } finally {
    await patchConfig(seed.tenantId, (_pub, own) => {
      own.pa_connector.rate_limit_per_minute = 60;
    });
    resetPaRateLimits();
  }
});

test("tenant isolation: other tenant's item/order invisible; PA cannot see web-channel orders", async () => {
  // Demo app asking for the other tenant's item id: unavailable, no name leak.
  const cross = await pa(checkBody({ items: [{ item_id: other.itemId, qty: 1 }] }));
  assert.equal(cross.body.data.items[0].status, "unavailable");
  assert.equal(JSON.stringify(cross.body).includes("Other Dosa"), false);

  // Other app cannot read a demo PA order.
  const placed = await pa(placeBody({ order_type: "takeaway", address: undefined }));
  const crossStatus = await pa(
    { app_id: "other-pa-app", action: "order_status", app_order_id: placed.body.data.app_order_id },
    { secret: process.env.PA_OTHER_SECRET });
  assert.equal(crossStatus.status, 404);

  // Other app places into its own tenant only.
  const otherPlaced = await pa({
    app_id: "other-pa-app", action: "place_order", pa_request_id: `other-${randomUUID()}`,
    order_type: "takeaway",
    customer: { name: "Other Customer", phone: "9000000061" },
    items: [{ name: "Other Dosa", qty: 1 }],
  }, { secret: process.env.PA_OTHER_SECRET });
  assert.equal(otherPlaced.status, 200, JSON.stringify(otherPlaced.body));
  const rows = await db.query("SELECT tenant_id, channel FROM restaurent.orders WHERE id = $1",
    [otherPlaced.body.data.app_order_id]);
  assert.equal(rows[0].tenant_id, other.tenantId);
  assert.equal(rows[0].channel, "pa");

  // A web-channel order in the same tenant is invisible to PA status/cancel.
  const customer = await login(DEMO_PHONES.customer);
  const menu = await tool("menu_browse", { tenantSlug: seed.tenantSlug });
  const dosa = menu.body.data.items.find((i) => i.name === "Masala Dosa");
  const webOrder = await tool("order_place", {
    orderType: "takeaway", paymentMethod: "pay_at_counter",
    lines: [{ itemId: dosa.id, qty: 1 }], idempotencyKey: randomUUID(),
  }, customer);
  assert.equal(webOrder.body.ok, true, JSON.stringify(webOrder.body));
  const paView = await pa({
    app_id: APP, action: "order_status", app_order_id: webOrder.body.data.orderId,
  });
  assert.equal(paView.status, 404);
  const paCancel = await pa({
    app_id: APP, action: "cancel", app_order_id: webOrder.body.data.orderId,
  });
  assert.equal(paCancel.status, 404);
});

test("Rule 7: no bought price/margin/cost/supplier/history in any PA response; item_cost RLS-denied for pa", async () => {
  const bannedKey = /bought|margin|cost|supplier|history/i;
  const walk = (node) => {
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        assert.equal(bannedKey.test(k), false, `banned key in PA response: ${k}`);
        walk(v);
      }
    }
  };
  assert.ok(paResponses.length >= 20);
  for (const body of paResponses) walk(body);
  // Seeded bought prices (5500 Masala Dosa, 11000 Chicken Biryani) never
  // appear as values in PA payloads either.
  const text = JSON.stringify(paResponses);
  assert.equal(text.includes('"rate_paise":5500'), false);
  assert.equal(text.includes("11000"), false);

  // Direct RLS: role 'pa' reads zero item_cost rows in its own tenant.
  const costs = await db.withClaims(
    { tenantId: seed.tenantId, branchId: seed.branchId, role: "pa" },
    (q) => q("SELECT * FROM restaurent.item_cost"));
  assert.equal(costs.length, 0);
  // And zero customer rows (no history probing surface).
  const customers = await db.withClaims(
    { tenantId: seed.tenantId, branchId: seed.branchId, role: "pa" },
    (q) => q("SELECT * FROM restaurent.customer"));
  assert.equal(customers.length, 0);
});

test("capabilities enforced: delivery/takeaway/scheduled false refuses check + place", async () => {
  const setCaps = (caps) => patchConfig(seed.tenantId, (pub) => {
    pub.modules.pa_connector.capabilities = {
      cancel: true, scheduled_orders: true, delivery: true,
      takeaway: true, ...caps,
    };
  });
  try {
    await setCaps({ delivery: false });
    const check = await pa(checkBody());
    assert.equal(check.status, 403);
    assert.equal(check.body.error.code, "PA_CAPABILITY_NOT_SUPPORTED");
    const placed = await pa(placeBody());
    assert.equal(placed.status, 403);
    assert.equal(placed.body.error.code, "PA_CAPABILITY_NOT_SUPPORTED");
    const takeaway = await pa(checkBody({
      order_type: "takeaway", address: undefined,
    }));
    assert.equal(takeaway.status, 200, JSON.stringify(takeaway.body));

    await setCaps({ takeaway: false });
    const takeawayCheck = await pa(checkBody({
      order_type: "takeaway", address: undefined,
    }));
    assert.equal(takeawayCheck.status, 403);
    assert.equal(takeawayCheck.body.error.code, "PA_CAPABILITY_NOT_SUPPORTED");

    await setCaps({ scheduled_orders: false });
    const slotId = randomUUID();
    const starts = new Date(Date.now() + 4 * 60 * 60_000);
    await db.withAdmin((q) => q(
      `INSERT INTO restaurent.slot (id, tenant_id, branch_id, starts_at, ends_at, capacity, cutoff_minutes)
       VALUES ($1,$2,$3,$4,$5,5,30)`,
      [slotId, seed.tenantId, seed.branchId, starts.toISOString(),
       new Date(starts.getTime() + 30 * 60_000).toISOString()]));
    const scheduledCheck = await pa(checkBody({
      order_type: "takeaway", address: undefined, slot_id: slotId,
    }));
    assert.equal(scheduledCheck.status, 403);
    assert.equal(scheduledCheck.body.error.code, "PA_CAPABILITY_NOT_SUPPORTED");
    const scheduledPlace = await pa(placeBody({
      order_type: "takeaway", address: undefined, slot_id: slotId,
    }));
    assert.equal(scheduledPlace.status, 403);
    const asap = await pa(checkBody({
      order_type: "takeaway", address: undefined,
    }));
    assert.equal(asap.status, 200);
  } finally {
    await setCaps({});
  }
});

test("invalid config after HMAC: empty service area and invalid branch_id fail, no fallback", async () => {
  const ordersBefore = (await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE channel = 'pa'"))[0].n;
  // Explicit empty service_pincodes = invalid config even though the
  // delivery config still lists 524201 (no silent fallback).
  await patchConfig(seed.tenantId, (_pub, own) => {
    own.pa_connector.service_pincodes = [];
  });
  try {
    const res = await pa(checkBody());
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "PA_INVALID_CONFIG");
  } finally {
    await patchConfig(seed.tenantId, (_pub, own) => {
      own.pa_connector.service_pincodes = ["524201"];
    });
  }
  // Configured branch_id that does not exist: hard config error, never
  // silently routed to the first active branch.
  await patchConfig(seed.tenantId, (_pub, own) => {
    own.pa_connector.branch_id = randomUUID();
  });
  try {
    const res = await pa(placeBody({ order_type: "takeaway", address: undefined }));
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, "PA_INVALID_CONFIG");
  } finally {
    await patchConfig(seed.tenantId, (_pub, own) => {
      own.pa_connector.branch_id = seed.branchId;
    });
  }
  const ordersAfter = (await db.query(
    "SELECT count(*)::int AS n FROM restaurent.orders WHERE channel = 'pa'"))[0].n;
  assert.equal(ordersAfter, ordersBefore);
  const okRes = await pa(checkBody());
  assert.equal(okRes.status, 200);
});

test("secret config error pre-auth is indistinguishable from unknown app_id", async () => {
  await patchConfig(seed.tenantId, (_pub, own) => {
    own.pa_connector.secret_env = "PA_MISSING_SECRET_XYZ";
  });
  try {
    const res = await pa(checkBody());
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "PA_UNAUTHENTICATED");
    assert.equal(res.body.error.message, "PA authentication failed");
    assert.equal(JSON.stringify(res.body).includes("PA_MISSING"), false);
  } finally {
    await patchConfig(seed.tenantId, (_pub, own) => {
      own.pa_connector.secret_env = "PA_DEMO_SECRET";
    });
  }
});

test("audit: PA check/status/refusals are audit-logged with outcome + code", async () => {
  const check = await pa(checkBody());
  assert.equal(check.status, 200);
  const placed = await pa(placeBody({ order_type: "takeaway", address: undefined }));
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const status = await pa({
    app_id: APP, action: "order_status",
    app_order_id: placed.body.data.app_order_id,
  });
  assert.equal(status.status, 200);
  const refused = await pa(checkBody({ address: { pincode: "500001" } }));
  assert.equal(refused.status, 400);

  const rows = await db.query(
    `SELECT action, entity_id, detail FROM restaurent.audit_log
      WHERE tenant_id = $1 AND action LIKE 'pa.%'
      ORDER BY created_at`, [seed.tenantId]);
  const byAction = (action, outcome) => rows.filter((r) =>
    r.action === action && r.detail.outcome === outcome);
  assert.ok(byAction("pa.check_availability", "accepted").length >= 1);
  assert.ok(byAction("pa.order_status", "accepted").some(
    (r) => r.entity_id === placed.body.data.app_order_id));
  assert.ok(byAction("pa.place_order", "accepted").some(
    (r) => r.entity_id === placed.body.data.app_order_id));
  assert.ok(byAction("pa.check_availability", "refused").some(
    (r) => r.detail.code === "OUTSIDE_SERVICE_AREA"));
  // No secret/customer/prices in PA audit detail.
  const text = JSON.stringify(rows.map((r) => r.detail));
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes("PA Customer"), false);
  assert.equal(/bought|margin|supplier/i.test(text), false);
});

test("app_id uniqueness: unique index rejects duplicate; duplicate resolve refuses hard", async () => {
  const dupTenant = randomUUID();
  const insertDup = () => db.withAdmin(async (q) => {
    await q(
      "INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES ($1,'dup-pa-house','Dup PA House (fictional)','demo')",
      [dupTenant]);
    await q(
      `INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config)
       VALUES ($1,'{}'::jsonb,'{}'::jsonb,$2::jsonb)`,
      [dupTenant, JSON.stringify({
        pa_connector: { app_id: APP, secret_env: "PA_DEMO_SECRET" },
      })]);
  });
  await assert.rejects(insertDup, /unique|duplicate/i);
  await db.withAdmin((q) => q(
    "DELETE FROM restaurent.tenant WHERE id = $1", [dupTenant]));

  // Legacy duplicate (index dropped): resolve must refuse, never pick a
  // tenant. Pre-auth refusal is the generic 401 (no existence leak).
  await db.withAdmin((q) => q(
    "DROP INDEX IF EXISTS restaurent.tenant_config_pa_app_id_uidx"));
  try {
    await insertDup();
    const res = await pa(checkBody());
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "PA_UNAUTHENTICATED");
  } finally {
    await db.withAdmin(async (q) => {
      await q("DELETE FROM restaurent.tenant WHERE id = $1", [dupTenant]);
      await q(
        `CREATE UNIQUE INDEX tenant_config_pa_app_id_uidx
           ON restaurent.tenant_config ((owner_config->'pa_connector'->>'app_id'))
           WHERE owner_config->'pa_connector'->>'app_id' IS NOT NULL
             AND owner_config->'pa_connector'->>'app_id' <> ''`);
    });
  }
  const okRes = await pa(checkBody());
  assert.equal(okRes.status, 200);
});

test("malformed PA payloads are 400, never 500", async () => {
  const cases = [
    checkBody({ items: [null] }),
    checkBody({ items: "Masala Dosa" }),
    checkBody({ items: [{ name: "Masala Dosa", qty: "2" }] }),
    checkBody({ items: [{ name: "Masala Dosa", qty: 1, addon_ids: "x" }] }),
    checkBody({ items: [{ name: 42, qty: 1 }] }),
    checkBody({ order_type: 5 }),
    checkBody({ address: "1 Demo Street" }),
    checkBody({ slot_id: 123 }),
    checkBody({ scheduled_for: 12345 }),
    placeBody({ customer: "PA Customer" }),
    placeBody({ customer: { name: 42, phone: "9000000051" } }),
    placeBody({ payment_method: "online_now" }),
    { app_id: APP, action: "order_status", app_order_id: 123 },
    { app_id: APP, action: "cancel", app_order_id: "not-a-uuid" },
    { app_id: APP, action: "explode" },
  ];
  for (const [i, body] of cases.entries()) {
    const res = await pa(body);
    assert.equal(res.status, 400, `case ${i}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, "VALIDATION_ERROR", `case ${i}`);
  }
  // Non-object JSON body (signed correctly over the raw bytes).
  const raw = JSON.stringify(["not", "an", "object"]);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${base}/pa/inbound`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pa-timestamp": ts,
      "x-pa-signature": `sha256=${paSignature(SECRET, ts, raw)}`,
    },
    body: raw,
  });
  assert.equal(res.status, 400);
});
