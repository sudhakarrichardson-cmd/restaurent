// The Phase 3 side of the agents: stock and purchases, attendance and tasks,
// table bookings and the kitchen plan. Rules only, like agents.mjs.
import { ask, fits, reasonIn, zoned } from "./agents.mjs";
import { findDishes, numbers, timeIn, withoutTime, words } from "./understand.mjs";
import { clock } from "./say.mjs";
import { isYes } from "../../../packages/contracts/chat-words.mjs";
import { ToolError } from "./core-client.mjs";

const qtyOf = (i) => `${i.qty} ${i.unit}`;
const hours = (minutes, t) => t(`${Math.floor(minutes / 60)} గం ${minutes % 60} ని`, `${Math.floor(minutes / 60)} h ${minutes % 60} min`);

// ---------------------------------------------------------- 5 stock, purchase --
export async function inventoryAgent(ctx) {
  const { t, m, text, button, session, tools } = ctx;
  const runs = ["owner", "manager"].includes(session.role);
  if (button === "stock:draft" || (runs && m.draft)) return draftLow(ctx);
  if (button?.startsWith("po:")) return ask(ctx, await tools.call("purchase_order_confirm", { purchaseOrderId: button.slice(3) }));

  if (/\bpo\b|purchase|కొనుగోలు/i.test(text)) {
    if (!runs) return ctx.say(t("కొనుగోలు ఆర్డర్లు యజమాని, మేనేజర్ చూస్తారు.", "Purchase orders are for the owner and the manager."));
    const { purchaseOrders } = await tools.call("purchase_order_list", { openOnly: true });
    const said = numbers(text);
    const po = purchaseOrders.find((p) => said.includes(p.poNumber));
    if (po && (m.arrived || m.delivered)) return ask(ctx, await tools.call("purchase_order_receive", { purchaseOrderId: po.id }));
    if (po && /confirm|ok|ఖాయం|కన్ఫర్మ్/i.test(text)) {
      if (session.role !== "owner") return ctx.say(t("కొనుగోలు ఖాయం చేయడం యజమాని మాత్రమే చేయగలరు.", "Only the owner can confirm a purchase."));
      return ask(ctx, await tools.call("purchase_order_confirm", { purchaseOrderId: po.id }));
    }
    if (!purchaseOrders.length) return ctx.say(t("తెరిచి ఉన్న కొనుగోలు ఆర్డర్లు లేవు.", "There are no open purchase orders."));
    const state = { draft: t("డ్రాఫ్ట్", "draft"), ordered: t("ఆర్డర్ చేశారు", "ordered"), partially_received: t("కొంత వచ్చింది", "partly arrived") };
    const drafts = session.role === "owner" ? purchaseOrders.filter((p) => p.state === "draft").slice(0, 3) : [];
    return ctx.say((po ? [po] : purchaseOrders.slice(0, 8)).map((p) =>
      `*PO ${p.poNumber}* ${p.supplier ?? ""} (${state[p.state]})\n${p.lines.map((l) => `• ${l.name}: ${qtyOf(l)}`).join("\n")}`).join("\n\n"),
    drafts.map((p) => ({ id: `po:${p.id}`, title: fits(t(`PO ${p.poNumber} ఖాయం`, `Confirm PO ${p.poNumber}`)) })));
  }

  const { items } = await tools.call("stock_list");
  const kind = m.wasted ? "waste" : m.counted ? "count" : m.used ? "use" : m.arrived ? "in" : null;
  const about = findStock(text, items);
  if (kind && m.amount) {
    if (about.length !== 1) {
      return ctx.say(about.length ? t(`ఏది? ${about.map((i) => i.name).join(", ")}`, `Which one? ${about.map((i) => i.name).join(", ")}`)
        : t("ఏ సరుకు? స్టాక్ లిస్ట్‌లో ఉన్న పేరు చెప్పండి.", "Which item? Please use the name in the stock list."));
    }
    const [item] = about;
    const said = unitOf(m.amount.unit);
    if (said && said !== item.unit) {
      return ctx.say(t(`${item.name} లెక్క ${item.unit} లో ఉంది. అందులోనే చెప్పండి.`, `${item.name} is counted in ${item.unit}. Please say it in ${item.unit}.`));
    }
    const reason = kind === "waste" ? reasonFor(text) : null;
    if (kind === "waste" && !reason) {
      return ctx.say(t(`ఎందుకు పారేశారో కూడా చెప్పండి. ఉదా: "waste 1 kg ${item.name}: పాడైంది"`, `Please add why. For example: "waste 1 kg ${item.name}: spoiled"`));
    }
    if (["in", "count"].includes(kind) && !runs) {
      return ctx.say(t("వచ్చిన సరుకు, లెక్క మేనేజర్ లేదా యజమాని నమోదు చేస్తారు.", "Goods that arrive and counts are recorded by the manager or owner."));
    }
    try {
      return ask(ctx, await tools.call("stock_move", { stockItemId: item.id, kind, qty: m.amount.qty, ...(reason ? { reason } : {}) }));
    } catch (err) {
      if (err instanceof ToolError && err.code === "VALIDATION_ERROR") {
        return ctx.say(t("ఆ పరిమాణం సరిగా లేదు. మళ్ళీ చెప్పండి.", "That amount does not look right. Please say it again."));
      }
      throw err;
    }
  }
  const shown = about.length ? about : items;
  if (!shown.length) return ctx.say(t("స్టాక్ లిస్ట్ ఖాళీగా ఉంది. యాప్‌లో సరుకులు చేర్చండి.", "The stock list is empty. Add items in the app."));
  const low = shown.filter((i) => i.low);
  return ctx.say(`${shown.slice(0, 40).map((i) => `${i.low ? "🔴" : "🟢"} ${i.name}: ${qtyOf(i)}`).join("\n")}\n\n`
    + (low.length ? t(`${low.length} తక్కువగా ఉన్నాయి.`, `${low.length} running low.`) : t("అన్నీ సరిపడా ఉన్నాయి.", "Nothing is running low.")),
  runs && low.length ? [{ id: "stock:draft", title: fits(t("కొనుగోలు డ్రాఫ్ట్", "Draft purchase")) }] : []);
}

