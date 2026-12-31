// The agents' connection to Core for one message: MCP with the short-lived
// token Core issued for this person and this message. No database, no secret.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export class ToolError extends Error {
  constructor({ code, message, details }) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export async function connectCore({ coreUrl, token }) {
  const headers = { Authorization: `Bearer ${token}` };
  const client = new Client({ name: "restaurent-agent", version: "0.2.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", coreUrl),
    { requestInit: { headers } }));
  return {
    tools: async () => (await client.listTools()).tools,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const data = JSON.parse(result.content?.[0]?.text ?? "{}");
      if (result.isError) throw new ToolError(data.error ?? { code: "INTERNAL", message: "tool failed" });
      return data;
    },
    // Not an MCP tool, so no model can reach it. Core checks the person's
    // own message before it does anything.
    async confirm(confirmationId, accept) {
      const res = await fetch(new URL("/api/tools/confirm_action", coreUrl), {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ confirmationId, accept }), signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json();
      if (!body.ok) throw new ToolError(body.error);
      return body.data;
    },
    close: () => client.close(),
  };
}
