// Zero-dependency static server for the Phase 0 web hello.
// Slice build replaces this with the Vite build output behind the host/CDN.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export function createWebServer() {
  return createServer(async (req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      const html = await readFile(join(here, "index.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } else if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "web", phase: "phase-0-hello" }));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.WEB_PORT || 8080);
  createWebServer().listen(port, () =>
    console.log(JSON.stringify({ level: "info", service: "web", msg: "listening", port })));
}
