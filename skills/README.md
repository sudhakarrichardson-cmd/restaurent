# Skills — agent behaviour packs

One folder per v1 agent (§10A.0: 1 orchestrator + 8 specialists; marketing
and onboarding are optional later agents and get folders when authorised).
A Skill is behaviour + guardrails + which MCP tools it may call. It holds
**no credentials, no SQL, no prices** — truth comes only from MCP tool
results at runtime. One definition serves every tenant; per-tenant config
(`ai_agent:` switches, language, modules) decides what is on.

Phase 0 status: placeholder `SKILL.md` files stating purpose + guardrails.
Full Skill contracts (§10) are written with the contract pack / Phase 2.
