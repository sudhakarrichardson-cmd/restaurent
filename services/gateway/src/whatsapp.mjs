// WhatsApp Cloud API: reads webhooks and sends messages. One Meta app serves
// the shared number and restaurants' own numbers.
import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AUDIO = 5_000_000;

export function validSignature(appSecret, rawBody, header) {
  const good = Buffer.from(`sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(String(header ?? ""));
  return good.length === given.length && timingSafeEqual(good, given);
}

const slugIn = (text) => /(?:^|\s)@([a-z0-9][a-z0-9-]{2,60})\b/i.exec(text ?? "")?.[1].toLowerCase() ?? null;

/** Webhook body -> messages for the gateway. Anything else is ignored. */
export function readWebhook(body) {
  const out = [];
  for (const change of (body?.entry ?? []).flatMap((e) => e.changes ?? [])) {
    if (change.field !== "messages") continue;
    const { metadata, contacts = [], messages = [] } = change.value ?? {};
    for (const m of messages) {
      // People with a WhatsApp username may hide their number; then only the
      // business-scoped user id is given.
      const externalId = m.from ?? m.from_user_id;
      if (!externalId || !metadata?.phone_number_id || !m.id) continue;
      const contact = contacts.find((c) => c.wa_id === m.from || c.user_id === m.from_user_id) ?? contacts[0];
      const event = {
        channel: "whatsapp", endpoint: metadata.phone_number_id, externalId, messageId: m.id,
        kind: "text", text: null, buttonId: null, slug: null, phone: m.from ? `+${m.from}` : null,
        name: contact?.profile?.name?.slice(0, 100) ?? null, audioId: null,
      };
      if (m.type === "text") {
        event.slug = slugIn(m.text?.body);
        event.text = (m.text?.body ?? "").slice(0, 4000);
      } else if (m.type === "interactive") {
        event.buttonId = m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? null;
      } else if (m.type === "audio") {
        event.kind = "voice";
        event.audioId = m.audio?.id ?? null;
      } else if (m.type === "contacts" && m.contacts?.[0]?.origin === "contact_request") {
        // Only the answer to our own request proves whose number it is; a
        // forwarded contact card could be anybody's.
        const number = m.contacts[0].phones?.[0]?.wa_id;
        if (number) { event.phone = `+${number}`; event.shared = true; }
      }
      out.push(event);
    }
  }
  return out;
}

const cut = (text, max) => ([...text].length > max ? `${[...text].slice(0, max - 1).join("")}…` : text);

/** Our message -> Cloud API bodies (long texts are split). */
export function toWhatsApp(m) {
  const to = { messaging_product: "whatsapp", recipient_type: "individual",
    ...(/^\d+$/.test(m.externalId) ? { to: m.externalId } : { recipient: m.externalId }) };
  const text = m.text;
  if (m.buttons.some((b) => b.contact)) {
    return [{ ...to, type: "interactive", interactive: { type: "request_contact_info",
      body: { text: cut(text, 1024) }, action: { name: "request_contact_info" } } }];
  }
  const plain = (body) => ({ ...to, type: "text", text: { body, preview_url: false } });
  if (!m.buttons.length) return pieces(text, 4096).map(plain);
  // A button message holds 1024 characters; a longer menu goes first as text.
  const before = [...text].length > 1024 ? pieces(text, 4096).map(plain) : [];
  const body = { text: before.length ? "👇" : text };
  const interactive = m.buttons.length <= 3 && m.buttons.every((b) => [...b.title].length <= 20)
    ? { type: "button", body, action: { buttons: m.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) } }
    : { type: "list", body, action: { button: m.language === "te" ? "ఎంచుకోండి" : "Choose",
      sections: [{ title: m.language === "te" ? "ఎంపికలు" : "Options", rows: m.buttons.slice(0, 10).map((b) => ({ id: b.id, title: cut(b.title, 24) })) }] } };
  return [...before, { ...to, type: "interactive", interactive }];
}
export function pieces(text, max) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    const at = rest.lastIndexOf("\n", max);
    out.push(rest.slice(0, at > 0 ? at : max));
    rest = rest.slice(at > 0 ? at + 1 : max);
  }
  return [...out, rest];
}

/** A failed send. `retry` = worth another try later. */
export class SendError extends Error {
  constructor(message, retry) { super(message); this.retry = retry; }
}

export function createWhatsApp({ tokens, templates = {}, base = "https://graph.facebook.com/v25.0", fetch: f = fetch }) {
  const tokenFor = (endpoint) => {
    if (!tokens[endpoint]) throw new SendError("no access token for this number", false);
    return { authorization: `Bearer ${tokens[endpoint]}` };
  };
  async function api(path, options) {
    let res;
    try { res = await f(`${base}/${path}`, { ...options, signal: AbortSignal.timeout(20_000) }); } catch (err) {
      throw new SendError(err.message, true);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new SendError(`WhatsApp ${res.status}: ${body.error?.code ?? ""} ${body.error?.message ?? ""}`.trim(), res.status === 429 || res.status >= 500);
    return body;
  }
  const post = (m, body) => api(`${m.endpoint}/messages`, { method: "POST", body: JSON.stringify(body),
    headers: { ...tokenFor(m.endpoint), "content-type": "application/json" } });
  return {
    has: (endpoint) => Boolean(tokens[endpoint]),
    async send(m) {
      let bodies;
      if (m.windowOpen) bodies = toWhatsApp(m);
      else {
        // Over a day since they wrote: only a template approved by Meta.
        const name = templates[m.template];
        if (!name) throw new SendError("24-hour window closed and no approved template", false);
        const values = [m.params?.orderNumber ?? m.params?.name, m.params?.reason].filter((v) => v !== null && v !== undefined);
        bodies = [{ messaging_product: "whatsapp", ...(/^\d+$/.test(m.externalId) ? { to: m.externalId } : { recipient: m.externalId }),
          type: "template", template: { name, language: { code: m.language },
            ...(values.length ? { components: [{ type: "body", parameters: values.map((v) => ({ type: "text", text: String(v) })) }] } : {}) } }];
      }
      let id = null;
      for (const body of bodies) id = (await post(m, body)).messages?.[0]?.id ?? id;
      return id;
    },
    async sendVoice(m, { audio, mime }) {
      const form = new FormData();
      form.set("messaging_product", "whatsapp");
      form.set("type", mime);
      form.set("file", new Blob([audio], { type: mime }), "reply.ogg");
      const { id } = await api(`${m.endpoint}/media`, { method: "POST", body: form, headers: tokenFor(m.endpoint) });
      await post(m, { messaging_product: "whatsapp", ...(/^\d+$/.test(m.externalId) ? { to: m.externalId } : { recipient: m.externalId }),
        type: "audio", audio: { id } });
    },
    async audio(event) {
      const headers = tokenFor(event.endpoint);
      const media = await api(encodeURIComponent(event.audioId), { headers });
      const url = new URL(media.url);
      if (url.protocol !== "https:" && base.startsWith("https:")) throw new SendError("unexpected media address", false);
      const res = await f(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new SendError(`media ${res.status}`, false);
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.length > MAX_AUDIO) throw new SendError("voice message too long", false);
      return { audio, mime: (media.mime_type ?? "audio/ogg").split(";")[0] };
    },
  };
}
