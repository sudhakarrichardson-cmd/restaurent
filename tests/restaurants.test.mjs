// Real restaurants from restaurants/: created once, updated after, isolated
// from the demo, and shown on the website; the menu goes in once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { renderSite } from "../apps/web/site.mjs";
import { addTestStaff, restaurantFiles, saveRestaurant } from "../scripts/restaurants.mjs";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";
import { createCoreServer } from "../services/core-mcp/src/server.mjs";
import { getTenantConfig, menuBrowse } from "../services/core-mcp/src/tools.mjs";

process.env.ALLOW_DEV_AUTH = "1";
const photo = (p) => p?.startsWith("/photos/") ? [p] : [];
test("restaurant files point to photos that exist", () => {
  for (const { website: w } of restaurantFiles())
    for (const p of [w.hero_photo_url, w.story_photo_url, ...(w.dishes ?? []).map((d) => d.photo_url)].flatMap(photo))
      assert.ok(existsSync(new URL(`../apps/web${p}`, import.meta.url)), p);
});

test("each restaurant is created, updated without losing settings, and shown", async () => {
  const db = await createDb({});
  try {
    await db.migrate();
    for (const { menu: _menu, ...r } of restaurantFiles()) {
      assert.equal((await saveRestaurant(db, r)).created, true);
      await db.withAdmin((q) => q(`UPDATE restaurent.tenant_config SET public_config = public_config || '{"prep_minutes":33}'`));
      assert.equal((await saveRestaurant(db, { ...r, name: "New name" })).created, false);
      const config = await getTenantConfig(db, null, { tenantSlug: r.slug });
      assert.equal(config.public.name, "New name");
      assert.equal(config.public.prep_minutes, 33);
      const menu = await menuBrowse(db, null, { tenantSlug: r.slug });
      const html = renderSite({ slug: r.slug, config, menu });
      assert.ok(html.includes(r.website.dishes[0].name) && html.includes("tel:" + r.website.more_phones[0]));
      assert.ok(!html.includes("Order online") && !html.includes("undefined") && !html.includes("₹"));
      assert.ok(renderSite({ slug: r.slug, config, menu }, { lang: "te" }).includes(`<h1>${r.website.name_te}`));
    }
  } finally { await db.close(); }
});

test("the sample menu takes an order, and the real one replaces it without losing it", async () => {
  const db = await createDb({});
  const server = createCoreServer({ db });
  try {
    await db.migrate();
    const r = restaurantFiles().find((x) => x.slug === "rkdhaba");
    r.menu.sample = "test"; // also after the real menu is in
    const tenantSlug = r.slug;
    await saveRestaurant(db, { ...r, menu: undefined }); // set up before there was a menu
    assert.equal((await saveRestaurant(db, r)).menuSaved, true);
    assert.equal((await saveRestaurant(db, r)).menuSaved, false);
    assert.equal((await addTestStaff(db, tenantSlug)).added, true);
    assert.equal((await addTestStaff(db, tenantSlug)).added, false);

    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const call = async (path, body, token) => (await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } })).json();
    const login = async (phone) => {
      const { data } = await call("auth/otp/request", { phone, tenantSlug });
      return (await call("auth/otp/verify", { phone, tenantSlug, code: data.devOtp })).data.token;
    };
    const page = async (lang) => renderSite({ slug: tenantSlug,
      config: await getTenantConfig(db, null, { tenantSlug }), menu: await menuBrowse(db, null, { tenantSlug }) }, { lang });
    const html = await page("en");
    for (const part of ["Order online", "Test page", "₹329", "Musunuru", "/photos/rkdhaba-naan.jpg"])
      assert.ok(html.includes(part), part);
    assert.ok(!html.includes("GST"));
    assert.ok((await page("te")).includes("మటన్ బిర్యానీ"));

    const { items } = await menuBrowse(db, null, { tenantSlug });
    assert.equal(items.length, r.menu.items.length);
    const curry = items.find((i) => i.name === "Mutton Curry");
    const customer = await login("+919000000021");
    const order = (qty, address) => call("tools/order_place", { lines: [{ itemId: curry.id, qty }], orderType: "delivery",
      paymentMethod: "cash_on_delivery", customerName: "Test", address: { line1: "1 Test Street", ...address },
      idempotencyKey: `test-${qty}-${address.pincode}` }, customer);
    const placed = await order(1, { city: "Musunuru", pincode: "524201" });
    assert.equal(placed.data?.totalPaise, 29900 + 4000, JSON.stringify(placed.error));
    assert.equal((await order(3, { city: "Musunuru", pincode: "524201" })).data.totalPaise, 3 * 29900);
    assert.equal((await order(1, { city: "Nellore", pincode: "524001" })).ok, false);
    const cashier = await login(DEMO_PHONES.cashier);
    const { orderId } = placed.data;
    const accepted = await call("tools/order_accept", { orderId }, cashier);
    assert.equal(accepted.data?.state, "accepted", JSON.stringify(accepted.error));

    const real = structuredClone(r);
    delete real.menu.sample;
    real.menu.items = [{ category: "Curries", name: "Mutton Curry", veg: false, price: 310.5 }];
    real.menu.hours = { dinner: ["18:00", "22:30"] };
    assert.equal((await saveRestaurant(db, real)).menuSaved, true);
    const live = await page("en");
    assert.ok(live.includes("₹310.50") && live.includes("6 pm – 10:30 pm"));
    for (const gone of ["Test page", "Chicken Curry", "Lunch"]) assert.ok(!live.includes(gone), gone);
    const kept = await call("tools/order_status", { orderId }, customer);
    assert.equal(kept.data?.items[0].name, "Mutton Curry");
    real.menu.items[0].price = 1; // from now on the owner's prices count
    assert.equal((await saveRestaurant(db, real)).menuSaved, false);
  } finally { server.close(); await db.close(); }
});
