// Optional: let Claude do the talking (LLM_PROVIDER=claude). It gets one
// agent's skill and that agent's MCP tools, nothing else. It cannot confirm
// anything, and bills and changes are still worded by code. Whenever it fails,
// refuses or names an amount no tool gave, the rules answer instead.
import Anthropic from "@anthropic-ai/sdk";
import { SKILLS } from "./skills.mjs";
import { ToolError } from "./core-client.mjs";

const MAX_STEPS = 6;

/** Every rupee amount in the text must come from a tool result of this turn. */
export function onlyKnownAmounts(text, results) {
  const known = new Set();
  (function walk(v, key) {
    if (typeof v === "number" && /paise$/i.test(key ?? "")) known.add(v);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k);
  })(results);
  const named = [...text.matchAll(/(?:₹|\bRs\.?|\bINR|రూ\.?)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:rupees|rupayalu|రూపాయలు|రూపాయల)/gi)];
  return named.every((m) => known.has(Math.round(Number((m[1] ?? m[2]).replaceAll(",", "")) * 100)));
}

export function createClaude({ log = () => {}, client = new Anthropic({ timeout: 25_000, maxRetries: 1 }),
  model = process.env.LLM_MODEL || "claude-opus-5-6" } = {}) {
  return async function answer({ agent, tools: core, session, text, language, now }) {
    try {
      const tools = (await core.tools()).map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const messages = [];
      for (const h of session.history ?? []) {
        if (!h.text) continue;
        const role = h.from === "person" ? "user" : "assistant";
        if (messages.at(-1)?.role === role) messages.at(-1).content += `\n${h.text}`;
        else if (messages.length || role === "user") messages.push({ role, content: h.text });
      }
      if (messages.at(-1)?.role === "user") messages.at(-1).content += `\n${text}`;
      else messages.push({ role: "user", content: text });
      const results = [];
      for (let step = 0; step < MAX_STEPS; step++) {
        const response = await client.beta.messages.create({
          model, max_tokens: 4000, output_config: { effort: "low" }, cache_control: { type: "ephemeral" },
          betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          system: [{ type: "text", text: `${SKILLS[agent].body}\n\nAmounts in tools are in paise: 100 paise = ₹1. Write amounts as ₹.` },
            { type: "text", text: `Restaurant: ${session.restaurant}. The person's role: ${session.role}. Answer in ${language === "te" ? "Telugu script" : "English"}. Time now: ${new Date(now).toISOString()} (UTC).` }],
          tools, messages,
        });
        if (response.stop_reason === "end_turn") {
          const said = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
          if (!said || !onlyKnownAmounts(said, results)) {
            log("warn", "language model answer not used", { agent, reason: said ? "amount not from a tool" : "empty" });
            return null;
          }
          return { text: said.slice(0, 3500) };
        }
        if (response.stop_reason !== "tool_use") {
          log("warn", "language model stopped", { agent, reason: response.stop_reason });
          return null;
        }
        messages.push({ role: "assistant", content: response.content });
        const content = [];
        for (const use of response.content.filter((b) => b.type === "tool_use")) {
          let result, failed = false;
          try { result = await core.call(use.name, use.input ?? {}); } catch (err) {
            failed = true;
            result = err instanceof ToolError ? { error: err.code, message: err.message, details: err.details } : { error: "not allowed" };
          }
          // The question goes to the person now, in our own words.
          if (result.needsConfirmation) return { proposal: result };
          results.push(result);
          content.push({ type: "tool_result", tool_use_id: use.id, content: JSON.stringify(result), is_error: failed });
        }
        messages.push({ role: "user", content });
      }
      log("warn", "language model used too many steps", { agent });
    } catch (err) {
      log("warn", "language model failed", { agent, error: err.message });
    }
    return null;
  };
}
