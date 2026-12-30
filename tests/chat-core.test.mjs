// Chat in Core: the signed channel API, who may use which tool, and the rule
// that nothing changes until the person has agreed in a later message.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { channelSecret, signChannelCall } from "../services/core-mcp/src/chat.mjs";

process.env.ALLOW_DEV_AUTH = "1";
delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;

let db, server, base, seed;
before(async () => {
  db = await createDb();
  await db.migrate();
  seed = await seedDemo(db);
  server = createCoreServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); server.closeAllConnections(); await db.close(); });

async function channel(action, input, { secret = channelSecret(), at = Math.floor(Date.now() / 1000) } = {}) {
  const raw = JSON.stringify(input);
  const res = await fetch(`${base}/channel/${action}`, { method: "POST", body: raw,
    headers: { "x-chat-timestamp": String(at), "x-chat-signature": signChannelCall(secret, at, action, raw) } });
  return { status: res.status, body: await res.json() };
}
/** One incoming message; returns what the gateway gets. */
async function says(phone, text, extra = {}) {
  const res = await channel("inbound", { channel: "whatsapp", endpoint: "shared",
    externalId: phone, messageId: randomUUID(), phone, text, ...extra });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
}
async function tool(token, name, input = {}) {
  const res = await fetch(`${base}/api/tools/${name}`, { method: "POST", body: JSON.stringify(input),
    headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, ...(await res.json()) };
}
async function mcp(token) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const webLogin = async (phone) => {
  const post = async (path, body) => (await (await fetch(`${base}${path}`,
    { method: "POST", body: JSON.stringify(body) })).json()).data;
  const { devOtp } = await post("/api/auth/otp/request", { phone, tenantSlug: seed.tenantSlug });
  return (await post("/api/auth/otp/verify", { phone, tenantSlug: seed.tenantSlug, code: devOtp })).token;
};
const item = async (token, name) => (await tool(token, "menu_browse")).data.items.find((i) => i.name.startsWith(name));

test("the channel API refuses a wrong secret, an old call and a changed body", async () => {
  const input = { channel: "whatsapp", endpoint: "e", externalId: "x", messageId: "m" };
  assert.equal((await channel("inbound", input, { secret: "wrong" })).status, 401);
  assert.equal((await channel("inbound", input, { at: 1000 })).status, 401);
  const at = Math.floor(Date.now() / 1000);
  const res = await fetch(`${base}/channel/inbound`, { method: "POST", body: JSON.stringify({ ...input, phone: DEMO_PHONES.owner }),
    headers: { "x-chat-timestamp": String(at),
      "x-chat-signature": signChannelCall(channelSecret(), at, "inbound", JSON.stringify(input)) } });
  assert.equal(res.status, 401);
});

test("a phone number decides the role; the same message twice is ignored", async () => {
  assert.equal((await says(DEMO_PHONES.owner, "hi")).role, "owner");
  assert.equal((await says(DEMO_PHONES.chef, "hi")).role, "chef");
  const messageId = randomUUID();
  const first = await says("+919000000301", "hello", { messageId, name: "New Person" });
  assert.equal(first.role, "customer");
  assert.equal(first.tenantSlug, seed.tenantSlug);
  assert.deepEqual(await says("+919000000301", "hello", { messageId }), { duplicate: true });
  const guest = await says(null, "hello", { externalId: "no-number", phone: undefined });
  assert.equal(guest.role, "guest");
  assert.equal((await tool(guest.token, "order_history")).status, 403);
});

test("MCP offers each role only its own tools, and never the confirmation", async () => {
  const names = async (phone) => {
    const client = await mcp((await says(phone, "hi")).token);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name);
  };
  const [customer, chef, cashier, owner] = [await names(DEMO_PHONES.customer), await names(DEMO_PHONES.chef),
    await names(DEMO_PHONES.cashier), await names(DEMO_PHONES.owner)];
  assert.ok(customer.includes("order_place") && !customer.includes("daily_sales"));
  assert.ok(chef.includes("kot_list") && !chef.includes("menu_browse"));
  assert.ok(!cashier.includes("daily_sales") && !cashier.includes("menu_item_update"));
  assert.ok(owner.includes("daily_sales") && owner.includes("menu_item_update"));
  for (const list of [customer, chef, cashier, owner]) {
    for (const never of ["confirm_action", "create_staff_invite", "staff_update", "branch_tax_set",
      "audit_list", "payment_record", "redeem_activation_code"]) assert.ok(!list.includes(never), never);
  }
  const { token } = await says(DEMO_PHONES.customer, "hi");
  const client = await mcp(token);
  const denied = await client.callTool({ name: "confirm_action", arguments: {} });
  assert.equal(denied.isError, true);
  await client.close();
  // Not in a chat's reach through the other door either.
  assert.equal((await tool(token, "staff_list")).status, 403);
  // An ordinary login token does not open MCP.
  const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}",
    headers: { authorization: `Bearer ${await webLogin(DEMO_PHONES.owner)}` } });
  assert.equal(res.status, 401);
});

