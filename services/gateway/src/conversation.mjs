// From a message in to an answer out: store it in Core, let the agents answer,
// queue the answer in Core, send what is queued. Holds nothing that matters
// if the process stops.
import { connectCore } from "../../agent/src/core-client.mjs";
import { handleTurn } from "../../agent/src/agents.mjs";

const PER_MINUTE = 20;
const T = {
  which: ["ఏ రెస్టారెంట్ నుంచి ఆర్డర్ చేయాలి?", "Which restaurant would you like to order from?"],
  none: ["క్షమించండి, ఇప్పుడు చాట్ ఆర్డర్లు అందుబాటులో లేవు.", "Sorry, chat ordering is not available right now."],
  unheard: ["క్షమించండి, వాయిస్ సరిగ్గా వినపడలేదు. మళ్ళీ చెప్పండి (30 సెకన్ల లోపు) లేదా టైప్ చేయండి.", "Sorry, I could not hear that well. Please try again (under 30 seconds) or type it."],
  noVoice: ["క్షమించండి, వాయిస్ ఇప్పుడు పనిచేయడం లేదు. దయచేసి టైప్ చేయండి.", "Sorry, voice messages are off right now. Please type."],
  broken: ["క్షమించండి, ఇప్పుడు సమస్య వచ్చింది. కొంచెం సేపట్లో మళ్ళీ ప్రయత్నించండి.", "Sorry, something went wrong. Please try again in a moment."],
  heard: ["🎤 విన్నది", "🎤 I heard"],
};

export function createGateway({ core, coreUrl, transports, speech = null, voiceReplies = false, llm = null, log = () => {} }) {
  const queues = new Map();
  const recent = new Map();
  setInterval(() => recent.clear(), 60_000).unref();

  // One message of a chat at a time: the next starts from the saved state.
  function inOrder(key, work) {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => {}).finally(() => { if (queues.get(key) === settled) queues.delete(key); });
    queues.set(key, settled);
    return run;
  }

  /**
   * Resolves once Core has the message (then the provider may forget it) and
   * rejects if Core could not be reached (then the provider sends it again).
   */
  function receive(event) {
    const key = `${event.channel}|${event.endpoint}|${event.externalId}`;
    const n = (recent.get(key) ?? 0) + 1;
    recent.set(key, n);
    if (n > PER_MINUTE) return Promise.resolve();
    return new Promise((resolve, reject) => {
      inOrder(key, async () => {
        let session;
        try {
          if (event.kind === "voice" && event.text === null) {
            // Listening takes seconds; the provider is not kept waiting.
            resolve();
            event.text = await listen(event);
          }
          const { audioId: _a, pressId: _p, seconds: _s, shared: _h, ...message } = event;
          session = await core.inbound({ ...message, text: message.text ?? undefined });
          resolve();
        } catch (err) {
          log("error", "message not stored", { channel: event.channel, error: err.message });
          reject(err);
          return;
        }
        await answer(event, session);
      });
    });
  }

  async function listen(event) {
    if (!speech || event.seconds > 30) return null;
    try { return (await speech.toText(await transports[event.channel].audio(event))).slice(0, 4000) || null; } catch (err) {
      log("warn", "voice not understood", { channel: event.channel, error: err.message });
      return null;
    }
  }

  async function answer(event, session) {
    if (session.duplicate) return;
    if (session.restaurants) {
      // Not in a restaurant's chat yet, so nothing is stored: send directly.
      const list = session.restaurants;
      await transports[event.channel]?.send({ ...event, language: "te", windowOpen: true,
        text: (list.length ? T.which : T.none).join("\n"),
        buttons: list.map((r) => ({ id: `restaurant:${r.slug}`, title: r.name.slice(0, 24) })) })
        .catch((err) => log("warn", "send failed", { error: err.message }));
      return;
    }
    if (session.mode === "human") return drain(); // staff are answering
    const { tenantId, conversationId } = session;
    const say = (pair) => ({ text: pair[session.language === "en" ? 1 : 0] });
    let turn;
    if (event.kind === "voice" && (!session.voice || (!speech && !event.text))) turn = { messages: [say(T.noVoice)] };
    else if (event.kind === "voice" && !event.text) turn = { messages: [say(T.unheard)] };
    else {
      let connection;
      try {
        connection = await connectCore({ coreUrl, token: session.token });
        turn = await handleTurn({ session, core: connection, llm,
          message: { text: event.text, buttonId: event.buttonId, shared: event.shared === true } });
        if (event.kind === "voice" && turn.messages.length) {
          turn.messages[0].text = `${T.heard[turn.language === "en" ? 1 : 0]}: "${event.text}"\n\n${turn.messages[0].text}`;
        }
      } catch (err) {
        log("error", "agent failed", { conversationId, error: err.message, stack: err.stack });
        turn = { messages: [say(T.broken)] };
      } finally { await connection?.close().catch(() => {}); }
    }
    try {
      await core.reply({ tenantId, conversationId, state: turn.state, language: turn.language,
        messages: turn.messages.filter((m) => m.text).map((m) => ({ ...m,
          kind: voiceReplies && event.kind === "voice" ? "voice" : "text" })) });
    } catch (err) { log("error", "reply not stored", { conversationId, error: err.message }); }
    await drain();
  }

  let draining = null, again = false;
  /** Send everything that is due. Calls while busy join the running one. */
  function drain() {
    if (draining) { again = true; return draining; }
    draining = (async () => {
      do {
        again = false;
        const { messages } = await core.outbox({ channels: Object.keys(transports), limit: 50 });
        // Different chats side by side, one chat in order.
        const chats = new Map();
        for (const m of messages) {
          const key = `${m.channel}|${m.endpoint}|${m.externalId}`;
          chats.set(key, [...chats.get(key) ?? [], m]);
        }
        await Promise.all([...chats.values()].map(async (list) => { for (const m of list) await deliver(m); }));
        if (messages.length === 50) again = true;
      } while (again);
    })().catch((err) => log("warn", "outbox", { error: err.message })).finally(() => { draining = null; });
    return draining;
  }

  async function deliver(m) {
    const transport = transports[m.channel];
    let providerId;
    try { providerId = await transport.send(m); } catch (err) {
      log("warn", "send failed", { channel: m.channel, id: m.id, error: err.message });
      await core.sent({ id: m.id, error: err.message, retry: err.retry === true });
      return;
    }
    await core.sent({ id: m.id, providerId: providerId ?? null });
    if (m.kind === "voice" && speech) {
      try { await transport.sendVoice(m, await speech.toVoice(m.text, m.language)); } catch (err) {
        log("warn", "voice reply failed", { id: m.id, error: err.message }); // the text did arrive
      }
    }
  }
  /** Resolves when every message received so far has been answered. */
  const idle = () => Promise.all(queues.values());
  return { receive, drain, idle };
}
