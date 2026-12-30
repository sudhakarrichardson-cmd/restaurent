// Phase 0 smoke tests — node:test, zero dependencies.
// Proves the hello-worlds boot and answer; proves nothing about business
// logic (there is none yet). Contract/RLS tests arrive with their owners.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { createWebServer } from "../apps/web/server.mjs";

process.env.ALLOW_DEV_AUTH = "1"; // local demo opt-in (dev seed/devOtp)

let core, web, coreBase, webBase;
before(async () => {
  core = createCoreServer();
  web = createWebServer();
  await Promise.all([
    new Promise((r) => core.listen(0, "127.0.0.1", r)),
    new Promise((r) => web.listen(0, "127.0.0.1", r)),
  ]);
  coreBase = `http://127.0.0.1:${core.address().port}`;
  webBase = `http://127.0.0.1:${web.address().port}`;
});
after(() => { core.close(); web.close(); });

test("core-mcp GET /health", async () => {
  const res = await fetch(`${coreBase}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.equal(body.service, "core-mcp");
  assert.equal(body.phase, "vertical-slice");
});

test("core-mcp POST /mcp transport not implemented yet (tools via /api/tools)", async () => {
  const res = await fetch(`${coreBase}/mcp`, { method: "POST", body: "{}" });
  assert.equal(res.status, 501);
  const body = await res.json();
  assert.equal(body.error.code, -32601);
});

test("core-mcp unknown route is 404 JSON", async () => {
  const res = await fetch(`${coreBase}/nope`);
  assert.equal(res.status, 404);
});

test("web app serves customer ordering page", async () => {
  const res = await fetch(`${webBase}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Order food|Ruchi Counter/);
  assert.match(html, /theme-color/);
});
