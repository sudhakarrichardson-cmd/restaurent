// core-mcp HTTP API (vertical slice).
//
//   GET  /health
//   POST /api/auth/otp/request        { phone, tenantSlug }
//   POST /api/auth/otp/verify         { phone, tenantSlug, code } -> token
//   POST /api/auth/activation/redeem  { code, phone, otp, deviceInstallationId }
//   POST /api/tools/:tool             tool input JSON; Bearer token auth
//                                     (guest tools also accept tenantSlug)
//   GET  /api/orders/:id/status       polling status (Bearer token)
//   POST /pa/inbound                  PA Connector (HMAC, docs/pa-connector.md)
//   POST /channel/:action             chat gateway (HMAC, chat.mjs)
//   POST /payments/webhook            the payment company's signed messages
//   POST /mcp                         MCP for the chat agents (mcp.mjs);
//                                     takes a chat token only
//
// Every response uses the envelope { ok, data } | { ok, error: { code,
// message, details? } }. Tenant/role always come from the signed token
// (or guest slug resolution), never from request fields.
//
// Local demo: `npm run dev:core` (sets ALLOW_DEV_AUTH=1) boots in-process
// PGlite, applies migrations, seeds the fictional demo restaurant and
// prints phones + activation/invite codes. Without ALLOW_DEV_AUTH=1 there
// is no demo seed, no devOtp, no dev secret defaults and no wildcard CORS.
// With CORE_APP_DATABASE_URL /
// DATABASE_URL set it uses the pg driver instead (no auto-seed).
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { ApiError, allowDevAuth, verifyToken } from "./auth.mjs";
import { loginCodeSender, showsTestCodes } from "./login-codes.mjs";
import { createDb } from "./db.mjs";
import { seedDemo } from "./seed.mjs";
import {
  TOOLS, actorFromToken, dispatchTool,
  otpRequest, otpVerify, redeemActivationCode,
} from "./tools.mjs";
import { paInbound } from "./pa-connector.mjs";
import { channelCall } from "./chat.mjs";
import { chatActor, handleMcp } from "./mcp.mjs";
import "./operations.mjs";
import { paymentWebhook } from "./payments.mjs";

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: "core-mcp", msg, ...extra }));
}

// Finding 4: wildcard CORS only on explicit ALLOW_DEV_AUTH=1 (local demo,
// web app on a separate port). Otherwise reflect only origins listed in
// CORE_CORS_ORIGINS (comma-separated); unlisted origins get no ACAO header.
function corsOrigin(req) {
  if (allowDevAuth()) return "*";
  const origin = req?.headers?.origin;
  if (!origin) return null;
  const allowed = (process.env.CORE_CORS_ORIGINS ?? "")
    .split(",").map((v) => v.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function sendJson(req, res, status, body) {
  const origin = corsOrigin(req);
  res.writeHead(status, {
    "content-type": "application/json",
    ...(origin ? {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "content-type, authorization, idempotency-key",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      vary: "Origin",
    } : {}),
  });
  res.end(JSON.stringify(body));
}

const ok = (req, res, data, status = 200) => sendJson(req, res, status, { ok: true, data });
const fail = (req, res, err) => {
  const apiErr = err instanceof ApiError ? err : new ApiError("INTERNAL", "internal error", 500);
  if (apiErr.status >= 500) log("error", err?.message ?? "internal error", { stack: err?.stack });
  sendJson(req, res, apiErr.status, {
    ok: false,
    error: {
      code: apiErr.code, message: apiErr.message,
      ...(apiErr.details ? { details: apiErr.details } : {}),
    },
  });
};

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new ApiError("VALIDATION_ERROR", "request body too large", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req) {
  const text = await readRawBody(req);
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError("VALIDATION_ERROR", "request body must be JSON");
  }
  // Every endpoint takes a JSON object; arrays/scalars are malformed
  // input (400), never a downstream 500.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError("VALIDATION_ERROR", "request body must be a JSON object");
  }
  return parsed;
}