const unitOf = (word) => (!word ? null : /^k/.test(word) ? "kg" : /^g/.test(word) ? "g" : /^ml/.test(word) ? "ml"
  : /^l/.test(word) ? "l" : /^pack/.test(word) ? "pack" : "pc");
const reasonFor = (text) => /(?:because|reason|కారణం|ఎందుకంటే|:|,)\s*(.{3,200})$/i.exec(text)?.[1].trim() ?? null;
function findStock(text, items) {
  const found = findDishes(text, items.map((i) => ({ ...i, variants: [], addons: [] })));
  return [...new Map([...found.lines.map((l) => l.item), ...found.ambiguous.flatMap((a) => a.items)]
    .map((i) => [i.id, items.find((x) => x.id === i.id)])).values()];
}
async function draftLow(ctx) {
  try {
    return ask(ctx, await ctx.tools.call("purchase_order_draft_low_stock"));
  } catch (err) {
    if (!(err instanceof ToolError) || err.details?.code !== "NOTHING_LOW") throw err;
    return ctx.say(ctx.t("తక్కువగా ఉన్నవి లేవు, లేదా ఇప్పటికే ఆర్డర్‌లో ఉన్నాయి.", "Nothing is low, or it is already on a purchase order."));
  }
}

// ------------------------------------------------------------ 6 attendance --
export async function employeeAgent(ctx) {
  const { t, text, button, session, tools } = ctx;
  if (button?.startsWith("task:")) return ask(ctx, await tools.call("task_update", { taskId: button.slice(5), state: "done" }));
  if (/salary|jeetam|జీతం|శాలరీ/i.test(text)) {
    return ctx.say(t("జీతం వివరాలు ఈ యాప్‌లో లేవు. పని గంటలు మాత్రమే ఉన్నాయి.", "Salary is not kept here, only working hours."));
  }
  const everyone = /all|who|staff|evaru|ఎవరు|అందరి/i.test(text) || /^\s*(attendance|హాజరు)\s*$/i.test(text);
  const action = button?.startsWith("clock:") ? button.slice(6)
    : /\b(out|end|over|finish\w*)\b|అవుట్|ఔట్|వెళ్|ముగి/i.test(text) ? "out" : /\b(in|start\w*|begin)\b|ఇన్|వచ్చా|మొదలు/i.test(text) ? "in" : null;
  if (action && !(everyone && !button)) {
    const { atWork } = await tools.call("my_work");
    if (atWork === (action === "in")) {
      return ctx.say(atWork ? t("మీరు ఇప్పటికే పనిలో ఉన్నట్టు నమోదు అయింది.", "You are already clocked in.")
        : t("మీరు పనిలో ఉన్నట్టు నమోదు కాలేదు.", "You are not clocked in."));
    }
    return ask(ctx, await tools.call("attendance_clock", { action }));
  }
  if (["owner", "manager"].includes(session.role) && everyone) {
    const { people, from } = await tools.call("attendance_list");
    return ctx.say(people.length ? `🕒 ${from}\n${people.map((p) =>
      `${p.atWork ? "🟢" : "⚪"} ${p.name ?? p.role}: ${hours(p.minutes, t)}`).join("\n")}`
      : t("ఈరోజు ఇంకా ఎవరూ నమోదు చేయలేదు.", "Nobody has clocked in today yet."));
  }
  const w = await tools.call("my_work");
  return ctx.say([
    w.atWork ? t(`🟢 పనిలో ఉన్నారు, ${clock(w.since, "te")} నుంచి`, `🟢 At work since ${clock(w.since, "en")}`) : t("⚪ పనిలో లేరు", "⚪ Not clocked in"),
    `${t("గత 7 రోజులు", "Last 7 days")}: ${hours(w.weekMinutes, t)}`,
    w.shifts.length ? `${t("తర్వాతి షిఫ్టులు", "Next shifts")}:\n${w.shifts.slice(0, 3).map((s) => `• ${clock(s.startsAt, ctx.language)} → ${clock(s.endsAt, ctx.language)}`).join("\n")}` : "",
    w.tasks.length ? `${t("పనులు", "Tasks")}:\n${w.tasks.map((x) => `• ${x.title}`).join("\n")}` : "",
  ].filter(Boolean).join("\n"), [
    { id: w.atWork ? "clock:out" : "clock:in", title: w.atWork ? t("పని ముగిసింది", "Clock out") : t("పని మొదలు", "Clock in") },
    ...w.tasks.slice(0, 3).map((x) => ({ id: `task:${x.id}`, title: fits(`✓ ${x.title}`, 24) }))]);
}

