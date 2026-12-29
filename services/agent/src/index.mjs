// Agent runtime Phase 0 hello stub. No LLM, no tools, no DB — by design.
console.log(JSON.stringify({
  ts: new Date().toISOString(), level: "info", service: "agent",
  msg: "phase-0 hello: orchestrator + 8 specialists arrive in Phase 2; MCP-only truth, no DB access",
}));
