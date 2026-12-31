# agent: understanding and the 9 agents

A library used by `services/gateway`; it has no process of its own.

- `understand.mjs`: dishes, numbers, times and requests from Telugu, Telugu in
  English letters, and English. Rules only, no account needed.
- `agents.mjs`: picks one of the 9 agents (order, owner, kitchen, delivery,
  inventory, employee, support, reports, plus the orchestrator) and runs a turn.
- `skills.mjs`: reads `skills/*/SKILL.md`; an agent can call only the tools
  listed there, and Core checks the person's role again.
- `core-client.mjs`: MCP client. The only way to reach data.
- `claude.mjs`: optional language model (`LLM_PROVIDER=claude`).

No database login, no provider secrets, no invented prices. Details:
[docs/chat-and-agents.md](../../docs/chat-and-agents.md).
