// Phase 3 in chat: stock, purchase orders, attendance and table bookings,
// through the gateway and the agents.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startCore } from "./helpers/core.mjs";
import { CHAT_TOOLS } from "../services/core-mcp/src/chat.mjs";
import { amountIn, meaning } from "../services/agent/src/understand.mjs";
import { route } from "../services/agent/src/agents.mjs";
import { readSettings, startGateway } from "../services/gateway/src/index.mjs";

let t, chat, base;
before(async () => {
  t = await startCore();
  chat = await startGateway({ settings: readSettings({ ALLOW_DEV_AUTH: "1", CORE_MCP_URL: t.base }), host: "127.0.0.1" });
  base = `http://127.0.0.1:${chat.port}`;
});
after(async () => { chat.close(); await t.close(); });
const seen = {};
async function inbox(person) {
  const { messages } = await (await fetch(`${base}/test/messages?person=${person}&after=${seen[person] ?? 0}`)).json();
  if (messages.length) seen[person] = messages.at(-1).n;
  return messages;
}
async function news(person, pattern = /./) {
  let all = [];
  for (let i = 0; i < 200; i++) {
    all = all.concat(await inbox(person));
    if (all.some((m) => pattern.test(m.text))) return all;
    await new Promise((r) => { setTimeout(r, 25); });
  }
  throw new Error(`${person} never got ${pattern}: ${JSON.stringify(all)}`);
}
async function say(person, input, pattern) {
  await inbox(person);
  const res = await fetch(`${base}/test/send?person=${person}`, { method: "POST", headers: { origin: base },
    body: JSON.stringify(typeof input === "string" ? { text: input } : input) });
  assert.equal(res.status, 200);
  await chat.gateway.idle();
  return news(person, pattern);
}
const press = (messages, start) => {
  const b = messages.flatMap((m) => m.buttons).find((x) => x.id?.startsWith(start));
  assert.ok(b, `button ${start} in ${JSON.stringify(messages)}`);
  return { buttonId: b.id };
};
const qty = async (name) => (await t.ok("stock_list", {}, "owner")).items.find((i) => i.name === name).qty;

test("the words reach the right agent", () => {
  const to = (role, text, button) => route(role, meaning(text), text, undefined, button);
  for (const [role, text, agent] of [
    ["chef", "used 2 kg chicken", "inventory"], ["chef", "waste 1 l milk: sour", "inventory"], ["owner", "confirm po 3", "inventory"],
    ["chef", "stock", "inventory"], ["delivery", "attendance in", "employee"], ["chef", "my tasks", "employee"],
    ["cashier", "table bookings", "kitchen"], ["owner", "confirm booking 5", "kitchen"], ["chef", "prep plan tomorrow", "kitchen"],
    ["customer", "table book cheyyandi", "order"], ["chef", "12 ready", "kitchen"], ["owner", "chicken biryani price 230 ki marchandi", "owner"],
  ]) assert.equal(to(role, text), agent, `${role}: ${text}`);
  assert.deepEqual(amountIn("used 1.5 kg paneer"), { qty: 1.5, unit: "kg" });
  assert.deepEqual(amountIn("రెండు కిలోలు పనీర్"), { qty: 2, unit: "kilo" });
});

test("low stock: the owner is told, a draft is made, the owner confirms, goods arrive", async () => {
  await say("owner", "stock", /Paneer/);
  await say("manager", "stock", /Paneer/);
  const placed = await t.ok("order_place", t.order("Paneer Butter Masala"), "customer");
  await t.ok("order_accept", { orderId: placed.orderId }, "cashier");
  await news("owner", /running low|తక్కువ/);
  let out = await say("manager", "draft purchase", /Paneer: 5 kg/);
  out = await say("manager", press(out, "yes:"), /PO \d+/);
  const po = /PO (\d+)/.exec(out.map((m) => m.text).join())[1];
  await say("manager", `confirm po ${po}`, /owner|యజమాని/);
  out = await say("owner", "purchase orders", new RegExp(`PO ${po}`));
  assert.doesNotMatch(out.map((m) => m.text).join(), /₹/);
  out = await say("owner", press(out, "po:"), /Confirm this purchase|ఖాయం/);
  await say("owner", press(out, "yes:"), /✅/);
  out = await say("manager", `po ${po} received`, /Paneer/);
  await say("manager", press(out, "yes:"), /✅/);
  assert.equal(await qty("Paneer"), 6.9);
});

test("the chef records what was used and thrown away, only after yes", async () => {
  const before = await qty("Chicken");
  let out = await say("chef", "used 2 kg chicken", /15 → \*13 kg\*/);
  assert.equal(await qty("Chicken"), before);
  await say("chef", press(out, "yes:"), /13 kg/);
  assert.equal(await qty("Chicken"), before - 2);
  await say("chef", "waste 1 l milk", /why|ఎందుకు/);
  out = await say("chef", "waste 1 l milk: went sour", /went sour/);
  await say("chef", press(out, "no:"));
  assert.equal(await qty("Milk"), 25);
  await say("chef", "used 500 g chicken", /in kg|kg లో/);
});

test("clock in from chat, once, and salary is not here", async () => {
  let out = await say("delivery", "attendance in", /Clock you in|మొదలుపెట్టినట్టు/);
  await say("delivery", press(out, "yes:"), /✅/);
  assert.equal((await t.ok("my_work", {}, "delivery")).atWork, true);
  await say("delivery", "attendance in", /already|ఇప్పటికే/);
  await say("owner", "attendance", /🟢/);
  await say("chef", "salary entha", /జీతం/);
  out = await say("chef", "my tasks", /gas cylinders/);
  out = await say("chef", press(out, "task:"), /gas cylinders|front tables/);
  await say("chef", press(out, "yes:"), /✅/);
});

test("a customer books a table; the cashier confirms; the customer hears it", async () => {
  await say("cashier", "table bookings", /no table bookings|లేవు/);
  await say("customer", "I want to book a table", /how many/i);
  let out = await say("customer", "4 people tomorrow 8 pm", /4 people/);
  out = await say("customer", press(out, "yes:"), /asked for table booking #\d+/);
  const number = /#(\d+)/.exec(out.map((m) => m.text).join())[1];
  await news("cashier", new RegExp(`#${number}`));
  out = await say("cashier", `confirm booking ${number}`, new RegExp(`#${number}`));
  await say("cashier", press(out, "yes:"), /✅/);
  await news("customer", /confirmed/);
  await say("customer", "my table booking status", new RegExp(`#${number}`));
  out = await say("customer", "cancel my table booking", /Cancel it/);
  await say("customer", press(out, "yes:"), /cancelled/);
});

test("no chat tool gives a bought price to anyone, or a selling total to the chef", async () => {
  for (const name of ["stock_list", "stock_move", "purchase_order_list", "purchase_order_draft_low_stock",
    "purchase_order_confirm", "purchase_order_receive"]) assert.equal(typeof CHAT_TOOLS[name].show, "function", name);
  const shown = JSON.stringify([CHAT_TOOLS.stock_list.show(await t.ok("stock_list", {}, "owner")),
    CHAT_TOOLS.purchase_order_list.show(await t.ok("purchase_order_list", {}, "owner"))]);
  assert.doesNotMatch(shown, /paise|price|cost/i);
  assert.match(shown, /Paneer/);
});
