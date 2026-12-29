// core-mcp Phase 0 hello server — Node built-ins only, zero dependencies.
// Target: TypeScript (strict) + Fastify-class framework + official MCP SDK
// over Streamable HTTP (ADR 0001). This file proves boot + /health + honest
// 501 on /mcp; it implements NO business tools and touches NO database.
import { createServer } from "node:http";

function log(level, msg, extra = {}) {
  // Structured JSON logs from day 1 (docs/operations/ci-cd-observability.md).
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: "core-mcp", msg, ...extra }));
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createCoreServer() {
  return createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", service: "core-mcp", phase: "phase-0-hello", version: "0.0.0" });
    } else if (req.method === "GET" && url.pathname === "/") {
      sendJson(res, 200, { service: "core-mcp", phase: "phase-0-hello", endpoints: ["/health", "POST /mcp (501 until contract pack lands)"] });
    } else if (req.method === "POST" && url.pathname === "/mcp") {
      // JSON-RPC shaped refusal: no tools exist until the contract pack
      // (Specialist C) + security ADR land. Never fake a tool result.
      sendJson(res, 501, { jsonrpc: "2.0", id: null, error: { code: -32601, message: "MCP tools not implemented in Phase 0 scaffold" } });
    } else {
      sendJson(res, 404, { error: "not_found", path: url.pathname });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.CORE_MCP_PORT || 8787);
  createCoreServer().listen(port, () => log("info", "listening", { port }));
}