// ----------------------------------------------------------- table bookings --
const WAITING = ["requested", "counter_proposed", "confirmed"];
const bookingLine = (r, ctx) => `#${r.number}  ${r.name}, ${r.partySize} ${ctx.t("మంది", "people")}, ${clock(r.startsAt, ctx.language)}`
  + `${r.tables?.length ? `  [${r.tables.join(", ")}]` : ""}  (${bookingState(r.state, ctx)})`;
const bookingState = (s, { t }) => ({
  requested: t("సమాధానం కోసం ఎదురుచూస్తోంది", "waiting for an answer"), counter_proposed: t("వేరే సమయం ఇచ్చారు", "another time offered"),
  confirmed: t("ఖాయం", "confirmed"), seated: t("కూర్చున్నారు", "seated"), completed: t("ముగిసింది", "finished"),
  rejected: t("తిరస్కరించారు", "refused"), cancelled: t("రద్దు", "cancelled"), expired: t("సమయం దాటింది", "expired"),
  no_show: t("రాలేదు", "did not come") }[s] ?? s);
const day = (ctx, offset, tz) => zoned(ctx.now + offset * 86_400_000, tz).date;

/** A customer: book, look at or cancel a table. */
export async function bookTable(ctx) {
  const { t, m, text, button, state, session, tools } = ctx;
  if (session.role === "customer" && !button && (m.cancel || m.status || isYes(words(text).filter((w) => !/^t[ae]/.test(w)).join(" ")))) {
    const own = (await tools.call("reservation_list")).reservations.filter((r) => WAITING.includes(r.state));
    const said = numbers(text);
    const one = own.find((r) => said.includes(r.number)) ?? (own.length === 1 ? own[0] : null);
    if (!own.length) {
      delete state.booking; delete state.awaiting;
      return ctx.say(t("మీ పేరు మీద టేబుల్ బుకింగ్ లేదు.", "You have no table booking."));
    }
    if (m.cancel && one) return ask(ctx, await tools.call("reservation_update", { reservationId: one.id, state: "cancelled" }));
    const offered = own.find((r) => r.state === "counter_proposed");
    if (!m.cancel && !m.status && offered) {
      return ask(ctx, await tools.call("reservation_update", { reservationId: offered.id, state: "confirmed" }));
    }
    return ctx.say(own.map((r) => bookingLine(r, ctx)).join("\n"));
  }
  if (m.clear || m.cancel) {
    delete state.booking; delete state.awaiting;
    return ctx.say(t("సరే, బుక్ చేయలేదు.", "All right, nothing is booked."));
  }
  const { public: config } = await tools.call("get_tenant_config");
  const tz = config.timezone ?? "Asia/Kolkata";
  const b = state.booking ??= {};
  state.awaiting = "booking";
  if (button?.startsWith("table:")) b.startsAt = button.slice(6);
  const time = button ? null : timeIn(text);
  if (time) { b.day = time.day; if (time.minutes !== null) b.minutes = time.minutes; delete b.startsAt; }
  const [people] = button ? [] : numbers(withoutTime(text));
  if (people && (!b.party || /people|members|mandi|మంది|person/i.test(text))) b.party = people;
  if (!b.party) return ctx.say(t("🪑 ఎంత మందికి టేబుల్ కావాలి?", "🪑 A table for how many people?"));

  const date = b.startsAt ? zoned(Date.parse(b.startsAt), tz).date : day(ctx, b.day ?? 0, tz);
  let free;
  try {
    free = (await tools.call("reservation_availability", { date, partySize: b.party })).times.filter((x) => x.available);
  } catch (err) {
    if (!(err instanceof ToolError) || !err.details?.maxParty) throw err;
    delete b.party;
    return ctx.say(t(`ఇక్కడ ${err.details.maxParty} మంది వరకు మాత్రమే బుక్ చేయగలను. ఎక్కువ మంది అయితే రెస్టారెంట్‌కి ఫోన్ చేయండి.`,
      `I can book for up to ${err.details.maxParty} people. For more, please call the restaurant.`));
  }
  const minutes = (x) => zoned(Date.parse(x.startsAt), tz).minutes;
  const hit = b.startsAt ? free.find((x) => x.startsAt === b.startsAt)
    : b.minutes === undefined ? null : free.find((x) => minutes(x) === b.minutes);
  if (!hit) {
    if (!free.length) {
      b.day = (b.day ?? 0) + 1; delete b.minutes; delete b.startsAt;
      return ctx.say(t("ఆ రోజు టేబుల్ ఖాళీ లేదు. వేరే రోజు లేదా సమయం చెప్పండి, ఉదా: \"రేపు 8 pm\".",
        "No table is free that day. Tell me another day or time, for example \"tomorrow 8 pm\"."));
    }
    const near = b.minutes === undefined ? free.filter((x) => minutes(x) >= 19 * 60).concat(free) : [...free]
      .sort((x, y) => Math.abs(minutes(x) - b.minutes) - Math.abs(minutes(y) - b.minutes));
    return ctx.say(b.minutes === undefined ? t("ఏ సమయానికి?", "At what time?")
      : t("ఆ సమయానికి టేబుల్ లేదు. దగ్గరి సమయాలు ఇవి:", "No table at that time. The nearest are:"),
    [...new Set(near.map((x) => x.startsAt))].slice(0, 6).sort().map((x) => ({ id: `table:${x}`, title: clock(x, "en", tz) })));
  }
  if (session.role === "guest") {
    b.startsAt = hit.startsAt;
    return ctx.say(t("బుక్ చేయడానికి మీ ఫోన్ నంబర్ కావాలి. కింద బటన్ నొక్కి పంపండి.", "To book, we need your phone number. Please share it with the button below."),
      [{ contact: true, title: t("నా నంబర్ పంపు", "Share my number") }]);
  }
  const partySize = b.party;
  delete state.booking; delete state.awaiting;
  return ask(ctx, await tools.call("reservation_create", { startsAt: hit.startsAt, date, partySize,
    name: session.name || t("కస్టమర్", "Customer") }), { timeZone: tz });
}

