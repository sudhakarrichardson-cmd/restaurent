// Demo data for the Phase 3 modules: stock, suppliers, tables, shifts, tasks.
// Runs once per demo restaurant, also for one that was made before Phase 3.
const SUPPLIERS = [["Sri Balaji Traders", "+919000000051"], ["Kavali Dairy", "+919000000052"]];
// name, unit, on hand, low level, usual buy, bought price (paise), supplier, { dish or dish|size: amount }
const STOCK = [
  // One plate more and this one is low, so the alert is easy to see.
  ["Paneer", "kg", 2.1, 2, 5, 32000, 1, { "Paneer Butter Masala": 0.2 }],
  ["Dosa batter", "kg", 20, 5, 15, 6000, 0, { "Masala Dosa": 0.2 }],
  ["Chicken", "kg", 15, 4, 10, 22000, 0, { "Chicken Biryani": 0.25, "Chicken Biryani|Family Pack": 0.75 }],
  ["Basmati rice", "kg", 40, 10, 25, 9500, 0, {
    "Veg Biryani": 0.15, "Veg Biryani|Family Pack": 0.45, "Chicken Biryani": 0.15, "Chicken Biryani|Family Pack": 0.45 }],
  ["Milk", "l", 25, 8, 20, 6200, 1, { "Filter Coffee": 0.12, "Sweet Lassi": 0.2 }],
  ["Takeaway box", "pc", 300, 100, 200, 450, 0, {}],
];
const TABLES = [["T1", 2], ["T2", 2], ["T3", 4], ["T4", 4], ["T5", 6]];

export async function seedOperations(q, tenantId) {
  // Not there on a schema from before Phase 3 (the migration tests).
  const [{ ready }] = await q("SELECT to_regclass('restaurent.offline_conflict') IS NOT NULL AS ready");
  if (!ready) return;
  const switched = await q(
    `UPDATE restaurent.tenant_config SET config_version = config_version + 1,
       public_config = public_config || jsonb_build_object(
         'modules', public_config->'modules' || '{"inventory":true,"employee":true,"table_reservations":true,"online_payment":true,"offline_orders":true}'::jsonb)
      WHERE tenant_id = $1 AND public_config->'modules'->'employee' IS NULL
        AND jsonb_typeof(public_config->'modules') = 'object' RETURNING tenant_id`, [tenantId]);
  if (!switched.length) return;
  const [branch] = await q("SELECT id FROM restaurent.branch WHERE tenant_id = $1 ORDER BY created_at LIMIT 1", [tenantId]);
  if (!branch) return;

  const suppliers = [];
  for (const [name, phone] of SUPPLIERS) {
    suppliers.push((await q(
      "INSERT INTO restaurent.supplier (tenant_id, name, phone) VALUES ($1,$2,$3) RETURNING id",
      [tenantId, name, phone]))[0].id);
  }
  for (const [name, unit, qty, low, reorder, price, supplier, uses] of STOCK) {
    const [{ id }] = await q(
      `INSERT INTO restaurent.stock_item
         (tenant_id, branch_id, name, unit, qty_on_hand, low_stock_level, reorder_qty, supplier_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [tenantId, branch.id, name, unit, qty, low, reorder, suppliers[supplier]]);
    await q(
      `INSERT INTO restaurent.stock_movement
         (tenant_id, branch_id, stock_item_id, kind, qty, balance_after, reason, dedupe_key)
       VALUES ($1,$2,$3::uuid,'count',$4,$4,'opening stock','opening:' || $3::uuid)`, [tenantId, branch.id, id, qty]);
    await q(
      "INSERT INTO restaurent.stock_cost (stock_item_id, tenant_id, branch_id, bought_price_paise) VALUES ($1,$2,$3,$4)",
      [id, tenantId, branch.id, price]);
    for (const [key, amount] of Object.entries(uses)) {
      const [dish, size = null] = key.split("|");
      await q(
        `INSERT INTO restaurent.menu_stock_use (tenant_id, branch_id, menu_item_id, variant_id, stock_item_id, qty)
         SELECT $1, $2, i.id, v.id, $3, $4 FROM restaurent.menu_item i
           LEFT JOIN restaurent.menu_variant v ON v.menu_item_id = i.id AND v.name = $6
          WHERE i.tenant_id = $1 AND i.name = $5 AND ($6::text IS NULL OR v.id IS NOT NULL) LIMIT 1`,
        [tenantId, branch.id, id, amount, dish, size]);
    }
  }
  for (const [name, seats] of TABLES) {
    await q("INSERT INTO restaurent.dining_table (tenant_id, branch_id, name, seats) VALUES ($1,$2,$3,$4)",
      [tenantId, branch.id, name, seats]);
  }
  const staff = await q(
    `SELECT id, role FROM restaurent.membership WHERE tenant_id = $1 AND branch_id = $2 AND status = 'active'
        AND role IN ('manager','cashier','chef','delivery')`, [tenantId, branch.id]);
  await q(
    `INSERT INTO restaurent.staff_shift (tenant_id, branch_id, membership_id, starts_at, ends_at)
     SELECT $1, $2, m, (d + interval '10 hours') AT TIME ZONE 'Asia/Kolkata', (d + interval '19 hours') AT TIME ZONE 'Asia/Kolkata'
       FROM unnest($3::uuid[]) m,
            generate_series((now() AT TIME ZONE 'Asia/Kolkata')::date::timestamp,
                            (now() AT TIME ZONE 'Asia/Kolkata')::date + interval '2 days', interval '1 day') d`,
    [tenantId, branch.id, staff.map((s) => s.id)]);
  const chef = staff.find((s) => s.role === "chef")?.id ?? null;
  for (const [title, who] of [["Check the gas cylinders", chef], ["Wipe the front tables", null]]) {
    await q("INSERT INTO restaurent.staff_task (tenant_id, branch_id, title, assigned_to) VALUES ($1,$2,$3,$4)",
      [tenantId, branch.id, title, who]);
  }
}
