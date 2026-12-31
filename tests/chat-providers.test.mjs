// WhatsApp, Telegram, speech and the language model against stand-in
// services: what we accept, what we send, and what happens when they fail.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { seedDemo, DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { readSettings, startGateway } from "../services/gateway/src/index.mjs";
import { readWebhook, toWhatsApp } from "../services/gateway/src/whatsapp.mjs";
import { readUpdate } from "../services/gateway/src/telegram.mjs";
import { createClaude, onlyKnownAmounts } from "../services/agent/src/claude.mjs";
import { registerPa, checkPa } from "../scripts/pa-register.mjs";

process.env.ALLOW_DEV_AUTH = "1";
process.env.CHAT_SEND_EVERY_MS = "50";
delete process.env.DATABASE_URL;
delete process.env.CORE_APP_DATABASE_URL;

const BOT = "777:test-token-test-token-test-token-x";
const sent = []; // everything the stand-in providers received
let updates = [], heard = "మూడు ఫిల్టర్ కాఫీ, నేనే వస్తాను pickup", failNext = 0;
let db, core, coreUrl, provider, chat, base;

before(async () => {
  provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const json = (body, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const at = `http://127.0.0.1:${provider.address().port}`;
    const entry = { url: req.url, headers: req.headers, raw };
    if (req.headers["content-type"]?.includes("json") && raw.length) entry.body = JSON.parse(raw);
    if (req.url.endsWith("/getUpdates")) {
      const batch = updates.filter((u) => !(entry.body.offset > u.update_id));
      await new Promise((r) => { setTimeout(r, 20); });
      return json({ ok: true, result: batch });
    }
    sent.push(entry);
    if (req.url === "/speech-to-text") return json({ transcript: heard, language_code: "te-IN" });
    if (req.url === "/wa/audio-1") return json({ url: `${at}/wa/file`, mime_type: "audio/ogg; codecs=opus" });
    if (req.url === "/wa/file" || req.url.startsWith("/file/bot")) { res.end("OggS-voice"); return undefined; }
    if (req.url.endsWith("/getFile")) return json({ ok: true, result: { file_path: "voice/1.oga" } });
    if (req.url.startsWith(`/bot${BOT}/`)) return json({ ok: true, result: { message_id: sent.length } });
    if (failNext > 0) { failNext--; return json({ error: { code: 131000, message: "try later" } }, 500); }
    return json({ messages: [{ id: `wamid.${sent.length}` }] });
  });
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${provider.address().port}`;
  db = await createDb();
  await db.migrate();
  await seedDemo(db);
  core = createCoreServer({ db });
  await new Promise((r) => core.listen(0, "127.0.0.1", r));
  coreUrl = `http://127.0.0.1:${core.address().port}`;
  chat = await startGateway({ host: "127.0.0.1",
    settings: readSettings({ ALLOW_DEV_AUTH: "1", CORE_MCP_URL: coreUrl, WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_ACCESS_TOKEN: "wa-token",
      WHATSAPP_APP_SECRET: "app-secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-me", TELEGRAM_BOT_TOKEN: BOT, SARVAM_API_KEY: "sk" }),
    providers: { whatsapp: { base: `${at}/wa` }, telegram: { base: at }, speech: { base: at } } });
  base = `http://127.0.0.1:${chat.port}`;
});
after(async () => {
  chat.close();
  for (const s of [core, provider]) { s.close(); s.closeAllConnections(); }
  await db.close();
});

const hook = (value) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages",
  value: { messaging_product: "whatsapp", metadata: { phone_number_id: "555" }, ...value } }] }] });
const sign = (raw, secret = "app-secret") => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const post = (raw, signature = sign(raw)) => fetch(`${base}/webhook/whatsapp`, { method: "POST", body: raw,
  headers: { "x-hub-signature-256": signature } });
const text = (from, body, id = randomUUID()) => hook({ contacts: [{ wa_id: from, profile: { name: "Wa Person" } }],
  messages: [{ from, id, type: "text", text: { body } }] });
async function until(find, what = "message") {
  for (let i = 0; i < 240; i++) {
    const hit = sent.find(find);
    if (hit) { sent.splice(sent.indexOf(hit), 1); return hit; }
    await new Promise((r) => { setTimeout(r, 25); });
  }
  throw new Error(`no ${what}; got ${JSON.stringify(sent.map((s) => [s.url, s.body]))}`);
}
const toPerson = (to) => (s) => s.url === "/wa/555/messages" && (s.body?.to === to || s.body?.recipient === to);

