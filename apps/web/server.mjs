// Zero-dependency customer-web server: static SPA + /api proxy to Core.
// Proxying same-origin avoids CORS; the browser only ever calls /api/* here.
//   WEB_PORT (default 8080)   CORE_URL (default http://localhost:8787)
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, normalize, extname, sep } from "node:path";
import { loadSite, renderError, renderSite } from "./site.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };
const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  // Scripts only from this origin, so injected markup cannot run code and
  // read the login token. Restaurants may host logos and dish photos
  // elsewhere, hence https: for images.
  "content-security-policy": "default-src 'self'; script-src 'self'; "
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; "
    + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" };
const MAX_BODY_BYTES = 1_000_000; // same limit as Core

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json", ...SECURITY });
  res.end(JSON.stringify(obj));
}

// Core rate-limits per address, so tell it who is calling. Our entry goes
// last; run Core with CORE_TRUSTED_PROXIES=1 (plus one per load balancer).
const forwardedFor = (req) =>
  [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ");

// The restaurant's public website: a finished page, so that search engines
// and WhatsApp link previews can read it too.
async function site(req, res, coreUrl, slug, lang) {
  let status = 200, html;
  try {
    html = renderSite(await loadSite({ coreUrl, slug, forwardedFor: forwardedFor(req) }), { lang });
  } catch (e) {
    status = e.status === 404 ? 404 : 503;
    if (status === 503)
      console.error(JSON.stringify({ level: "error", service: "web", msg: "website not available",
        coreUrl, cause: e.cause?.code || e.message }));
    html = renderError(status, lang);
  }
  res.writeHead(status, { "content-type": MIME[".html"], "cache-control": "no-cache", ...SECURITY });
  res.end(req.method === "HEAD" ? undefined : html);
}

async function proxy(req, res, coreUrl) {
  const target = new URL(req.url, coreUrl);
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES)
      return sendJson(res, 413, { ok: false,
        error: { code: "VALIDATION_ERROR", message: "request body too large" } });
    chunks.push(c);
  }
  const body = Buffer.concat(chunks);
  const headers = { "content-type": req.headers["content-type"] || "application/json",
    "x-forwarded-for": forwardedFor(req) };
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  let upstream;
  try {
    upstream = await fetch(target, { method: req.method, headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
      signal: AbortSignal.timeout(15000) });
  } catch (e) {
    // The internal address and cause go to our log, never to the browser.
    console.error(JSON.stringify({ level: "error", service: "web", msg: "core unreachable",
      coreUrl, cause: e.cause?.code || e.message }));
    return sendJson(res, 502, { ok: false, data: null,
      error: { code: "CORE_UNREACHABLE", message: "The restaurant system is not reachable right now" } });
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
        return sendJson(res, 200, { status: "ok", service: "web" });
      if (path.startsWith("/api/")) return await proxy(req, res, coreUrl);
      if (req.method !== "GET" && req.method !== "HEAD")
        return sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: req.method } });
      const sitePath = path.match(/^\/site\/([^/]+)\/?$/);
      if (sitePath)
        return await site(req, res, coreUrl, sitePath[1],
          url.searchParams.get("lang") === "te" ? "te" : "en");
      // SPA routes: / and /r/<tenantSlug> serve the shell.
      const rel = (path === "/" || path.startsWith("/r/")) ? "index.html" : path.slice(1);
      const file = normalize(join(root, rel));
      const denied = /(^|\/)(.*\.mjs|package\.json|.*\.md)$/.test(rel);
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
      if (e instanceof URIError)
        return sendJson(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "bad address" } });
      console.error(JSON.stringify({ level: "error", service: "web", msg: String(e?.stack || e) }));
      sendJson(res, 500, { ok: false, error: { code: "WEB_ERROR", message: "internal error" } });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.WEB_PORT || process.env.PORT || 8080);
  const coreUrl = process.env.CORE_URL || "http://localhost:8787";
  createWebServer({ coreUrl }).listen(port, () =>
    console.log(JSON.stringify({ level: "info", service: "web", msg: "listening", port, coreUrl })));
}