test("an order is placed only after a later yes, once, at the shown total", async () => {
  const phone = "+919000000302";
  const ask = await says(phone, "2 masala dosa", { name: "Order Person" });
  const dosa = await item(ask.token, "Masala Dosa");
  const cart = { orderType: "takeaway", lines: [{ itemId: dosa.id, variantId: dosa.variants.find((v) => v.name === "Regular").id, qty: 2 }] };
  const proposal = (await tool(ask.token, "order_place", cart)).data;
  assert.equal(proposal.needsConfirmation, true);
  assert.equal(proposal.summary.totalPaise, 25800);
  const history = async (t) => (await tool(t, "order_history")).data.orders;
  assert.equal((await history(ask.token)).length, 0);
  const confirm = (t, extra = {}) => tool(t, "confirm_action",
    { confirmationId: proposal.confirmationId, accept: true, ...extra });
  // The agent cannot agree for the person: same message, or another text.
  assert.equal((await confirm(ask.token)).error.code, "CONFIRMATION_REQUIRED");
  const other = await says(phone, "yes but add a coffee");
  assert.equal((await confirm(other.token)).error.code, "CONFIRMATION_REQUIRED");
  // Nor can another person.
  const stranger = await says("+919000000303", "yes");
  assert.equal((await confirm(stranger.token)).status, 404);
  const yes = await says(phone, "అవును");
  const placed = await confirm(yes.token);
  assert.equal(placed.data.result.totalPaise, 25800, JSON.stringify(placed));
  assert.equal(placed.data.result.channel, "whatsapp");
  assert.equal(placed.data.result.customerName, "Order Person");
  assert.equal((await confirm(yes.token)).status, 409);
  assert.equal((await history(yes.token)).length, 1);
});

test("a button counts only for its own question; a new question closes the old one", async () => {
  const phone = "+919000000304";
  const ask = await says(phone, "coffee");
  const coffee = await item(ask.token, "Filter Coffee");
  const propose = async (qty) => (await tool(ask.token, "order_place",
    { orderType: "takeaway", lines: [{ itemId: coffee.id, qty }] })).data.confirmationId;
  const [old, current] = [await propose(3), await propose(4)];
  const press = await says(phone, null, { text: undefined, buttonId: `yes:${old}` });
  const go = (confirmationId) => tool(press.token, "confirm_action", { confirmationId, accept: true });
  assert.equal((await go(old)).status, 409);
  assert.equal((await go(current)).error.code, "CONFIRMATION_REQUIRED");
});

test("owner price change: before and after, refused if the price moved meanwhile", async () => {
  const ask = await says(DEMO_PHONES.owner, "change price");
  const naan = await item(ask.token, "Butter Naan");
  const p = (await tool(ask.token, "menu_item_update", { itemId: naan.id, pricePaise: 8500 })).data;
  assert.deepEqual(p.summary, { item: naan.name, changes: [{ field: "price", size: null, before: 7900, after: 8500 }] });
  assert.equal((await item(ask.token, "Butter Naan")).pricePaise, 7900);
  await tool(await webLogin(DEMO_PHONES.owner), "menu_item_update", { itemId: naan.id, pricePaise: 8000 });
  let yes = await says(DEMO_PHONES.owner, "yes");
  assert.equal((await tool(yes.token, "confirm_action", { confirmationId: p.confirmationId, accept: true })).error.code, "STATE_CONFLICT");
  const again = (await tool(yes.token, "menu_item_update", { itemId: naan.id, pricePaise: 8500 })).data;
  yes = await says(DEMO_PHONES.owner, "సరే");
  assert.equal((await tool(yes.token, "confirm_action", { confirmationId: again.confirmationId, accept: true })).ok, true);
  assert.equal((await item(yes.token, "Butter Naan")).pricePaise, 8500);
  assert.equal((await tool(ask.token, "menu_item_update", { itemId: naan.id, pricePaise: 1, boughtPricePaise: 1 })).status, 400);
  const cashier = await says(DEMO_PHONES.cashier, "change price");
  assert.equal((await tool(cashier.token, "menu_item_update", { itemId: naan.id, pricePaise: 1 })).status, 403);
});

test("chef marks a dish sold out without ever seeing a price", async () => {
  const ask = await says(DEMO_PHONES.chef, "sold out");
  const { items } = (await tool(ask.token, "kitchen_menu")).data;
  assert.ok(!JSON.stringify(items).includes("rice\":") && items.every((i) => !("pricePaise" in i)));
  const lassi = items.find((i) => i.name === "Sweet Lassi");
  const p = (await tool(ask.token, "menu_item_availability_set", { itemId: lassi.id, isAvailable: false })).data;
  const yes = await says(DEMO_PHONES.chef, "avunu");
  assert.equal((await tool(yes.token, "confirm_action", { confirmationId: p.confirmationId, accept: true })).ok, true);
});

