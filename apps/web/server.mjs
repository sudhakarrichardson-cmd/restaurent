// Zero-dependency customer-web server: static SPA + /api proxy to Core.
// Proxying same-origin avoids CORS; the browser only ever calls /api/* here.
//   WEB_PORT (default 8080)   CORE_URL (default http://localhost:8787)
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname, sep } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };
const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
  "x-frame-options": "SAMEORIGIN" };

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json", ...SECURITY });
  res.end(JSON.stringify(obj));
}

async function proxy(req, res, coreUrl) {
  const target = new URL(req.url, coreUrl);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const headers = { "content-type": req.headers["content-type"] || "application/json" };
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  let upstream;
  try {
    upstream = await fetch(target, { method: req.method, headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
      signal: AbortSignal.timeout(15000) });
  } catch (e) {
    // Envelope-shaped 502 so the UI can show a plain error / fall back to SAMPLE.
    return sendJson(res, 502, { ok: false, data: null,
      error: { code: "CORE_UNREACHABLE", message: `Core API unreachable at ${coreUrl}: ${e.cause?.code || e.message}` } });
  }
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") || "application/json",
    "cache-control": "no-store", ...SECURITY });
  res.end(buf);
}

export function createWebServer({ coreUrl = process.env.CORE_URL || "http://localhost:8787",
                                  root = here } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const path = decodeURIComponent(url.pathname);
      if (path === "/health")
        return sendJson(res, 200, { status: "ok", service: "web", coreUrl });
      if (path.startsWith("/api/")) return await proxy(req, res, coreUrl);
      if (req.method !== "GET" && req.method !== "HEAD")
        return sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: req.method } });
      // SPA routes: / and /r/<tenantSlug> serve the shell.
      const rel = (path === "/" || path.startsWith("/r/")) ? "index.html" : path.slice(1);
      const file = normalize(join(root, rel));
      const denied = /(^|\/)(server\.mjs|package\.json|.*\.test\.mjs|.*\.md)$/.test(rel);
      if (denied || (!file.startsWith(root + sep) && file !== join(root, "index.html")))
        return sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: path } });
      let data;
      try {
        if (!(await stat(file)).isFile()) throw new Error("not a file");
        data = await readFile(file);
      } catch {
        return sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: path } });
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream",
        "cache-control": extname(file) === ".html" ? "no-cache" : "public, max-age=300",
        ...SECURITY });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: { code: "WEB_ERROR", message: String(e?.message || e) } });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.WEB_PORT || process.env.PORT || 8080);
  const coreUrl = process.env.CORE_URL || "http://localhost:8787";
  createWebServer({ coreUrl }).listen(port, () =>
    console.log(JSON.stringify({ level: "info", service: "web", msg: "listening", port, coreUrl })));
}
