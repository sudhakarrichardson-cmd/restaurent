// Real restaurants: one file each in restaurants/, added or updated by
// npm run local:setup. Online ordering starts switched off, because a menu
// with prices and meal times has to come first. Running it again updates the
// name, phone and website, and leaves menu, orders and other settings alone.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

const folder = new URL("../restaurants/", import.meta.url);
export const restaurantFiles = () => readdirSync(folder).filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(new URL(f, folder), "utf8")));

export async function saveRestaurant(db, { slug, name, phone, branding, website }) {
  const words = { name, phone, website, ...(branding ? { branding } : {}) };
  return db.withAdmin(async (q) => {
    const [existing] = await q("SELECT id FROM restaurent.tenant WHERE slug = $1", [slug]);
    if (existing) {
      await q("UPDATE restaurent.tenant SET display_name = $2 WHERE id = $1", [existing.id, name]);
      await q(`UPDATE restaurent.tenant_config SET public_config = public_config || $2::jsonb,
                 config_version = config_version + 1, updated_at = now() WHERE tenant_id = $1`,
        [existing.id, JSON.stringify(words)]);
      return { slug, name, created: false };
    }
    const id = randomUUID();
    await q("INSERT INTO restaurent.tenant (id, slug, display_name) VALUES ($1,$2,$3)", [id, slug, name]);
    await q("INSERT INTO restaurent.branch (tenant_id, name) VALUES ($1,'Main Branch')", [id]);
    await q("INSERT INTO restaurent.tenant_config (tenant_id, public_config) VALUES ($1,$2::jsonb)",
      [id, JSON.stringify({ slug, currency: "INR", timezone: "Asia/Kolkata", ...words,
        order_types: ["delivery", "takeaway"],
        payment_methods: ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"],
        modules: { website: true, web_ordering: false, manual_orders: false, scheduled_orders: false } })]);
    return { slug, name, created: true };
  });
}
