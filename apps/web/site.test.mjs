// Public website: rendering, escaping, opening hours, errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openingState, renderSite } from "./site.mjs";
import { createWebServer } from "./server.mjs";
import { sampleTool } from "./sample-data.js";

const at = (hhmm) => new Date(`2026-12-30T${hhmm}:00+05:30`);
const sample = async (change = () => {}) => {
  const site = { slug: "demo", config: await sampleTool("get_tenant_config"), menu: await sampleTool("menu_browse") };
  site.config.public.website = { story: "First.\n\nSecond.", story_te: "మొదటిది", address: "1 Main Rd\nKavali" };
  change(site.config.public, site);
  return site;
};

test("shows story, menu, hours, address, phone and the order link", async () => {
  const html = renderSite(await sample(), { now: at("12:00") });
  for (const part of ["<p>First.</p><p>Second.</p>", "Chicken Biryani", "₹220", "7 am – 11 am", "1 Main Rd<br>Kavali",
    'href="tel:+919440000000"', 'href="/r/demo?lang=en"', "Open now", "google.com/maps/search"])
    assert.ok(html.includes(part), part);
  const te = renderSite(await sample(), { lang: "te" });
  assert.ok(te.includes("మొదటిది") && te.includes('href="/r/demo?lang=te"') && te.includes("1 Main Rd"));
});

test("leaves out what is not set, and ordering when it is off", async () => {
  const html = renderSite(await sample((p) => { delete p.website; delete p.phone; p.modules.web_ordering = false; }));
  for (const part of ["Our story", "Get directions", "tel:", "/r/demo", "Order online", "undefined", "null"])
    assert.ok(!html.includes(part), part);
  assert.ok(html.includes("Masala Dosa"));
});

test("restaurant text cannot become markup", async () => {
  const bad = `</script><img src=x onerror=alert(1)>"'`;
  const html = renderSite(await sample((p, site) => {
    p.name = bad; p.website = { story: bad, address: bad, tagline: bad, hero_photo_url: bad, map_url: bad };
    site.menu.items[0].name = bad; site.menu.items[0].category = bad;
  }));
  assert.ok(!html.includes("<img src=x"));
  assert.equal(html.split("</script>").length, 2);
});

test("opening state: touching meals join, gaps close, past midnight stays open", () => {
  const zone = "Asia/Kolkata", m = (from, to) => ({ from: from * 60, to: to * 60 });
  const day = [m(7, 11), m(11, 15), m(18, 23)];
  assert.deepEqual(openingState(day, at("10:59"), zone), { open: true, until: 900 });
  assert.deepEqual(openingState(day, at("15:00"), zone), { open: false, opens: 1080 });
  assert.deepEqual(openingState(day, at("23:30"), zone), { open: false, opens: 420 });
  assert.deepEqual(openingState([m(18, 25)], at("00:30"), zone), { open: true, until: 1500 });
  assert.deepEqual(openingState([m(0, 24)], at("03:00"), zone), { open: true, until: null });
  assert.equal(openingState([], at("03:00"), zone), null);
});

test("server: page, unknown restaurant 404, switched off 404, Core down 503, code not served", async () => {
  const core = createServer(async (req, res) => {
    let text = ""; for await (const c of req) text += c;
    const { tenantSlug } = JSON.parse(text);
    const known = tenantSlug !== "nope";
    const data = known && await sampleTool(req.url.split("/").pop());
    if (tenantSlug === "off" && data.public) data.public.modules.website = false;
    res.writeHead(known ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(known ? { ok: true, data } : { ok: false, error: { code: "NOT_FOUND", message: "x" } }));
  });
  const start = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${s.address().port}`)));
  const web = createWebServer({ coreUrl: await start(core) }), dead = createWebServer({ coreUrl: "http://127.0.0.1:1" });
  const base = await start(web), deadBase = await start(dead);
  try {
    const page = await fetch(`${base}/site/demo?lang=te`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
    assert.match(await page.text(), /<html lang="te">/);
    for (const [url, status] of [[`${base}/site/nope`, 404], [`${base}/site/off`, 404], [`${deadBase}/site/demo`, 503],
      [`${base}/site.mjs`, 404], [`${base}/site.css`, 200], [`${base}/fonts/baloo-tammudu-2-telugu.woff2`, 200]])
      assert.equal((await fetch(url)).status, status, url);
  } finally { for (const s of [core, web, dead]) s.close(); }
});