/** Owner, manager, cashier: today's tables and what waits for an answer. */
export async function tableBookings(ctx) {
  const { t, m, text, tools } = ctx;
  const { public: config } = await tools.call("get_tenant_config");
  const range = m.tomorrow ? { from: day(ctx, 1, config.timezone ?? "Asia/Kolkata"), to: day(ctx, 1, config.timezone ?? "Asia/Kolkata") } : {};
  const { reservations } = await tools.call("reservation_list", range);
  const to = m.reject ? "rejected" : m.cancel ? "cancelled" : m.accept || /confirm|ఖాయం|కన్ఫర్మ్/i.test(text) ? "confirmed" : null;
  if (to) {
    const open = reservations.filter((r) => (to === "cancelled" ? WAITING.includes(r.state) : r.state === "requested"));
    const said = numbers(text);
    const one = open.find((r) => said.includes(r.number)) ?? (open.length === 1 && !said.length ? open[0] : null);
    if (!one) {
      return ctx.say(open.length ? t(`ఏ బుకింగ్? ${open.map((r) => `#${r.number}`).join(", ")}`, `Which booking? ${open.map((r) => `#${r.number}`).join(", ")}`)
        : t("సమాధానం ఇవ్వాల్సిన బుకింగ్ లేదు.", "No booking is waiting for an answer."));
    }
    const reason = to === "rejected" ? reasonIn(text.replace(/table|bookings?|reservations?|టేబుల్|బుకింగ్/gi, "")) : null;
    if (to === "rejected" && !reason) return ctx.say(t(`కారణం కూడా చెప్పండి: "reject booking ${one.number}: నిండిపోయింది"`, `Please add the reason: "reject booking ${one.number}: we are full"`));
    return ask(ctx, await tools.call("reservation_update", { reservationId: one.id, state: to, ...(reason ? { reason } : {}) }));
  }
  const live = reservations.filter((r) => [...WAITING, "seated"].includes(r.state));
  return ctx.say(live.length ? live.slice(0, 25).map((r) => bookingLine(r, ctx)).join("\n")
    : t("టేబుల్ బుకింగ్‌లు లేవు.", "There are no table bookings."));
}

/** What is booked for later, so that the kitchen can prepare. */
export async function prepPlan(ctx) {
  const { t, m, tools } = ctx;
  const plan = await tools.call("report_prep", m.tomorrow ? { date: day(ctx, 1, "Asia/Kolkata") } : {});
  if (!plan.times.length) return ctx.say(t(`${plan.date}: ముందుగా బుక్ అయిన వంటలు లేవు.`, `${plan.date}: nothing is booked ahead.`));
  const name = (i) => `${i.qty}× ${i.name}${i.size && i.size !== "Regular" ? ` (${i.size})` : ""}`;
  return ctx.say(`🍳 ${plan.date}\n${plan.times.map((x) => `*${clock(x.startsAt, ctx.language)}*\n${x.items.map(name).join(", ")}`).join("\n")}\n\n`
    + `${t("మొత్తం", "Total")}: ${plan.totals.map(name).join(", ")}`);
}
