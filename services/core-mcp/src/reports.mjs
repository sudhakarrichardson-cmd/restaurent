// Reports over a range of business days, and their spreadsheet files.
// Sales and cost: owner only. Stock and hours: owner and manager. The kitchen
// plan: everyone who cooks or takes orders, without a single price.
import { ApiError } from "./auth.mjs";
import { FRONT, TOOLS, ensureBranch, iso, loadConfig, num, registerTools, requireRole, withActor } from "./tools.mjs";
import { day, dayRange, inModule } from "./ops-common.mjs";

const RUN = ["owner", "manager"];
// Orders that ended up as a sale; the same rule as daily_sales.
const LIVE = "o.state NOT IN ('cancelled','rejected','void')";
const RANGE = `o.tenant_id = $1 AND ($2::uuid IS NULL OR o.branch_id = $2)
  AND o.created_at >= ($3::date::timestamp AT TIME ZONE $5)
  AND o.created_at < (($4::date + 1)::timestamp AT TIME ZONE $5)`;

async function salesReport(db, actor, input = {}) {
  requireRole(actor, ["owner"], "report_sales");
  // Without a branch: the whole restaurant.
  const who = input.branchId ? await ensureBranch(db, actor, input) : actor;
  return withActor(db, who, async (q) => {
    const { public: config } = await loadConfig(q, who);
    const { tz, from, to } = await dayRange(q, config, input);
    const p = [who.tenantId, input.branchId ?? null, from, to, tz];
    const days = await q(
      `SELECT (o.created_at AT TIME ZONE $5)::date::text AS day, count(*)::int AS orders,
              sum(o.total_paise) AS sales, sum(coalesce((o.quote_snapshot->>'taxable_total_paise')::bigint, 0)) AS taxable,
              sum(coalesce((o.quote_snapshot->>'cgst_total_paise')::bigint, 0)) AS cgst,
              sum(coalesce((o.quote_snapshot->>'sgst_total_paise')::bigint, 0)) AS sgst,
              sum(coalesce((o.quote_snapshot->>'igst_total_paise')::bigint, 0)) AS igst
         FROM restaurent.orders o WHERE ${RANGE} AND ${LIVE} GROUP BY 1 ORDER BY 1`, p);
    const lost = await q(
      `SELECT o.state, count(*)::int AS orders FROM restaurent.orders o WHERE ${RANGE} AND NOT (${LIVE}) GROUP BY 1`, p);
    const split = async (column) => (await q(
      `SELECT ${column} AS key, count(*)::int AS orders, sum(o.total_paise) AS sales
         FROM restaurent.orders o WHERE ${RANGE} AND ${LIVE} GROUP BY 1 ORDER BY 3 DESC`, p))
      .map((r) => ({ key: r.key, orders: r.orders, salesPaise: num(r.sales) }));
    const methods = await q(
      `SELECT y.method, count(*)::int AS payments, sum(y.amount_paise) AS amount
         FROM restaurent.payment y JOIN restaurent.orders o ON o.id = y.order_id
        WHERE y.tenant_id = $1 AND ($2::uuid IS NULL OR y.branch_id = $2) AND y.state IN ('paid','partially_paid')
          AND y.created_at >= ($3::date::timestamp AT TIME ZONE $5)
          AND y.created_at < (($4::date + 1)::timestamp AT TIME ZONE $5) GROUP BY 1 ORDER BY 3 DESC`, p);
    const back = await q(
      `SELECT x.method, count(*)::int AS refunds, sum(x.amount_paise) AS amount
         FROM restaurent.refund_part x JOIN restaurent.refund o ON o.id = x.refund_id
        WHERE o.tenant_id = $1 AND ($2::uuid IS NULL OR o.branch_id = $2) AND x.state = 'done'
          AND x.settled_at >= ($3::date::timestamp AT TIME ZONE $5)
          AND x.settled_at < (($4::date + 1)::timestamp AT TIME ZONE $5) GROUP BY 1`, p);
    // What a dish costs to buy: its own bought price, or else what its stock
    // costs, and only when every part of it has a price.
    const items = await q(
      `WITH sold AS (
         SELECT i.menu_item_id, i.variant_id, i.item_name_snapshot AS name, i.variant_name_snapshot AS size,
                o.branch_id, sum(i.qty) AS qty, sum(i.line_total_paise) AS sales
           FROM restaurent.order_item i JOIN restaurent.orders o ON o.id = i.order_id
          WHERE ${RANGE} AND ${LIVE} GROUP BY 1, 2, 3, 4, 5)
       SELECT s.name, s.size, sum(s.qty)::int AS qty, sum(s.sales) AS sales,
              CASE WHEN bool_and(cost.each IS NOT NULL) THEN round(sum(s.qty * cost.each)) END AS bought
         FROM sold s LEFT JOIN LATERAL (
           SELECT coalesce(
             (SELECT c.bought_price_paise FROM restaurent.item_cost c
               WHERE c.tenant_id = $1 AND c.menu_item_id = s.menu_item_id
                 AND (c.branch_id IS NULL OR c.branch_id = s.branch_id)
               ORDER BY c.effective_from DESC LIMIT 1),
             (SELECT CASE WHEN count(*) = count(k.bought_price_paise) THEN sum(u.qty * k.bought_price_paise) END
                FROM restaurent.menu_stock_use u LEFT JOIN restaurent.stock_cost k ON k.stock_item_id = u.stock_item_id
               WHERE u.tenant_id = $1 AND u.branch_id = s.branch_id AND u.menu_item_id = s.menu_item_id AND u.qty > 0
                 AND (u.variant_id = s.variant_id OR u.variant_id IS NULL AND NOT EXISTS (
                   SELECT 1 FROM restaurent.menu_stock_use z WHERE z.stock_item_id = u.stock_item_id
                     AND z.menu_item_id = u.menu_item_id AND z.variant_id = s.variant_id))
              HAVING count(*) > 0)) AS each) cost ON true
        GROUP BY s.name, s.size ORDER BY sales DESC, s.name LIMIT 500`, p);
    const sum = (list, key) => list.reduce((a, r) => a + num(r[key]), 0);
    const known = items.filter((i) => i.bought !== null);
    return {
      from, to, orders: sum(days, "orders"), salesPaise: sum(days, "sales"),
      averagePaise: days.length ? Math.round(sum(days, "sales") / sum(days, "orders")) : 0,
      taxablePaise: sum(days, "taxable"), cgstPaise: sum(days, "cgst"), sgstPaise: sum(days, "sgst"),
      igstPaise: sum(days, "igst"), collectedPaise: sum(methods, "amount"), refundedPaise: sum(back, "amount"),
      days: days.map((d) => ({ date: d.day, orders: d.orders, salesPaise: num(d.sales), taxablePaise: num(d.taxable),
        cgstPaise: num(d.cgst), sgstPaise: num(d.sgst), igstPaise: num(d.igst) })),
      lost: lost.map((l) => ({ state: l.state, orders: l.orders })),
      byChannel: await split("coalesce(o.source, o.channel)"), byType: await split("o.order_type"),
      byMethod: methods.map((m) => ({ method: m.method, payments: m.payments, amountPaise: num(m.amount),
        refundedPaise: num(back.find((b) => b.method === m.method)?.amount ?? 0) })),
      items: items.map((i) => ({ name: i.name, size: i.size, qty: i.qty, salesPaise: num(i.sales),
        boughtPaise: num(i.bought), marginPaise: i.bought === null ? null : num(i.sales) - num(i.bought) })),
      // Over the dishes whose bought price is known, and only those.
      margin: { salesPaise: sum(known, "sales"), boughtPaise: sum(known, "bought"),
        marginPaise: sum(known, "sales") - sum(known, "bought"), itemsWithoutPrice: items.length - known.length },
    };
  });
}

