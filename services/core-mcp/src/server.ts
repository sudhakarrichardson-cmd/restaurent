// TypeScript target shape of src/server.mjs — UNCOMPILED in Phase 0 (no tsc
// on the build VM; toolchain pinned at Phase 0 exit, ADR 0001). Kept beside
// the runnable .mjs so the TS migration is a rename + types, not a rewrite.
// When pinned: strict tsconfig, Fastify, @modelcontextprotocol/sdk
// Streamable HTTP transport on POST /mcp, JWT verification middleware,
// tenant/role resolution from Core membership tables (never from arguments).

export interface HealthResponse {
  status: "ok";
  service: "core-mcp";
  phase: string;
  version: string;
}

export function health(): HealthResponse {
  return { status: "ok", service: "core-mcp", phase: "phase-0-hello", version: "0.0.0" };
}

// TODO(phase-0-exit): bootstrap() — build Fastify app, register /health,
// mount MCP Streamable HTTP handler, verify Supabase JWT, resolve
// tenant/branch/role scopes, audit-log every tool call (§10A.0 guardrails).
