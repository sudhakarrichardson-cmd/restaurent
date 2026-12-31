// The agents' only door into Core: MCP over Streamable HTTP, stateless.
// Accepts just the ten-minute token Core issued for one chat message, and
// offers just the tools that person's role may use in a chat.
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { ApiError, verifyToken } from "./auth.mjs";
import { actorFromToken, dispatchTool } from "./tools.mjs";
import { CHAT_TOOLS, chatToolsFor } from "./chat.mjs";

export function chatActor(req) {
  const actor = actorFromToken(verifyToken(
    (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")));
  if (!actor.chat) throw new ApiError("UNAUTHENTICATED", "a chat token is required", 401);
  return actor;
}

export async function handleMcp(db, actor, req, res, body) {
  const server = new Server({ name: "restaurent-core", version: "0.2.0" },
    { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools: chatToolsFor(actor.role) }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    const answer = (data, isError = false) =>
      ({ content: [{ type: "text", text: JSON.stringify(data) }], isError });
    try {
      // confirm_action is deliberately not here: see chat.mjs.
      if (!Object.hasOwn(CHAT_TOOLS, params.name)) {
        throw new ApiError("NOT_FOUND", `unknown tool: ${params.name}`, 404);
      }
      return answer(await dispatchTool(db, actor, params.name, params.arguments ?? {}));
    } catch (err) {
      if (!(err instanceof ApiError)) {
        console.error(JSON.stringify({ level: "error", service: "core-mcp", msg: err?.message, stack: err?.stack }));
      }
      const known = err instanceof ApiError && err.status < 500;
      return answer({ error: { code: known ? err.code : "INTERNAL",
        message: known ? err.message : "internal error",
        ...(known && err.details ? { details: err.details } : {}) } }, true);
    }
  });
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
