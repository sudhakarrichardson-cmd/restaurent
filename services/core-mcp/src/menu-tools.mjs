// The menu as a spreadsheet file, and required choices on a dish (migration
// 0017, docs/add-ons.md). Owner only: this changes what things cost.
import { randomUUID } from "node:crypto";
import { ApiError } from "./auth.mjs";
import { assertPlainObject, assertUuid, audit, moduleOn, num, registerTools, validationError } from "./tools.mjs";
import { inModule, paise, requiredText } from "./ops-common.mjs";

const as = (tool, module, fn) => (db, actor, input = {}) =>
  inModule(db, actor, { roles: ["owner"], tool, module, input }, (q, who, config) => fn(q, who, input, config));

const COLUMNS = ["Category", "Name", "Description", "Veg", "Price", "Sizes", "Add-ons", "Choices", "GST %", "Meals", "Available"];
const MAX_ROWS = 2000;
const key = (s) => String(s).trim().toLowerCase();

// -------------------------------------------------------------------- CSV --
/** Rows of a CSV or tab-separated file as people's spreadsheets write it. */
export function parseCsv(text) {
  const src = text.replace(/^\uFEFF/, "");
  const first = src.split(/\r?\n/, 1)[0];
  const sep = [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (quoted) throw validationError("the file ends inside a quoted cell");
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const out = (v) => {
  let s = String(v ?? "");
  // A spreadsheet must not run a dish name as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

const money = (p) => (p % 100 ? (p / 100).toFixed(2) : String(p / 100));
function rupees(text, what) {
  const m = /^(?:₹|rs\.?)?\s*(\d{1,7})(?:\.(\d{1,2}))?$/i.exec(String(text).replaceAll(",", "").trim());
  if (!m) throw validationError(`${what}: "${text}" is not a price`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}
// "\;" and "\|" are the characters themselves.
const parts = (text, sep) => text.split(sep === ";" ? /(?<!\\);/ : /(?<!\\)\|/).map((p) => p.trim()).filter(Boolean);
const plain = (s) => s.replace(/\\([;|])/g, "$1").trim();
const safe = (s) => s.replace(/[;|]/g, "\\$&");

function priced(text, what) {
  return parts(text, ";").map((p) => {
    const at = p.lastIndexOf("=");
    if (at < 1) throw validationError(`${what}: write "Name=Price", got "${p}"`);
    return { name: plain(p.slice(0, at)), pricePaise: rupees(p.slice(at + 1), what) };
  });
}
function choices(text) {
  return parts(text, ";").map((p) => {
    const m = /^(.+?)\s*\((\d{1,2})(?:\s*-\s*(\d{1,2}))?\)\s*=\s*(.+)$/s.exec(p);
    if (!m) throw validationError(`Choices: write "Spice(1-1)=Mild|Hot", got "${p}"`);
    return { name: plain(m[1]), min: Number(m[2]), max: Number(m[3] ?? m[2]), options: parts(m[4], "|").map((o) => {
      const priceAt = /:\s*([\d.,₹\s]+)$/.exec(o);
      return { name: plain(priceAt ? o.slice(0, priceAt.index) : o), pricePaise: priceAt ? rupees(priceAt[1], "Choices") : 0 };
    }) };
  });
}
const yesNo = (v, what) => {
  const k = key(v);
  if (["yes", "y", "true", "1", "veg"].includes(k)) return true;
  if (["no", "n", "false", "0", "non-veg", "nonveg", "non veg"].includes(k)) return false;
  throw validationError(`${what}: write yes or no, got "${v}"`);
};
function unique(list, what) {
  const seen = new Set();
  for (const x of list) {
    if (!x.name || x.name.length > 60) throw validationError(`${what}: a name must have 1 to 60 letters`);
    if (seen.has(key(x.name))) throw validationError(`${what}: "${x.name}" is there twice`);
    seen.add(key(x.name));
  }
  return list;
}
function checkGroups(groups) {
  unique(groups, "Choices");
  for (const g of groups) {
    unique(g.options, g.name);
    if (g.min > g.max || g.max < 1 || g.max > 20) throw validationError(`${g.name}: the numbers must be like 1-1 or 0-3`);
    if (g.options.length < Math.max(g.min, 1)) throw validationError(`${g.name}: there are fewer options than people must choose`);
  }
  return groups;
}

// ------------------------------------------------------------- the menu --
async function readMenu(q, actor) {
  const rows = (table, order) => q(`SELECT * FROM restaurent.${table} WHERE tenant_id = $1 ORDER BY ${order}`, [actor.tenantId]);
  const items = (await rows("menu_item", "category NULLS LAST, sort_order, name")).filter((i) => i.status === "active");
  const sizes = await rows("menu_variant", "sort_order, name"), addons = await rows("menu_addon", "sort_order, name");
  const groups = await rows("menu_choice_group", "sort_order, name"), sessions = await rows("menu_session", "sort_order");
  const links = await rows("menu_item_session", "menu_item_id");
  const own = (list, id) => list.filter((x) => x.menu_item_id === id);
  const option = (a) => ({ id: a.id, name: a.name, pricePaise: num(a.price_paise) });
  return { sessions, items: items.map((i) => ({
    id: i.id, name: i.name, description: i.description ?? "", category: i.category ?? "", isVeg: i.is_veg,
    pricePaise: num(i.price_paise), gstRateBp: i.gst_rate_bp, isAvailable: i.is_available,
    sizes: own(sizes, i.id).map(option),
    addons: own(addons, i.id).filter((a) => !a.group_id).map(option),
    choices: own(groups, i.id).map((g) => ({ id: g.id, name: g.name, min: g.min_pick, max: g.max_pick,
      options: addons.filter((a) => a.group_id === g.id).map(option) })),
    meals: sessions.filter((s) => links.some((l) => l.menu_item_id === i.id && l.session_id === s.id)).map((s) => s.name),
  })) };
}
const text = {
  Category: (i) => i.category, Name: (i) => i.name, Description: (i) => i.description,
  Veg: (i) => (i.isVeg === null ? "" : i.isVeg ? "yes" : "no"), Price: (i) => money(i.pricePaise),
  Sizes: (i) => i.sizes.map((s) => `${safe(s.name)}=${money(s.pricePaise)}`).join("; "),
  "Add-ons": (i) => i.addons.map((s) => `${safe(s.name)}=${money(s.pricePaise)}`).join("; "),
  Choices: (i) => i.choices.map((g) => `${safe(g.name)}(${g.min}-${g.max})=${g.options
    .map((o) => safe(o.name) + (o.pricePaise ? `:${money(o.pricePaise)}` : "")).join("|")}`).join("; "),
  "GST %": (i) => String(i.gstRateBp / 100), Meals: (i) => i.meals.join("; "),
  Available: (i) => (i.isAvailable ? "yes" : "no"),
};
const menuExport = as("menu_export", "menu_import", async (q, actor) => {
  const { items } = await readMenu(q, actor);
  return { filename: "menu.csv", mimeType: "text/csv", rows: items.length,
    content: `\uFEFF${[COLUMNS, ...items.map((i) => COLUMNS.map((c) => text[c](i)))].map((r) => r.map(out).join(",")).join("\r\n")}\r\n` };
});

/** One row of the file on top of what the dish is now. */
function readRow(cells, head, now, sessions) {
  const has = (c) => head.has(c);
  // The mark that menu_export puts before =, +, - and @.
  const cell = (c) => String(cells[head.get(c)] ?? "").trim().replace(/^'(?=[=+\-@])/, "");
  const dish = structuredClone(now ?? { name: "", description: "", category: "", isVeg: null, pricePaise: null,
    gstRateBp: 500, isAvailable: true, sizes: [], addons: [], choices: [], meals: sessions.map((s) => s.name) });
  if (!now) dish.name = cell("Name");
  if (dish.name.length > 120) throw validationError("Name: at most 120 letters");
  if (has("Category")) dish.category = cell("Category").slice(0, 100);
  if (has("Description")) dish.description = cell("Description").slice(0, 500);
  if (has("Veg")) dish.isVeg = cell("Veg") === "" ? null : yesNo(cell("Veg"), "Veg");
  if (has("Sizes")) dish.sizes = unique(priced(cell("Sizes"), "Sizes"), "Sizes");
  if (has("Add-ons")) dish.addons = unique(priced(cell("Add-ons"), "Add-ons"), "Add-ons");
  if (has("Choices")) dish.choices = checkGroups(choices(cell("Choices")));
  // With sizes the dish shows its lowest price, as everywhere else.
  if (dish.sizes.length) dish.pricePaise = Math.min(...dish.sizes.map((s) => s.pricePaise));
  else if (has("Price") && cell("Price") !== "") dish.pricePaise = rupees(cell("Price"), "Price");
  if (dish.pricePaise === null) throw validationError("Price: a new dish needs a price");
  if (has("GST %") && cell("GST %") !== "") {
    const gst = Number(cell("GST %").replace("%", ""));
    if (!(gst >= 0 && gst <= 100) || !Number.isInteger(Math.round(gst * 1e6) / 1e4)) throw validationError(`GST %: "${cell("GST %")}" is not a percentage`);
    dish.gstRateBp = Math.round(gst * 100);
  }
  if (has("Meals") && cell("Meals") !== "") {
    dish.meals = parts(cell("Meals").replaceAll(",", ";"), ";").map((m) => {
      const s = sessions.find((x) => key(x.name) === key(m));
      if (!s) throw validationError(`Meals: there is no meal "${m}"; there are ${sessions.map((x) => x.name).join(", ")}`);
      return s.name;
    });
  }
  if (has("Available") && cell("Available") !== "") dish.isAvailable = yesNo(cell("Available"), "Available");
  return dish;
}

/** Sizes or options by name: change, add, take away. Keeps the ids. */
async function saveOptions(q, actor, table, itemId, now, want, groupId = null) {
  const addon = table === "menu_addon";
  const gone = now.filter((n) => !want.some((w) => key(w.name) === key(n.name))).map((n) => n.id);
  if (gone.length) await q(`DELETE FROM restaurent.${table} WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [actor.tenantId, gone]);
  for (const [i, w] of want.entries()) {
    const old = now.find((n) => key(n.name) === key(w.name));
    if (old) {
      await q(`UPDATE restaurent.${table} SET name = $3, price_paise = $4, sort_order = $5
                ${typeof w.isAvailable === "boolean" ? `, is_available = ${w.isAvailable}` : ""}
                WHERE tenant_id = $1 AND id = $2`, [actor.tenantId, old.id, w.name, w.pricePaise, i]);
    } else {
      await q(`INSERT INTO restaurent.${table} (tenant_id, menu_item_id, name, price_paise, sort_order, is_available${addon ? ", group_id" : ""})
               VALUES ($1,$2,$3,$4,$5,$6${addon ? ",$7" : ""})`,
      [actor.tenantId, itemId, w.name, w.pricePaise, i, w.isAvailable !== false, ...(addon ? [groupId] : [])]);
    }
  }
}
async function saveChoices(q, actor, itemId, now, want) {
  const gone = now.filter((n) => !want.some((w) => key(w.name) === key(n.name))).map((n) => n.id);
  if (gone.length) await q("DELETE FROM restaurent.menu_choice_group WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [actor.tenantId, gone]);
  for (const [i, g] of want.entries()) {
    const old = now.find((n) => key(n.name) === key(g.name));
    const id = old?.id ?? randomUUID();
    await q(
      `INSERT INTO restaurent.menu_choice_group (id, tenant_id, menu_item_id, name, min_pick, max_pick, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET name = excluded.name, min_pick = excluded.min_pick,
         max_pick = excluded.max_pick, sort_order = excluded.sort_order`, [id, actor.tenantId, itemId, g.name, g.min, g.max, i]);
    await saveOptions(q, actor, "menu_addon", itemId, old?.options ?? [], g.options, id);
  }
}
async function saveDish(q, actor, now, dish, sessions, sortOrder) {
  const id = now?.id ?? randomUUID();
  const values = [id, actor.tenantId, dish.description || null, dish.category || null, dish.isVeg, dish.pricePaise,
    dish.gstRateBp, dish.isAvailable];
  if (now) {
    await q(`UPDATE restaurent.menu_item SET description=$3, category=$4, is_veg=$5, price_paise=$6, gst_rate_bp=$7, is_available=$8
              WHERE id=$1 AND tenant_id=$2`, values);
  } else {
    await q(`INSERT INTO restaurent.menu_item
               (id, tenant_id, description, category, is_veg, price_paise, gst_rate_bp, is_available, name, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...values, dish.name, sortOrder]);
  }
  await saveOptions(q, actor, "menu_variant", id, now?.sizes ?? [], dish.sizes);
  await saveOptions(q, actor, "menu_addon", id, now?.addons ?? [], dish.addons);
  await saveChoices(q, actor, id, now?.choices ?? [], dish.choices);
  if (!now || now.meals.join() !== dish.meals.join()) {
    await q("DELETE FROM restaurent.menu_item_session WHERE tenant_id = $1 AND menu_item_id = $2", [actor.tenantId, id]);
    for (const s of sessions.filter((x) => dish.meals.includes(x.name))) {
      await q("INSERT INTO restaurent.menu_item_session (tenant_id, menu_item_id, session_id) VALUES ($1,$2,$3)", [actor.tenantId, id, s.id]);
    }
  }
  return id;
}

/** Shows what a file would change; with apply: true it does it, all or nothing. */
const menuImport = as("menu_import", "menu_import", async (q, actor, input, config) => {
  if (typeof input.csv !== "string" || !input.csv.trim()) throw validationError("choose a file with the menu");
  const [headRow, ...rows] = parseCsv(input.csv);
  const head = new Map();
  const ignored = [];
  headRow.forEach((h, i) => {
    const column = COLUMNS.find((c) => key(c) === key(h));
    if (column && !head.has(column)) head.set(column, i); else if (h.trim()) ignored.push(h.trim());
  });
  if (!head.has("Name")) throw validationError(`the first line must name the columns: ${COLUMNS.join(", ")}`);
  const filled = rows.map((cells, i) => ({ cells, line: i + 2 })).filter((r) => r.cells.some((c) => c.trim()));
  if (filled.length > MAX_ROWS) throw validationError(`at most ${MAX_ROWS} dishes in one file`);
  const { items, sessions } = await readMenu(q, actor);
  const byName = new Map(items.map((i) => [key(i.name), i]));
  const seen = new Set(), errors = [], changes = [];
  let same = 0;
  for (const { cells, line } of filled) {
    const name = String(cells[head.get("Name")] ?? "").trim().replace(/^'(?=[=+\-@])/, "");
    try {
      if (!name) throw validationError("Name is empty");
      if (seen.has(key(name))) throw validationError("this dish is in the file twice");
      seen.add(key(name));
      const now = byName.get(key(name)) ?? null;
      const dish = readRow(cells, head, now, sessions);
      const fields = COLUMNS.filter((c) => !now || text[c](now) !== text[c](dish));
      if (now && !fields.length) same++;
      else changes.push({ now, dish, fields });
    } catch (err) {
      if (err?.code !== "VALIDATION_ERROR") throw err;
      errors.push({ line, name, problem: err.message });
    }
  }
  const missing = items.filter((i) => !seen.has(key(i.name))).map((i) => i.name);
  const result = {
    added: changes.filter((c) => !c.now).map((c) => ({ name: c.dish.name, pricePaise: c.dish.pricePaise })),
    changed: changes.filter((c) => c.now).map((c) => ({ name: c.dish.name,
      fields: c.fields.map((f) => ({ field: f, from: text[f](c.now), to: text[f](c.dish) })) })),
    same, errors, ignoredColumns: ignored,
    // Never taken off by a file; the owner hides a dish in the app.
    notInFile: missing,
    choicesOff: !moduleOn(config, "menu_choices") && changes.some((c) => c.dish.choices.length), applied: false,
  };
  if (input.apply !== true) return result;
  if (errors.length) throw new ApiError("VALIDATION_ERROR", "correct the lines with a problem first", 400, { errors });
  let order = items.length;
  for (const c of changes) await saveDish(q, actor, c.now, c.dish, sessions, c.now ? null : ++order);
  await audit(q, actor, "menu.import", "tenant", actor.tenantId,
    { added: result.added.length, changed: result.changed.length, names: changes.map((c) => c.dish.name).slice(0, 100) });
  return { ...result, applied: true };
});

/** Replaces all choices of one dish. */
const choicesSet = as("menu_choices_set", "menu_choices", async (q, actor, input) => {
  const id = assertUuid(input.itemId, "itemId");
  if (!Array.isArray(input.groups) || input.groups.length > 20) throw validationError("groups must be a list");
  const groups = checkGroups(input.groups.map((g, i) => {
    assertPlainObject(g, `groups[${i}]`);
    if (!Number.isInteger(g.min) || !Number.isInteger(g.max) || g.min < 0) throw validationError("min and max must be whole numbers");
    if (!Array.isArray(g.options) || g.options.length > 50) throw validationError(`groups[${i}].options must be a list`);
    return { name: requiredText(g.name, `groups[${i}].name`, 60), min: g.min, max: g.max, options: g.options.map((o) => ({
      name: requiredText(o?.name, "option name", 60), pricePaise: paise(o.pricePaise ?? 0, "option pricePaise"),
      ...(typeof o.isAvailable === "boolean" ? { isAvailable: o.isAvailable } : {}) })) };
  }));
  const item = (await readMenu(q, actor)).items.find((x) => x.id === id);
  if (!item) throw new ApiError("NOT_FOUND", "menu item not found", 404);
  await saveChoices(q, actor, id, item.choices, groups);
  await audit(q, actor, "menu_item.choices", "menu_item", id, { groups: groups.map((g) => g.name) });
  return { itemId: id, choices: (await readMenu(q, actor)).items.find((x) => x.id === id).choices };
});

registerTools({ menu_export: menuExport, menu_import: menuImport, menu_choices_set: choicesSet });
