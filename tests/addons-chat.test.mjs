// A dish with a required choice, ordered by chat.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startGateway, readSettings } from "../services/gateway/src/index.mjs";
import { startCore } from "./helpers/core.mjs";

let t, chat, seen = 0;
before(async () => {
  t = await startCore();
  await t.setConfig({ modules: { menu_choices: true } });
  await t.ok("menu_choices_set", { itemId: t.dish("Filter Coffee").id, groups: [{ name: "Sugar", min: 1, max: 1,
    options: [{ name: "With sugar" }, { name: "No sugar" }] }] }, "owner");
  chat = await startGateway({ settings: readSettings({ ALLOW_DEV_AUTH: "1", CORE_MCP_URL: t.base }), host: "127.0.0.1" });
});
after(async () => { chat.close(); await t.close(); });

async function say(body) {
  const base = `http://127.0.0.1:${chat.port}`;
  await fetch(`${base}/test/send?person=customer`, { method: "POST", body: JSON.stringify(body), headers: { origin: base } });
  await chat.gateway.idle();
  for (let i = 0; i < 200; i++) {
    const { messages } = await (await fetch(`${base}/test/messages?person=customer&after=${seen}`)).json();
    if (messages.length) { seen = messages.at(-1).n; return messages; }
    await new Promise((r) => { setTimeout(r, 25); });
  }
  throw new Error("no answer");
}

test("the chat asks for the choice and puts it on the bill", async () => {
  const asked = (await say({ text: "3 filter coffee pickup" })).at(-1);
  assert.match(asked.text, /Filter Coffee.*Sugar\?/);
  const none = asked.buttons.find((b) => b.title === "No sugar");
  const bill = (await say({ buttonId: none.id })).map((m) => m.text).join("\n");
  assert.match(bill, /No sugar/);
  assert.match(bill, /₹147/);
});
