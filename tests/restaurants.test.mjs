// Real restaurants from restaurants/: created once, updated after, isolated
// from the demo, and shown on the website without a menu or ordering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { renderSite } from "../apps/web/site.mjs";
import { restaurantFiles, saveRestaurant } from "../scripts/restaurants.mjs";
import { createDb } from "../services/core-mcp/src/db.mjs";
import { getTenantConfig, menuBrowse } from "../services/core-mcp/src/tools.mjs";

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
    for (const r of restaurantFiles()) {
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