test("WhatsApp webhook: verification, signature, one answer per message", async () => {
  const verify = (token) => fetch(`${base}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42`);
  assert.equal(await (await verify("verify-me")).text(), "42");
  assert.equal((await verify("wrong")).status, 403);
  const raw = text("919000000501", "how much is masala dosa?");
  assert.equal((await post(raw, sign(raw, "other"))).status, 401);
  assert.equal((await post(raw)).status, 200);
  assert.equal((await post(raw)).status, 200); // Meta repeats itself
  const answer = await until(toPerson("919000000501"));
  assert.match(answer.body.text.body, /Regular ₹129/);
  assert.equal(answer.headers.authorization, "Bearer wa-token");
  await new Promise((r) => { setTimeout(r, 300); });
  assert.equal(sent.some(toPerson("919000000501")), false);
});

test("WhatsApp voice message is heard, echoed and answered with buttons; a failed send is retried", async () => {
  failNext = 1;
  await post(hook({ contacts: [{ wa_id: "919000000502", profile: { name: "Voice" } }],
    messages: [{ from: "919000000502", id: "v1", type: "audio", audio: { id: "audio-1", voice: true } }] }));
  const stt = await until((s) => s.url === "/speech-to-text", "speech request");
  assert.equal(stt.headers["api-subscription-key"], "sk");
  await until(toPerson("919000000502")); // this one was answered with 500
  // Core queues it again only once the failure is reported, a moment later.
  for (let queued = [], i = 0; !queued.length; i++) {
    assert.ok(i < 240, "the failed send was not queued again");
    await new Promise((r) => { setTimeout(r, 25); });
    queued = await db.withAdmin((q) => q(
      "UPDATE restaurent.chat_message SET retry_at = now() WHERE delivery = 'queued' AND attempts > 0 RETURNING id"));
  }
  const { body } = await until(toPerson("919000000502"));
  assert.match(body.interactive.body.text, /విన్నది.*ఫిల్టర్/s);
  assert.match(body.interactive.body.text, /× 3 {2}₹147/);
});

test("minimum order is said in plain words, not as a failure", async () => {
  await post(text("919000000503", "1 coffee pickup"));
  assert.match((await until(toPerson("919000000503"))).body.text.body, /₹99/);
});

test("a hidden WhatsApp number: only an answer to our own request gives the number", () => {
  const person = { contacts: [{ user_id: "IN.77", profile: { name: "Hidden" } }] };
  const [first] = readWebhook(JSON.parse(hook({ ...person, messages: [{ from_user_id: "IN.77", id: "1", type: "text", text: { body: "hi" } }] })));
  assert.equal(first.phone, null);
  assert.equal(first.externalId, "IN.77");
  const card = (origin) => readWebhook(JSON.parse(hook({ ...person, messages: [{ from_user_id: "IN.77", id: "2", type: "contacts",
    contacts: [{ ...(origin ? { origin } : {}), phones: [{ phone: "+91 90000 00011", wa_id: "919000000011" }] }] }] })))[0];
  assert.equal(card("contact_request").phone, "+919000000011");
  assert.equal(card(null).phone, null); // a forwarded card of the owner
  const m = { externalId: "IN.77", text: "Number?", buttons: [{ contact: true, title: "Share" }], language: "en" };
  assert.equal(toWhatsApp(m)[0].recipient, "IN.77");
  assert.equal(toWhatsApp(m)[0].interactive.type, "request_contact_info");
});

test("WhatsApp limits: 3 buttons, then a list; long text is split", () => {
  const m = (n, body = "x") => ({ externalId: "91", text: body, language: "en", buttons: Array.from({ length: n }, (_, i) => ({ id: `${i}`, title: `B${i}` })) });
  assert.equal(toWhatsApp(m(3))[0].interactive.type, "button");
  assert.equal(toWhatsApp(m(4))[0].interactive.type, "list");
  const long = toWhatsApp(m(2, "line\n".repeat(400)));
  assert.equal(long.length, 2);
  assert.equal(toWhatsApp({ ...m(0, "line\n".repeat(1500)) }).length, 2);
});

test("Telegram: start link, own contact only, no groups", () => {
  const from = { id: 9, first_name: "Tg" }, private_ = { id: 9, type: "private" };
  const read = (message) => readUpdate("777", { update_id: 1, message: { from, chat: private_, ...message } });
  assert.equal(read({ text: "/start demo-dosa-house" }).slug, "demo-dosa-house");
  assert.equal(read({ contact: { user_id: 9, phone_number: "919000000504" } }).phone, "+919000000504");
  assert.equal(read({ contact: { user_id: 10, phone_number: "919000000011" } }).phone, null);
  assert.equal(readUpdate("777", { update_id: 1, message: { from, chat: { id: -5, type: "group" }, text: "hi" } }), null);
});

