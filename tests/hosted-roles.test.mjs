// Hosted-style privileges on a real Postgres: migrations run as a
// NON-superuser owner (what Supabase gives you), and Core serves requests
// through a plain restaurent_core login. PGlite cannot show either, because its
// only user is a superuser.
//
// Needs a disposable server: TEST_PG_SUPERUSER_URL=postgres://postgres:...
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo } from "../services/core-mcp/src/seed.mjs";
import { actorFromToken, dispatchTool, otpRequest, otpVerify } from "../services/core-mcp/src/tools.mjs";
import { verifyToken } from "../services/core-mcp/src/auth.mjs";
import { channelCall, channelSecret, signChannelCall } from "../services/core-mcp/src/chat.mjs";

const admin = process.env.TEST_PG_SUPERUSER_URL;

test("migrate as a non-superuser owner, serve as restaurent_core", { skip: !admin }, async () => {
  process.env.ALLOW_DEV_AUTH = "1";
  const name = `hosted_${randomUUID().slice(0, 8)}`;
  const as = (user, database) => {
    const url = new URL(admin);
    url.username = user; url.password = "test-only"; url.pathname = `/${database}`;
    return url.href;
  };
  const root = await createDb({ databaseUrl: admin });
  let owner, core;
  try {
    for (const role of ["anon", "authenticated"]) {
      if (!(await root.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).length) {
        await root.exec(`CREATE ROLE ${role} NOLOGIN`);
      }
    }
    await root.exec(`CREATE ROLE ${name} LOGIN CREATEROLE BYPASSRLS PASSWORD 'test-only'`);
    // Roles are shared by the whole server; if an earlier run made these,
    // let the new owner manage them as it would its own.
    for (const role of ["restaurent_core", "restaurent_definer"]) {
      if ((await root.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).length) {
        await root.exec(`GRANT ${role} TO ${name} WITH ADMIN OPTION`);
      }
    }
    await root.exec(`CREATE DATABASE ${name} OWNER ${name}`);

    owner = await createDb({ databaseUrl: as(name, name) });
    const { applied } = await owner.migrate();
    assert.ok(applied.includes("0008_login_by_email.sql"));
    const seed = await seedDemo(owner);

    await root.exec("ALTER ROLE restaurent_core LOGIN PASSWORD 'test-only'");
    core = await createDb({ databaseUrl: as("restaurent_core", name) });
    const session = async (phone) => {
      const who = { phone, tenantSlug: seed.tenantSlug };
      const { devOtp } = await otpRequest(core, who);
      return actorFromToken(verifyToken((await otpVerify(core, { ...who, code: devOtp })).token));
    };
    const customer = await session(seed.phones.customer);
    const cashier = await session(seed.phones.cashier);
    const { items } = await dispatchTool(core, customer, "menu_browse");
    const place = () => dispatchTool(core, customer, "order_place", {
      orderType: "takeaway", paymentMethod: "pay_at_counter",
      lines: [{ itemId: items[0].id, qty: 1 }],
    });
    // Accept at the same time: every invoice number is used exactly once.
    const orders = await Promise.all(Array.from({ length: 8 }, place));
    const accepted = await Promise.all(orders.map((o) =>
      dispatchTool(core, cashier, "order_accept", { orderId: o.orderId })));
    assert.deepEqual(accepted.map((o) => Number(o.invoice.number.slice(-6))).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8]);
    // Chat with the same login: message in, agreed order, update out.
    const channel = async (action, input) => {
      const rawBody = JSON.stringify(input), at = Math.floor(Date.now() / 1000);
      return channelCall(core, { action, rawBody, headers: { "x-chat-timestamp": String(at),
        "x-chat-signature": signChannelCall(channelSecret(), at, action, rawBody) } });
    };
    const says = async (text) => actorFromToken(verifyToken((await channel("inbound", { channel: "whatsapp", endpoint: "e",
      externalId: "p", messageId: randomUUID(), phone: "+919000000301", text })).token));
    const { confirmationId } = await dispatchTool(core, await says("order"), "order_place",
      { orderType: "takeaway", lines: [{ itemId: items[0].id, qty: 1 }] });
    const { result } = await dispatchTool(core, await says("yes"), "confirm_action", { confirmationId, accept: true });
    await dispatchTool(core, cashier, "order_accept", { orderId: result.orderId });
    const { messages } = await channel("outbox", { channels: ["whatsapp"] });
    assert.deepEqual(messages.map((m) => m.template), ["order_accepted"]);
    assert.equal((await channel("sent", { id: messages[0].id, providerId: "x" })).state, "sent");
    const chef = await session(seed.phones.chef);
    assert.ok((await dispatchTool(core, chef, "kitchen_menu")).items.length > 5);
    // Without claims the login sees nothing.
    assert.equal((await core.query("SELECT count(*)::int AS n FROM restaurent.orders"))[0].n, 0);
  } finally {
    await core?.close();
    await owner?.close();
    // No FORCE: Postgres waits up to 5 s for the closing connections, while
    // FORCE cuts them and the cut surfaces as an error after the test.
    await root.exec(`DROP DATABASE IF EXISTS ${name}`);
    await root.exec("ALTER ROLE restaurent_core NOLOGIN PASSWORD NULL");
    await root.close();
  }
});
