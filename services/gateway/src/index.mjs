// Chat gateway: WhatsApp and Telegram on one side, Core on the other, the
// agents in between (docs/chat-and-agents.md).
//
//   GET/POST /webhook/whatsapp   Meta's webhook (signature checked)
//   GET  /health
//   GET  /                       chat test page; only with ALLOW_DEV_AUTH=1
//                                and only from this computer
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { connectChannel } from "./core-channel.mjs";
import { createGateway } from "./conversation.mjs";
import { createSpeech } from "./speech.mjs";
import { createTelegram } from "./telegram.mjs";
import { createTestChat } from "./test-chat.mjs";
import { createWhatsApp, readWebhook, validSignature } from "./whatsapp.mjs";

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: "gateway", msg, ...extra }));
}
const real = (v) => (v && !v.startsWith("<") ? v : null); // not a placeholder of .env.example

/** What the environment switches on. Throws on a half-filled setting. */
export function readSettings(env = process.env) {
  const dev = env.ALLOW_DEV_AUTH === "1";
  const secret = real(env.CHAT_GATEWAY_SECRET) ?? (dev ? "dev-only-channel-secret-change-me" : null);
  if (!secret) throw new Error("CHAT_GATEWAY_SECRET must be set (the same value as for Core)");
  const settings = { dev, secret, coreUrl: env.CORE_MCP_URL || "http://127.0.0.1:8787", whatsapp: null, telegram: [] };
  const number = real(env.WHATSAPP_PHONE_NUMBER_ID);
  if (number) {
    const need = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_WEBHOOK_VERIFY_TOKEN"].filter((k) => !real(env[k]));
    if (need.length) throw new Error(`WhatsApp also needs ${need.join(", ")}`);
    const tokens = { [number]: env.WHATSAPP_ACCESS_TOKEN };
    // Restaurants' own numbers in the same Meta app: "<number id>=<NAME of its token variable>".
    for (const pair of (real(env.WHATSAPP_OWN_NUMBERS) ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
      const [id, name] = pair.split("=");
      if (!/^\d+$/.test(id) || !/^WA_[A-Z0-9_]+$/.test(name ?? "") || !real(env[name])) {
        throw new Error(`WHATSAPP_OWN_NUMBERS: "${id}" needs a WA_... variable that holds its token`);
      }
      tokens[id] = env[name];
    }
    const templates = Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith("WHATSAPP_TEMPLATE_") && real(v))
      .map(([k, v]) => [k.slice(18).toLowerCase(), v]));
    settings.whatsapp = { tokens, templates, appSecret: env.WHATSAPP_APP_SECRET, verifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN };
  }
  // The shared bot, then restaurants' own bots, separated by commas.
  settings.telegram = [env.TELEGRAM_BOT_TOKEN, ...(env.TELEGRAM_OWN_BOT_TOKENS ?? "").split(",")]
    .map((v) => real(v?.trim())).filter(Boolean);
  if (settings.telegram.some((t) => !/^\d+:[\w-]{30,}$/.test(t))) throw new Error("a Telegram bot token does not look right");
  settings.speechKey = real(env.SARVAM_API_KEY);
  settings.voiceReplies = env.VOICE_REPLIES === "1";
  settings.llm = real(env.LLM_PROVIDER);
  if (settings.llm && settings.llm !== "claude") throw new Error("LLM_PROVIDER must be empty or claude");
  return settings;
}

async function rawBody(req, max = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function startGateway({ settings, port = 0, host, providers = {} }) {
  const core = connectChannel(settings);
  const transports = {};
  if (settings.whatsapp) transports.whatsapp = createWhatsApp({ ...settings.whatsapp, ...providers.whatsapp });
  if (settings.telegram.length) transports.telegram = createTelegram({ tokens: settings.telegram, log, ...providers.telegram });
  const testChat = settings.dev ? createTestChat() : null;
  const speech = settings.speechKey ? createSpeech({ apiKey: settings.speechKey, ...providers.speech }) : null;
  const llm = settings.llm === "claude" ? (await import("../../agent/src/claude.mjs")).createClaude({ log, ...providers.claude }) : null;
  const gateway = createGateway({ core, coreUrl: settings.coreUrl, speech, llm, log,
    transports: testChat ? testChat.wrap(transports) : transports, voiceReplies: settings.voiceReplies });

  const server = createServer(async (req, res) => {
    const reply = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" });
      res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/health") return reply(200, { status: "ok", service: "gateway", channels: Object.keys(transports) });
      if (url.pathname === "/webhook/whatsapp" && settings.whatsapp) {
        if (req.method === "GET") {
          const q = url.searchParams;
          return q.get("hub.mode") === "subscribe" && q.get("hub.verify_token") === settings.whatsapp.verifyToken
            ? reply(200, q.get("hub.challenge") ?? "", "text/plain") : reply(403, "", "text/plain");
        }
        const raw = await rawBody(req, 3_000_000);
        if (!validSignature(settings.whatsapp.appSecret, raw, req.headers["x-hub-signature-256"])) return reply(401, {});
        const events = readWebhook(JSON.parse(raw.toString("utf8"))).filter((e) => transports.whatsapp.has(e.endpoint));
        // Not stored = not acknowledged, so Meta delivers it again. A slow
        // answer to an earlier message must not hold Meta up, though.
        await Promise.race([Promise.all(events.map(gateway.receive)), new Promise((r) => { setTimeout(r, 5000).unref(); })]);
        return reply(200, {});
      }
      if (testChat && await testChat.handle(req, url, { reply, rawBody, gateway })) return undefined;
      return reply(404, {});
    } catch (err) {
      log("error", "request failed", { error: err.message });
      return reply(err.status ?? 500, {});
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const stop = new AbortController();
  const timer = setInterval(() => gateway.drain(), Number(process.env.CHAT_SEND_EVERY_MS || 2000));
  if (transports.telegram) transports.telegram.poll(gateway.receive, stop.signal);
  log("info", "listening", { port: server.address().port, channels: Object.keys(transports), testPage: Boolean(testChat),
    voice: Boolean(speech), llm: settings.llm ?? "off" });
  return { server, gateway, port: server.address().port,
    close: () => { stop.abort(); clearInterval(timer); server.closeAllConnections(); server.close(); } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const settings = readSettings();
    const { port } = await startGateway({ settings, port: Number(process.env.GATEWAY_PORT || 8788),
      host: settings.dev && !settings.whatsapp ? "127.0.0.1" : undefined });
    if (settings.dev) console.log(`\nChat test page: http://localhost:${port}\n`);
  } catch (err) {
    console.error(`Chat did not start: ${err.message}`);
    process.exitCode = 1;
  }
}
