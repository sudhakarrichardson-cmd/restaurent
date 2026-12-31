// The chat test page: talk to the agents as any demo person, without a
// WhatsApp or Telegram account. Everything behind it is the real path.
// Exists only with ALLOW_DEV_AUTH=1 and answers only this computer.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const ENDPOINT = "local-test";
const PEOPLE = {
  customer: { phone: "+919000000021", name: "Demo Customer" },
  new_customer: { phone: "+919000000401", name: "New Customer" },
  telegram_guest: { phone: null, name: "Telegram Guest", channel: "telegram", shares: "+919000000402" },
  owner: { phone: "+919000000011", name: "Demo Owner" },
  manager: { phone: "+919000000012", name: "Demo Manager" },
  cashier: { phone: "+919000000013", name: "Demo Cashier" },
  chef: { phone: "+919000000014", name: "Demo Chef" },
  delivery: { phone: "+919000000015", name: "Demo Delivery" },
};
const FILES = { "/": ["index.html", "text/html; charset=utf-8"], "/test.js": ["test.js", "text/javascript; charset=utf-8"] };
const local = (address) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);

export function createTestChat() {
  const inbox = new Map(); // person -> messages, newest last
  const keep = (m) => {
    const list = inbox.get(m.externalId) ?? [];
    list.push({ n: (list.at(-1)?.n ?? 0) + 1, text: m.text, buttons: m.buttons, language: m.language });
    inbox.set(m.externalId, list.slice(-200));
    return `test-${randomUUID()}`;
  };
  return {
    /** Real transports, with test-page chats kept here instead of sent. */
    wrap: (transports) => Object.fromEntries(["whatsapp", "telegram"].map((channel) => {
      const real = transports[channel];
      return [channel, { ...real, send: async (m) => {
        if (m.endpoint === ENDPOINT) return keep(m);
        if (!real) throw Object.assign(new Error(`${channel} is not set up`), { retry: false });
        return real.send(m);
      }, sendVoice: async (m, voice) => (m.endpoint === ENDPOINT ? undefined : real?.sendVoice(m, voice)) }];
    })),
    async handle(req, url, { reply, rawBody, gateway }) {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (!local(req.socket.remoteAddress) || !["localhost", "127.0.0.1"].includes(host)) return false;
      if (req.method === "GET" && FILES[url.pathname]) {
        const [name, type] = FILES[url.pathname];
        reply(200, await readFile(new URL(`../test-page/${name}`, import.meta.url)), type);
        return true;
      }
      const person = url.searchParams.get("person");
      const who = Object.hasOwn(PEOPLE, person ?? "") ? PEOPLE[person] : null;
      if (req.method === "GET" && url.pathname === "/test/messages" && who) {
        const after = Number(url.searchParams.get("after") ?? 0);
        reply(200, { messages: (inbox.get(`test-${person}`) ?? []).filter((m) => m.n > after) });
        return true;
      }
      if (req.method === "POST" && url.pathname === "/test/send" && who) {
        // Another website open in the browser must not write here.
        if (new URL(req.headers.origin ?? "http://none").host !== req.headers.host) { reply(403, {}); return true; }
        const input = JSON.parse((await rawBody(req)).toString("utf8"));
        await gateway.receive({
          channel: who.channel ?? "whatsapp", endpoint: ENDPOINT, externalId: `test-${person}`, messageId: randomUUID(),
          kind: input.spoken ? "voice" : "text", text: input.text ? String(input.text).slice(0, 2000) : null,
          buttonId: input.buttonId ?? null, slug: null, name: who.name,
          shared: input.contact === true, phone: input.contact ? who.shares ?? who.phone : who.phone });
        reply(200, {});
        return true;
      }
      return false;
    },
  };
}
