// Reads skills/<agent>/SKILL.md: what each agent is for, and the tools it may
// use. Core decides again by role; this keeps each agent to its own job.
import { readFileSync } from "node:fs";

export const AGENTS = ["orchestrator", "order", "owner", "kitchen", "delivery",
  "inventory", "employee", "support", "reports"];

export const SKILLS = Object.fromEntries(AGENTS.map((name) => {
  const text = readFileSync(new URL(`../../../skills/${name}/SKILL.md`, import.meta.url), "utf8")
    .replaceAll("\r\n", "\n");
  const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  const tools = /^tools:[ ]*(.*)$/m.exec(front)[1].split(",").map((t) => t.trim()).filter(Boolean);
  return [name, { name, tools: new Set(tools), body: body.trim() }];
}));

/** The same connection, limited to one agent's tools. */
export function onlyTools(core, agent) {
  const allowed = SKILLS[agent].tools;
  return {
    ...core,
    tools: async () => (await core.tools()).filter((t) => allowed.has(t.name)),
    call: (name, args) => {
      if (!allowed.has(name)) throw new Error(`the ${agent} agent may not use ${name}`);
      return core.call(name, args);
    },
  };
}