async function prepReport(db, actor, input = {}) {
  requireRole(actor, [...FRONT, "chef"], "report_prep");
  const who = await ensureBranch(db, actor, input);
  return withActor(db, who, async (q) => {
    const { tz, today } = await dayRange(q, (await loadConfig(q, who)).public, {});
    const date = input.date ? day(input.date, "date") : today;
    const rows = await q(
      `SELECT * FROM restaurent_app.prep_plan($1, $2::date::timestamp AT TIME ZONE $3,
                                              ($2::date + 1)::timestamp AT TIME ZONE $3)`, [who.branchId, date, tz]);
    const times = new Map(), totals = new Map();
    for (const r of rows) {
      const at = iso(r.scheduled_for), item = { name: r.item, size: r.size, qty: num(r.qty) };
      times.set(at, [...(times.get(at) ?? []), item]);
      const key = `${r.item}|${r.size ?? ""}`;
      totals.set(key, { ...item, qty: (totals.get(key)?.qty ?? 0) + item.qty });
    }
    return { date, times: [...times].map(([startsAt, items]) => ({ startsAt, items })),
      totals: [...totals.values()].sort((a, b) => b.qty - a.qty) };
  });
}

const stockReport = (db, actor, input = {}) => inModule(db, actor,
  { roles: RUN, tool: "report_stock", module: "inventory", input }, async (q, who, config) => {
    const { tz, from, to } = await dayRange(q, config, input);
    const rows = await q(
      `SELECT s.id, s.name, s.unit, s.qty_on_hand,
              coalesce(sum(m.qty) FILTER (WHERE m.created_at >= t.till), 0) AS later,
              coalesce(sum(m.qty) FILTER (WHERE m.created_at < t.till), 0) AS during,
              coalesce(sum(m.qty) FILTER (WHERE m.created_at < t.till AND m.kind IN ('in','purchase')), 0) AS came_in,
              coalesce(-sum(m.qty) FILTER (WHERE m.created_at < t.till AND m.kind IN ('sale','restore')), 0) AS sold,
              coalesce(-sum(m.qty) FILTER (WHERE m.created_at < t.till AND m.kind = 'use'), 0) AS used,
              coalesce(-sum(m.qty) FILTER (WHERE m.created_at < t.till AND m.kind = 'waste'), 0) AS wasted,
              coalesce(sum(m.qty) FILTER (WHERE m.created_at < t.till AND m.kind = 'count'), 0) AS counted,
              max(k.bought_price_paise) AS price
         FROM restaurent.stock_item s
        CROSS JOIN (SELECT ($3::date::timestamp AT TIME ZONE $5) AS since,
                           (($4::date + 1)::timestamp AT TIME ZONE $5) AS till) t
         LEFT JOIN restaurent.stock_movement m ON m.stock_item_id = s.id AND m.created_at >= t.since
         LEFT JOIN restaurent.stock_cost k ON k.stock_item_id = s.id
        WHERE s.tenant_id = $1 AND s.branch_id = $2 AND s.is_active
        GROUP BY s.id ORDER BY lower(s.name)`, [who.tenantId, who.branchId, from, to, tz]);
    const round = (v) => Math.round(v * 1000) / 1000;
    const owner = who.role === "owner";
    return { from, to, items: rows.map((r) => {
      const closing = round(num(r.qty_on_hand) - num(r.later));
      return { id: r.id, name: r.name, unit: r.unit, opening: round(closing - num(r.during)), in: num(r.came_in),
        sold: num(r.sold), used: num(r.used), wasted: num(r.wasted), countDifference: num(r.counted), closing,
        ...(owner ? { wastedPaise: r.price === null ? null : Math.round(num(r.wasted) * num(r.price)),
          closingValuePaise: r.price === null ? null : Math.round(Math.max(closing, 0) * num(r.price)) } : {}) };
    }) };
  });