test("handover alerts staff, silences the assistant, and staff can answer and hand back", async () => {
  await says(DEMO_PHONES.cashier, "hi");
  const phone = "+919000000305";
  const ask = await says(phone, "I want a person", { name: "Upset Person" });
  assert.equal((await tool(ask.token, "handover_request", { reason: "cold food" })).ok, true);
  assert.equal((await says(phone, "hello?")).mode, "human");
  const cashier = await webLogin(DEMO_PHONES.cashier);
  const chat = (await tool(cashier, "chat_list")).data.chats.find((c) => c.name === "Upset Person");
  assert.equal(chat.reason, "cold food");
  assert.equal((await tool(cashier, "chat_reply", { chatId: chat.id, text: "Sorry! We will call you." })).ok, true);
  const { messages } = (await channel("outbox", { channels: ["whatsapp"], limit: 50 })).body.data;
  const to = (p) => messages.filter((m) => m.externalId === p).map((m) => m.text);
  assert.ok(to(DEMO_PHONES.cashier).some((t) => t.includes("Upset Person") && t.includes("cold food")));
  assert.deepEqual(to(phone), ["Sorry! We will call you."]);
  assert.equal((await tool(cashier, "chat_mode", { chatId: chat.id, mode: "agent" })).ok, true);
  assert.equal((await says(phone, "thanks")).mode, "agent");
  // Chef and customers cannot read chats; staff cannot read the owner's own.
  assert.equal((await tool(await webLogin(DEMO_PHONES.chef), "chat_list")).status, 403);
  assert.ok((await tool(cashier, "chat_list")).data.chats.every((c) => c.name !== "owner" && c.id !== undefined));
  const owner = await says(DEMO_PHONES.owner, "secret sales question");
  assert.equal((await tool(cashier, "chat_messages", { chatId: owner.conversationId })).status, 404);
});

test("outbox: claimed once, retried after a failure, order updates reach the chat", async () => {
  const phone = "+919000000306";
  const ask = await says(phone, "dosa");
  const vada = await item(ask.token, "Medu Vada");
  const p = (await tool(ask.token, "order_place", { orderType: "takeaway", lines: [{ itemId: vada.id, qty: 2 }] })).data;
  const yes = await says(phone, "ok");
  const order = (await tool(yes.token, "confirm_action", { confirmationId: p.confirmationId, accept: true })).data.result;
  await tool(await webLogin(DEMO_PHONES.cashier), "order_accept", { orderId: order.orderId });
  const claim = async () => (await channel("outbox", { channels: ["whatsapp"], limit: 50 })).body.data.messages
    .filter((m) => m.externalId === phone);
  const [m, ...rest] = await claim();
  assert.equal(rest.length, 0);
  assert.equal(m.template, "order_accepted");
  assert.match(m.text, new RegExp(`#${order.orderNumber}`));
  assert.equal(m.windowOpen, true);
  assert.equal((await claim()).length, 0);
  assert.equal((await channel("sent", { id: m.id, error: "timeout", retry: true })).body.data.state, "queued");
  await db.withAdmin((q) => q("UPDATE restaurent.chat_message SET retry_at = now() WHERE id = $1", [m.id]));
  assert.equal((await claim()).length, 1);
  assert.equal((await channel("sent", { id: m.id, providerId: "wamid.1" })).body.data.state, "sent");
});

test("a second restaurant: shared number asks which one, own number never does", async () => {
  const other = randomUUID();
  await db.withAdmin(async (q) => {
    await q("INSERT INTO restaurent.tenant (id, slug, display_name, status) VALUES ($1,'second-place','Second Place','active')", [other]);
    await q("INSERT INTO restaurent.branch (id, tenant_id, name) VALUES ($1,$2,'Main')", [randomUUID(), other]);
    await q(`INSERT INTO restaurent.tenant_config (tenant_id, public_config, staff_config, owner_config)
             VALUES ($1,'{"name":"Second Place","modules":{"chat_ordering":true}}','{}','{}')`, [other]);
  });
  const phone = "+919000000307";
  const asked = await says(phone, "hi");
  assert.deepEqual(asked.restaurants.map((r) => r.slug).sort(), [seed.tenantSlug, "second-place"].sort());
  assert.equal((await says(phone, null, { text: undefined, buttonId: "restaurant:second-place" })).tenantSlug, "second-place");
  assert.equal((await says(phone, "hi")).tenantSlug, "second-place");
  const changed = await says(phone, null, { text: undefined, buttonId: "restaurant_change" });
  assert.equal(changed.restaurants.length, 2);
  // The owner of one restaurant is only a customer of another.
  assert.equal((await says(DEMO_PHONES.owner, "hi", { slug: "second-place" })).role, "customer");
  await db.withAdmin((q) => q(`UPDATE restaurent.tenant_config SET owner_config =
    '{"channels":{"whatsapp":{"endpoint":"own-1","token_env":"WA_SECOND_TOKEN"}}}' WHERE tenant_id = $1`, [other]));
  assert.equal((await says(phone, "hi", { endpoint: "own-1", slug: seed.tenantSlug })).tenantSlug, "second-place");
  await db.withAdmin((q) => q(`UPDATE restaurent.tenant_config SET public_config =
    '{"modules":{"chat_ordering":false}}' WHERE tenant_id = $1`, [other]));
  assert.deepEqual((await says(phone, "hi", { endpoint: "own-1" })).restaurants, []);
});