test("Telegram through polling: guest shares the number and orders", async () => {
  const from = { id: 9, first_name: "Tg" }, chatOf = { id: 9, type: "private" };
  let n = 100;
  const push = (message) => { updates = [{ update_id: ++n, message: { from, chat: chatOf, ...message } }]; };
  const answer = () => until((s) => s.url.endsWith("/sendMessage") && s.body.chat_id === "9", "Telegram answer");
  push({ text: "2 medu vada pickup please" });
  let out = await answer();
  assert.equal(out.body.reply_markup.keyboard[0][0].request_contact, true);
  push({ contact: { user_id: 9, phone_number: "919000000504" } });
  out = await answer();
  assert.match(out.body.text, /Medu Vada \(2 pc\) × 2 {2}₹138/);
  updates = [{ update_id: ++n, callback_query: { id: "cb", from, data: out.body.reply_markup.inline_keyboard[0][0].callback_data,
    message: { chat: chatOf } } }];
  out = await answer();
  assert.match(out.body.text, /is sent/);
  const [order] = await db.withAdmin((q) => q("SELECT channel, total_paise, customer_phone_snapshot AS phone FROM restaurent.orders"));
  assert.deepEqual({ ...order, total_paise: Number(order.total_paise) }, { channel: "telegram", total_paise: 13800, phone: "+919000000504" });
});

test("settings: a half-filled WhatsApp or a missing secret stops the start", () => {
  assert.throws(() => readSettings({}), /CHAT_GATEWAY_SECRET/);
  assert.throws(() => readSettings({ ALLOW_DEV_AUTH: "1", WHATSAPP_PHONE_NUMBER_ID: "5" }), /WHATSAPP_ACCESS_TOKEN/);
  assert.equal(readSettings({ CHAT_GATEWAY_SECRET: "s" }).dev, false);
});

test("without ALLOW_DEV_AUTH there is no test page", async () => {
  const live = await startGateway({ settings: readSettings({ CHAT_GATEWAY_SECRET: "s", CORE_MCP_URL: coreUrl }), host: "127.0.0.1" });
  assert.equal((await fetch(`http://127.0.0.1:${live.port}/`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${live.port}/test/send?person=owner`, { method: "POST", body: "{}" })).status, 404);
  live.close();
});

const reply = (stop_reason, ...content) => ({ stop_reason, content });
function fakeClaude(...answers) {
  const calls = [];
  return { calls, beta: { messages: { create: async (body) => { calls.push(structuredClone(body)); return answers.shift(); } } } };
}
const turn = (core_, extra = {}) => ({ agent: "order", language: "en", text: "a coffee please", now: Date.now(), tools: core_,
  session: { role: "customer", restaurant: "Demo", history: [] }, ...extra });

test("language model: a proposal goes to our own question, an invented price is dropped", async () => {
  const tools = [{ name: "menu_browse", description: "menu", inputSchema: { type: "object" } }];
  const connection = { tools: async () => tools, call: async (name) => (name === "order_place"
    ? { needsConfirmation: true, confirmationId: "c" } : { items: [{ name: "Filter Coffee", pricePaise: 4900 }] }) };
  const use = (name) => ({ type: "tool_use", id: "t", name, input: {} });
  let client = fakeClaude(reply("tool_use", use("menu_browse")), reply("end_turn", { type: "text", text: "Filter Coffee is ₹49." }));
  assert.deepEqual(await createClaude({ client })(turn(connection)), { text: "Filter Coffee is ₹49." });
  assert.equal(client.calls[0].model, "claude-opus-5-6");
  assert.equal(client.calls[1].messages.at(-1).content[0].type, "tool_result");
  client = fakeClaude(reply("tool_use", use("menu_browse")), reply("end_turn", { type: "text", text: "For you, only ₹1!" }));
  assert.equal(await createClaude({ client })(turn(connection)), null);
  client = fakeClaude(reply("tool_use", use("order_place")));
  assert.equal((await createClaude({ client })(turn(connection))).proposal.confirmationId, "c");
  client = fakeClaude(reply("refusal"));
  assert.equal(await createClaude({ client })(turn(connection)), null);
  assert.equal(onlyKnownAmounts("1,250 rupees", [{ totalPaise: 125000 }]), true);
  assert.equal(onlyKnownAmounts("మొత్తం 99 రూపాయలు", [{ totalPaise: 125000 }]), false);
});

test("PA registration switches the connector on, and Core answers a signed request", async () => {
  const made = await registerPa(db, "demo-dosa-house");
  assert.equal(made.secretEnv, "PA_DEMO_SECRET");
  process.env.PA_DEMO_SECRET = "test-secret";
  const ask = (secret) => checkPa({ coreUrl, appId: made.appId, secret, dish: made.dish });
  assert.equal((await ask("test-secret")).ok, true);
  assert.equal((await ask("wrong")).error.code, "PA_UNAUTHENTICATED");
  await assert.rejects(registerPa(db, "no-such-place"), /no restaurant/);
  assert.ok(DEMO_PHONES.owner);
});