// ----------------------------------------------------------------- files --
// A name that starts like a formula must stay a name in Excel.
const cell = (v) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const csv = (head, rows) => `\uFEFF${[head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
const rupees = (paise) => (paise === null || paise === undefined ? "" : Number((paise / 100).toFixed(2)));

const FILES = {
  sales: { roles: ["owner"], run: async (db, a, i) => {
    const r = await salesReport(db, a, i);
    return [["Date", "Orders", "Sales (Rs)", "Taxable (Rs)", "CGST (Rs)", "SGST (Rs)", "IGST (Rs)"],
      r.days.map((d) => [d.date, d.orders, rupees(d.salesPaise), rupees(d.taxablePaise), rupees(d.cgstPaise),
        rupees(d.sgstPaise), rupees(d.igstPaise)])];
  } },
  items: { roles: ["owner"], run: async (db, a, i) => {
    const r = await salesReport(db, a, i);
    return [["Dish", "Size", "Sold", "Sales (Rs)", "Bought price (Rs)", "Margin (Rs)"],
      r.items.map((d) => [d.name, d.size, d.qty, rupees(d.salesPaise), rupees(d.boughtPaise), rupees(d.marginPaise)])];
  } },
  stock: { roles: RUN, run: async (db, a, i) => {
    const r = await stockReport(db, a, i);
    const owner = a.role === "owner";
    return [["Item", "Unit", "Opening", "In", "Sold", "Used", "Wasted", "Count difference", "Closing",
      ...(owner ? ["Closing value (Rs)"] : [])],
    r.items.map((d) => [d.name, d.unit, d.opening, d.in, d.sold, d.used, d.wasted, d.countDifference, d.closing,
      ...(owner ? [rupees(d.closingValuePaise)] : [])])];
  } },
  attendance: { roles: RUN, run: async (db, a, i) => {
    const r = await TOOLS.attendance_list(db, a, i);
    return [["Name", "Role", "In (UTC)", "Out (UTC)", "Minutes", "Correction"],
      r.records.map((d) => [d.name, d.role, d.clockInAt, d.clockOutAt, d.minutes, d.correction])];
  } },
};

async function exportFile(db, actor, input = {}) {
  const file = Object.hasOwn(FILES, input.report) ? FILES[input.report] : null;
  if (!file) throw new ApiError("VALIDATION_ERROR", `report must be one of ${Object.keys(FILES).join(", ")}`);
  requireRole(actor, file.roles, "report_export");
  const range = { from: input.from, to: input.to, branchId: input.branchId };
  const [head, rows] = await file.run(db, actor, range);
  const name = [input.report, input.from, input.to !== input.from ? input.to : null].filter(Boolean).join("_");
  return { filename: `${name}.csv`, mimeType: "text/csv", rows: rows.length, content: csv(head, rows) };
}

registerTools({ report_sales: salesReport, report_prep: prepReport, report_stock: stockReport, report_export: exportFile });
