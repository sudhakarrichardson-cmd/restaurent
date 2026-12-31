// A Core server on its own fresh database, with everyone signed in.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDb } from "../../services/core-mcp/src/db.mjs";
import { DEMO_PHONES, seedDemo } from "../../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../../services/core-mcp/src/server.mjs";

export async function startCore() {
  process.env.ALLOW_DEV_AUTH = "1";
  const db = await createDb({});
  if (db.kind === "pglite" || process.env.RUN_MIGRATIONS === "1") await db.migrate();
  const seed = await seedDemo(db, { force: true });
  const server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, token) => {
    const res = await fetch(`${base}${path}`, { method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  const tokens = {};
  const login = async (phone) => {
    const asked = await call("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
    return (await call("/api/auth/otp/verify",
      { phone, tenantSlug: seed.tenantSlug, code: asked.body.data.devOtp })).body.data.token;
  };
  for (const [name, phone] of Object.entries(DEMO_PHONES)) {
    if (!name.startsWith("activation") && !name.startsWith("invite")) tokens[name] = await login(phone);
  }
  const tool = (name, input, who) => call(`/api/tools/${name}`, input, who && (tokens[who] ?? who));
  const ok = async (name, input, who) => {
    const res = await tool(name, input, who);
    assert.equal(res.body.ok, true, `${name}: ${JSON.stringify(res.body)}`);
    return res.body.data;
  };
  const refused = async (name, input, who, code) => {
    const res = await tool(name, input, who);
    assert.equal(res.body.error?.code, code, `${name}: ${JSON.stringify(res.body)}`);
    return res.body.error;
  };
  const setConfig = async (changes) => ok("config_update",
    { expectedVersion: (await ok("get_tenant_config", {}, "owner")).configVersion, changes }, "owner");
  const menu = (await ok("menu_browse", { tenantSlug: seed.tenantSlug })).items;
  const dish = (name) => menu.find((i) => i.name === name);
  const order = (name, qty = 1, extra = {}) => ({ orderType: "takeaway", paymentMethod: "pay_at_counter",
    lines: [{ itemId: dish(name).id, qty }], idempotencyKey: randomUUID(), ...extra });
  return { db, seed, base, call, tool, ok, refused, setConfig, tokens, login, dish, order,
    sql: (text, params) => db.withAdmin((q) => q(text, params)),
    async close() { server.close(); await db.close(); } };
}
