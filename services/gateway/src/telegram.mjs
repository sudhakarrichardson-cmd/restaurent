// Telegram Bot API. Uses long polling: Core and the gateway need no public
// address, on a PC or on a server.
import { SendError, pieces } from "./whatsapp.mjs";

const botId = (token) => token.split(":")[0];

/** One update -> a message for the gateway, or null. */
export function readUpdate(endpoint, u) {
  const m = u.message ?? null, press = u.callback_query ?? null;
  const chat = m?.chat ?? press?.message?.chat;
  const from = m?.from ?? press?.from;
  if (chat?.type !== "private" || !from || from.is_bot) return null; // never groups
  const event = {
    channel: "telegram", endpoint, externalId: String(chat.id), messageId: String(u.update_id),
    kind: "text", text: null, buttonId: null, slug: null, phone: null,
    name: [from.first_name, from.last_name].filter(Boolean).join(" ").slice(0, 100) || null, audioId: null,
  };
  if (press) return { ...event, buttonId: press.data ?? null, pressId: press.id };
  if (m.contact) {
    // Telegram lets people send anybody's contact; only their own counts.
    if (m.contact.user_id !== from.id) return event;
    return { ...event, shared: true, phone: `+${String(m.contact.phone_number).replace(/\D/g, "")}` };
  }
  if (m.voice ?? m.audio) {
    const voice = m.voice ?? m.audio;
    return { ...event, kind: "voice", audioId: voice.file_id, seconds: voice.duration };
  }
  const start = /^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]{1,64}))?\s*$/.exec(m.text ?? "");
  if (start) return { ...event, slug: start[1]?.toLowerCase() ?? null, text: "hello" };
  return { ...event, text: (m.text ?? "").slice(0, 4000) };
}

// Telegram allows 64 bytes in a button.
const row = (b) => [{ text: b.title, callback_data: b.id.slice(0, 64) }];

export function createTelegram({ tokens, base = "https://api.telegram.org", fetch: f = fetch, log = () => {} }) {
  const byId = Object.fromEntries(tokens.map((t) => [botId(t), t]));
  // Errors never carry the address: it holds the bot's token.
  async function api(endpoint, method, body, { timeout = 20_000 } = {}) {
    const token = byId[endpoint];
    if (!token) throw new SendError("no token for this bot", false);
    let res;
    try {
      res = await f(`${base}/bot${token}/${method}`, { method: "POST", signal: AbortSignal.timeout(timeout),
        ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    } catch (err) { throw new SendError(`Telegram ${method}: ${err.name}`, true); }
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new SendError(`Telegram ${method}: ${data.error_code ?? res.status} ${data.description ?? ""}`, res.status === 429 || res.status >= 500);
    return data.result;
  }
  return {
    endpoints: Object.keys(byId),
    has: (endpoint) => Boolean(byId[endpoint]),
    async send(m) {
      const contact = m.buttons.find((b) => b.contact);
      const markup = contact
        ? { keyboard: [[{ text: contact.title, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
        : m.buttons.length ? { inline_keyboard: m.buttons.map(row) } : undefined;
      const parts = pieces(m.text.replace(/\*(.+?)\*/g, "$1"), 4096);
      let id = null;
      for (const [i, text] of parts.entries()) {
        const sent = await api(m.endpoint, "sendMessage", { chat_id: m.externalId, text,
          link_preview_options: { is_disabled: true },
          ...(markup && i === parts.length - 1 ? { reply_markup: markup } : {}) });
        id = String(sent.message_id);
      }
      return id;
    },
    async sendVoice(m, { audio, mime }) {
      const form = new FormData();
      form.set("chat_id", m.externalId);
      form.set("voice", new Blob([audio], { type: mime }), "reply.ogg");
      await api(m.endpoint, "sendVoice", form);
    },
    async audio(event) {
      const file = await api(event.endpoint, "getFile", { file_id: event.audioId });
      let res;
      try { res = await f(`${base}/file/bot${byId[event.endpoint]}/${file.file_path}`, { signal: AbortSignal.timeout(20_000) }); } catch {
        throw new SendError("could not download the voice message", false);
      }
      if (!res.ok) throw new SendError(`voice message download ${res.status}`, false);
      return { audio: Buffer.from(await res.arrayBuffer()), mime: "audio/ogg" };
    },
    /** Reads updates until stopped. An update is only let go once stored. */
    poll(receive, signal) {
      return Promise.all(this.endpoints.map(async (endpoint) => {
        let offset, wait = 1000;
        while (!signal.aborted) {
          try {
            const updates = await api(endpoint, "getUpdates", { offset, timeout: 25,
              allowed_updates: ["message", "callback_query"] }, { timeout: 40_000 });
            for (const u of updates) {
              const event = readUpdate(endpoint, u);
              if (event) await receive(event);
              if (event?.pressId) api(endpoint, "answerCallbackQuery", { callback_query_id: event.pressId }).catch(() => {});
              offset = u.update_id + 1;
            }
            wait = 1000;
          } catch (err) {
            log("warn", "telegram polling", { endpoint, error: err.message });
            await new Promise((r) => { setTimeout(r, wait); });
            wait = Math.min(wait * 2, 60_000);
          }
        }
      }));
    },
  };
}
