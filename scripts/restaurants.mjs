// Real restaurants: one file each in restaurants/, added or updated by
// npm run local:setup. Running it again updates the name, phone and website.
// Orders are never touched. The menu, hours and delivery details (`menu` in the
// file, in rupees) are written once. After that the owner's own changes count,
// except while `menu.sample` says they are made up: then an edit of the file
// replaces them, and so does removing that line, which makes them the real ones.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { ApiError, allowDevAuth } from "../services/core-mcp/src/auth.mjs";
import { normalizeEmail } from "../services/core-mcp/src/login-codes.mjs";
import { DEMO_PHONES } from "../services/core-mcp/src/seed.mjs";

const folder = new URL("../restaurants/", import.meta.url);
export const restaurantFiles = () => readdirSync(folder).filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(new URL(f, folder), "utf8")));

const paise = (rupees) => Math.round(rupees * 100);

export async function saveRestaurant(db, { slug, name, phone, branding, website, menu }) {
  const names = (menu?.items ?? []).filter((i) => i.name_te).map((i) => [i.name, i.name_te]);
  const words = { name, phone, ...(branding ? { branding } : {}),
    website: { ...website, ...(names.length ? { menu_names_te: Object.fromEntries(names) } : {}) } };
  return db.withAdmin(async (q) => {
    const [existing] = await q("SELECT id FROM restaurent.tenant WHERE slug = $1", [slug]);
    const id = existing?.id ?? randomUUID();
    if (existing) {
      await q("UPDATE restaurent.tenant SET display_name = $2 WHERE id = $1", [id, name]);
      await q(`UPDATE restaurent.tenant_config SET public_config = public_config || $2::jsonb,
                 config_version = config_version + 1, updated_at = now() WHERE tenant_id = $1`,
        [id, JSON.stringify(words)]);
    } else {
      await q("INSERT INTO restaurent.tenant (id, slug, display_name) VALUES ($1,$2,$3)", [id, slug, name]);
      await q("INSERT INTO restaurent.branch (tenant_id, name) VALUES ($1,'Main Branch')", [id]);
      await q("INSERT INTO restaurent.tenant_config (tenant_id, public_config) VALUES ($1,$2::jsonb)",
        [id, JSON.stringify({ slug, currency: "INR", timezone: "Asia/Kolkata", ...words,
          order_types: ["delivery", "takeaway"],
          payment_methods: ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"],
          modules: { website: true, web_ordering: false, manual_orders: false, scheduled_orders: false } })]);
    }
    const menuSaved = menu ? await saveMenu(q, id, menu) : false;
    return { slug, name, created: !existing, menuSaved, sample: Boolean(menu?.sample) };
  });
}

async function saveMenu(q, tenantId, menu) {
  const [{ public_config: now }] = await q(
    "SELECT public_config FROM restaurent.tenant_config WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
  const mark = createHash("sha256").update(JSON.stringify(menu)).digest("hex").slice(0, 16);
  const [any] = await q("SELECT 1 FROM restaurent.menu_item WHERE tenant_id = $1 LIMIT 1", [tenantId]);
  if (any && (!now.sample_menu || now.sample_menu === mark)) return false;

  // Archived, not deleted: earlier orders point to these dishes.
  await q("UPDATE restaurent.menu_item SET status = 'archived' WHERE tenant_id = $1", [tenantId]);
  await q("UPDATE restaurent.menu_session SET is_enabled = false WHERE tenant_id = $1", [tenantId]);
  const sessions = {};
  for (const [i, [meal, [from, to]]] of Object.entries(menu.hours).entries()) {
    const [old] = await q(`UPDATE restaurent.menu_session SET starts_at = $3, ends_at = $4, sort_order = $5,
        is_enabled = true WHERE tenant_id = $1 AND name = $2 RETURNING id`, [tenantId, meal, from, to, i]);
    sessions[meal] = old?.id ?? (await q(`INSERT INTO restaurent.menu_session
        (tenant_id, name, starts_at, ends_at, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [tenantId, meal, from, to, i]))[0].id;
  }
  for (const [i, item] of menu.items.entries()) {
    const [{ id }] = await q(`INSERT INTO restaurent.menu_item
        (tenant_id, name, description, category, is_veg, price_paise, gst_rate_bp, hsn_sac, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,500,'9963',$7) RETURNING id`,
      [tenantId, item.name, item.description ?? null, item.category, item.veg, paise(item.price), i]);
    for (const meal of item.meals ?? Object.keys(sessions))
      await q("INSERT INTO restaurent.menu_item_session (tenant_id, menu_item_id, session_id) VALUES ($1,$2,$3)",
        [tenantId, id, sessions[meal]]);
    for (const [n, [size, price]] of Object.entries(item.sizes ?? {}).entries())
      await q(`INSERT INTO restaurent.menu_variant (tenant_id, menu_item_id, name, price_paise, sort_order)
               VALUES ($1,$2,$3,$4,$5)`, [tenantId, id, size, paise(price), n]);
    for (const [extra, price] of Object.entries(item.extras ?? {}))
      await q("INSERT INTO restaurent.menu_addon (tenant_id, menu_item_id, name, price_paise) VALUES ($1,$2,$3,$4)",
        [tenantId, id, extra, paise(price)]);
  }

  const { charge, free_above: free, pincodes, areas } = menu.delivery;
  const next = { ...now,
    // No GST bill before the restaurant's own GST number is known.
    gst: now.gst ?? { enabled: false, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
    delivery: { ...now.delivery, flat_charge_paise: paise(charge),
      free_above_paise: free === null ? null : paise(free), service_pincodes: pincodes, service_areas: areas },
    minimum_order_paise: paise(menu.smallest_order), prep_minutes: menu.ready_in_minutes,
    modules: { ...now.modules, web_ordering: true, manual_orders: true } };
  // The website and the web shop show a notice while this is set.
  if (menu.sample) next.sample_menu = mark; else delete next.sample_menu;
  await q("UPDATE restaurent.tenant_config SET public_config = $2::jsonb WHERE tenant_id = $1",
    [tenantId, JSON.stringify(next)]);
  return true;
}

// The demo's made-up phone numbers as staff of a real restaurant, so its orders
// can be accepted and cooked on this computer. Never on a server: these numbers
// do not belong to the restaurant.
export async function addTestStaff(db, slug) {
  if (!allowDevAuth()) throw new ApiError("FORBIDDEN_SCOPE", "test staff are for a local computer only", 403);
  return db.withAdmin(async (q) => {
    const [{ id, branch_id: branch }] = await q(`SELECT t.id, b.id AS branch_id FROM restaurent.tenant t
      JOIN restaurent.branch b ON b.tenant_id = t.id WHERE t.slug = $1 ORDER BY b.created_at LIMIT 1`, [slug]);
    const [any] = await q("SELECT 1 FROM restaurent.membership WHERE tenant_id = $1 LIMIT 1", [id]);
    const roles = ["owner", "manager", "cashier", "chef", "delivery"];
    if (!any) for (const role of roles)
      await q(`INSERT INTO restaurent.membership (tenant_id, branch_id, user_id, phone_e164, role)
               VALUES ($1,$2,$3,$4,$5)`,
        [id, role === "owner" ? null : branch, randomUUID(), DEMO_PHONES[role], role]);
    if (process.env.DEMO_LOGIN_EMAIL)
      await q("UPDATE restaurent.membership SET email = $2 WHERE tenant_id = $1 AND phone_e164 = ANY($3)",
        [id, normalizeEmail(process.env.DEMO_LOGIN_EMAIL), roles.map((role) => DEMO_PHONES[role])]);
    return { added: !any };
  });
}