// Per-address request limits (fixed one-minute windows, per process). OTP
// requests are also limited per phone in the database; this stops one
// address from walking through many phones or codes. Off for the local demo
// (ALLOW_DEV_AUTH=1) unless options.rateLimits is given.
// CORE_TRUSTED_PROXIES = how many of our own proxies sit in front of Core.
// Only that many X-Forwarded-For entries, counted from the right, were
// written by us; anything further left can be forged by the caller.
export function clientAddress(req, trustedProxies = Number(process.env.CORE_TRUSTED_PROXIES || 0)) {
  const direct = req.socket.remoteAddress ?? "unknown";
  if (!(trustedProxies > 0)) return direct;
  const chain = String(req.headers["x-forwarded-for"] ?? "")
    .split(",").map((v) => v.trim()).filter(Boolean);
  return chain.at(-trustedProxies) ?? chain[0] ?? direct;
}

export function createRateLimiter(limits, now = Date.now) {
  let windowStart = 0;
  let counts = new Map();
  return (bucket, address) => {
    const t = now();
    if (t - windowStart >= 60_000) { windowStart = t; counts = new Map(); }
    const key = `${bucket}|${address}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > limits[bucket]) {
      throw new ApiError("RATE_LIMITED", "too many requests; please wait a minute", 429);
    }
  };
}

const defaultRateLimits = () => (allowDevAuth() ? null : {
  auth: Number(process.env.CORE_AUTH_RATE_PER_MINUTE || 30),
  api: Number(process.env.CORE_API_RATE_PER_MINUTE || 600),
});

function actorFromRequest(req) {
  const header = req.headers.authorization ?? "";
  if (!header) return null;
  return actorFromToken(verifyToken(header.replace(/^Bearer\s+/i, "")));
}

export function createCoreServer(options = {}) {
  let dbPromise = options.db ? Promise.resolve(options.db) : null;
  const getDb = () => {
    if (!dbPromise) {
      dbPromise = (async () => {
        const db = await createDb(options);
        if (db.kind === "pglite") {
          await db.migrate();
          if (allowDevAuth()) await seedDemo(db, { paConnector: process.env.PA_CONNECTOR_DEMO === "1" });
        }
        return db;
      })();
    }
    return dbPromise;
  };

  const rateLimits = options.rateLimits ?? defaultRateLimits();
  const limit = rateLimits ? createRateLimiter(rateLimits) : () => {};

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method === "OPTIONS") return sendJson(req, res, 204, {});
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(req, res, 200, {
          status: "ok", service: "core-mcp", phase: "vertical-slice", version: "0.1.0",
        });
      }
      if (req.method === "GET" && url.pathname === "/") {
        return ok(req, res, {
          service: "core-mcp", phase: "vertical-slice",
          endpoints: ["/health", "POST /api/auth/otp/request", "POST /api/auth/otp/verify",
            "POST /api/auth/activation/redeem", "POST /api/tools/:tool",
            "GET /api/orders/:id/status", "POST /pa/inbound", "POST /channel/:action", "POST /payments/webhook", "POST /mcp"],
          tools: Object.keys(TOOLS),
        });
      }
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") throw new ApiError("NOT_FOUND", "MCP is POST only here", 405);
        const actor = chatActor(req);
        return await handleMcp(await getDb(), actor, req, res, await readBody(req));
      }
      const channelMatch = url.pathname.match(/^\/channel\/([a-z]+)$/);
      if (req.method === "POST" && channelMatch) {
        // No per-address limit: every chat arrives from the one gateway,
        // which limits each sender.
        return ok(req, res, await channelCall(await getDb(), {
          action: channelMatch[1], headers: req.headers, rawBody: await readRawBody(req) }));
      }

      if (req.method === "POST" && url.pathname === "/payments/webhook") {
        // The signature is over the exact raw body.
        return ok(req, res, await paymentWebhook(await getDb(), {
          headers: req.headers, rawBody: await readRawBody(req) }));
      }

      const address = clientAddress(req);
      limit("api", address);
      if (url.pathname.startsWith("/api/auth/")
          || url.pathname === "/api/tools/redeem_activation_code") {
        limit("auth", address);
      }

      const db = await getDb();

      if (req.method === "POST" && url.pathname === "/api/auth/otp/request") {
        return ok(req, res, await otpRequest(db, await readBody(req)));
      }
      if (req.method === "POST" && url.pathname === "/api/auth/otp/verify") {
        return ok(req, res, await otpVerify(db, await readBody(req)));
      }
      if (req.method === "POST" && url.pathname === "/api/auth/activation/redeem") {
        return ok(req, res, await redeemActivationCode(db, await readBody(req)));
      }
      if (req.method === "POST" && url.pathname === "/pa/inbound") {
        // HMAC is over the exact raw body — parse only after reading it.
        const rawBody = await readRawBody(req);
        let input = {};
        if (rawBody.trim()) {
          try { input = JSON.parse(rawBody); } catch {
            throw new ApiError("VALIDATION_ERROR", "request body must be JSON");
          }
          if (input === null || typeof input !== "object"
              || Array.isArray(input)) {
            throw new ApiError(
              "VALIDATION_ERROR", "request body must be a JSON object");
          }
        }
        return ok(req, res, await paInbound(db, { headers: req.headers, rawBody, input }));
      }
      const toolMatch = url.pathname.match(/^\/api\/tools\/([a-z_]+)$/);
      if (req.method === "POST" && toolMatch) {
        const input = await readBody(req);
        if (req.headers["idempotency-key"] && !input.idempotencyKey) {
          input.idempotencyKey = req.headers["idempotency-key"];
        }
        return ok(req, res, await dispatchTool(db, actorFromRequest(req), toolMatch[1], input));
      }
      const statusMatch = url.pathname.match(/^\/api\/orders\/([0-9a-f-]{36})\/status$/i);
      if (req.method === "GET" && statusMatch) {
        const actor = actorFromRequest(req);
        if (!actor) throw new ApiError("UNAUTHENTICATED", "bearer token required", 401);
        return ok(req, res, await dispatchTool(db, actor, "order_status", { orderId: statusMatch[1] }));
      }
      return fail(req, res, new ApiError("NOT_FOUND", `no route: ${req.method} ${url.pathname}`, 404));
    } catch (err) {
      return fail(req, res, err);
    }
  });
  server.getDb = getDb;
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.CORE_MCP_PORT || 8787);
  loginCodeSender(); // stop now on a bad setting, not at the first login
  const db = await createDb();
  if (db.kind === "pglite" || process.env.RUN_MIGRATIONS === "1") {
    const migrations = await db.migrate();
    log("info", "migrations up to date", {
      db: db.kind, applied: migrations.applied, adopted: migrations.adopted,
    });
  }
  if (db.kind === "pglite" && allowDevAuth()) {
    const seed = await seedDemo(db, { paConnector: process.env.PA_CONNECTOR_DEMO === "1" });
    if (seed.paConnector) {
      console.log(`PA connector:      ${seed.paConnector.enabled ? "ENABLED" : "off (default)"} app_id=${seed.paConnector.appId} secret_env=${seed.paConnector.secretEnv}`);
    }
    if (!seed.alreadySeeded) {
      console.log("\n=== Demo restaurant (fictional, dev only) ===");
      console.log(`tenantSlug:        ${seed.tenantSlug}`);
      console.log(`phones:            ${JSON.stringify(seed.phones)}`);
      console.log(`activation code:   ${seed.activationCode}  (phone ${seed.phones.activationOwner})`);
      console.log(`staff invite code: ${seed.staffInviteCode}  (cashier, phone ${seed.phones.inviteCashier})`);
      console.log(showsTestCodes()
        ? "Login codes are shown on screen (ALLOW_DEV_AUTH=1, no LOGIN_CODE_SENDER).\n"
        : `Login codes are sent by ${loginCodeSender()}.\n`);
    }
  }
  createCoreServer({ db }).listen(port, () =>
    log("info", "listening", { port, db: db.kind }));
}
