// How the agents word things, Telugu and English. Bills and changes are
// always written here from Core's numbers, never by a language model.
export const rupees = (paise) => `₹${(paise / 100).toLocaleString("en-IN", {
  minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

export const clock = (at, language, timeZone = "Asia/Kolkata") =>
  new Date(at).toLocaleString(language === "te" ? "te-IN-u-nu-latn" : "en-IN", {
    timeZone, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export const STATES = {
  placed: ["రెస్టారెంట్ అంగీకారం కోసం ఎదురుచూస్తోంది", "waiting for the restaurant to accept"],
  scheduled_pending_acceptance: ["రెస్టారెంట్ అంగీకారం కోసం ఎదురుచూస్తోంది", "waiting for the restaurant to accept"],
  scheduled: ["బుక్ అయింది", "booked"],
  accepted: ["తీసుకున్నారు, వంట మొదలవుతుంది", "accepted, cooking starts soon"],
  preparing: ["వంట జరుగుతోంది", "being cooked"],
  ready: ["సిద్ధంగా ఉంది", "ready"],
  out_for_delivery: ["బయలుదేరింది, దారిలో ఉంది", "on the way"],
  delivered: ["అందించారు", "delivered"],
  picked_up: ["తీసుకెళ్లారు", "collected"],
  delivery_failed: ["అందించలేకపోయారు", "could not be delivered"],
  returned: ["తిరిగి వచ్చింది", "returned"],
  rejected: ["రెస్టారెంట్ తీసుకోలేదు", "not accepted"],
  cancelled: ["రద్దు అయింది", "cancelled"],
  no_show: ["తీసుకోలేదు", "not collected"],
  void: ["రద్దు అయింది", "cancelled"],
};

const dish = (l) => [l.name, l.size && l.size !== "Regular" ? `(${l.size})` : "",
  l.addons?.length ? `+ ${l.addons.join(", ")}` : "", `× ${l.qty}`, l.note ? `[${l.note}]` : ""]
  .filter(Boolean).join(" ");
export const dishes = (lines) => lines.map((l) =>
  `• ${dish(l)}${l.totalPaise === undefined ? "" : `  ${rupees(l.totalPaise)}`}`).join("\n");

const FIELDS = {
  price: ["ధర", "price"], name: ["పేరు", "name"], description: ["వివరణ", "description"], category: ["విభాగం", "category"],
  "modules.web_ordering": ["వెబ్ ఆర్డర్లు", "Web orders"],
};
const shown = (field, v, te) => (field === "price" ? rupees(v)
  : v === true ? (te ? "ఆన్" : "on") : v === false ? (te ? "ఆఫ్" : "off") : v ?? "-");
const STEP = {
  accepted: ["తీసుకోవాలా", "Accept"], rejected: ["తిరస్కరించాలా", "Reject"], cancelled: ["రద్దు చేయాలా", "Cancel"],
  preparing: ["వంట మొదలైందని గుర్తించాలా", "Mark as cooking"], ready: ["సిద్ధం అని గుర్తించాలా", "Mark as ready"],
  out_for_delivery: ["బయలుదేరిందని గుర్తించాలా", "Mark as out for delivery"],
  delivered: ["అందించినట్టు గుర్తించాలా", "Mark as delivered"], returned: ["తిరిగి వచ్చిందని గుర్తించాలా", "Mark as returned"],
  delivery_failed: ["అందించలేకపోయినట్టు గుర్తించాలా", "Mark as not delivered"], picked_up: ["తీసుకెళ్లినట్టు గుర్తించాలా", "Mark as collected"],
};

const goods = (lines) => lines.map((l) => `• ${l.name}: ${l.qty} ${l.unit}`).join("\n");
const KIND = { in: ["వచ్చింది", "arrived"], use: ["వాడారు", "used"], waste: ["పారేశారు", "thrown away"], count: ["లెక్క", "counted"] };
const booking = (b, te, tz) => (te ? `🪑 ${b.name}, ${b.partySize} మంది, ${clock(b.startsAt, "te", tz)}` : `🪑 ${b.name}, ${b.partySize} people, ${clock(b.startsAt, "en", tz)}`);

// Stock, purchases, attendance, tasks and tables. Null: not one of these.
function operationsQuestion(tool, s, te, tz) {
  if (tool === "stock_move") {
    return `${s.stock}: ${s.qty} ${s.unit} ${KIND[s.kind][te ? 0 : 1]}${s.reason ? ` (${s.reason})` : ""}\n${s.before} → *${s.after} ${s.unit}*\n`
      + (te ? "ఇలా నమోదు చేయాలా?" : "Record this?");
  }
  if (tool === "purchase_order_draft_low_stock") {
    return `${te ? "తక్కువగా ఉన్నవి:" : "Running low:"}\n${goods(s.lines)}\n${te ? "కొనుగోలు ఆర్డర్ తయారు చేయాలా?" : "Draft a purchase order for these?"}`;
  }
  if (tool.startsWith("purchase_order_")) {
    const got = tool === "purchase_order_receive";
    const lines = got ? s.lines.map((l) => ({ ...l, qty: Math.round((l.qty - l.receivedQty) * 1000) / 1000 })) : s.lines;
    return `PO ${s.poNumber}${s.supplier ? `, ${s.supplier}` : ""}\n${goods(lines)}\n${got ? (te ? "ఇవన్నీ వచ్చాయని నమోదు చేయాలా?" : "Has all of this arrived?")
      : te ? "ఈ కొనుగోలు ఖాయం చేయాలా?" : "Confirm this purchase?"}`;
  }
  if (tool === "attendance_clock") {
    return s.clock === "in" ? (te ? "పని ఇప్పుడు మొదలుపెట్టినట్టు నమోదు చేయాలా?" : "Clock you in now?")
      : te ? "పని ఇప్పుడు ముగించినట్టు నమోదు చేయాలా?" : "Clock you out now?";
  }
  if (tool === "task_update") return te ? `"${s.task}" అయిపోయిందా?` : `Mark "${s.task}" as done?`;
  if (tool === "reservation_create") {
    return `${booking(s.booking, te, tz)}\n${te ? "ఈ టేబుల్ బుకింగ్ అడగాలా?" : "Shall I ask for this table?"}`;
  }
  if (tool === "reservation_update") {
    const step = { confirmed: ["ఖాయం చేయాలా?", "Confirm it?"], rejected: ["తిరస్కరించాలా?", "Refuse it?"], cancelled: ["రద్దు చేయాలా?", "Cancel it?"] }[s.to];
    return `#${s.booking.number} ${booking(s.booking, te, tz)}${s.reason ? `\n${te ? "కారణం" : "Reason"}: ${s.reason}` : ""}\n${step[te ? 0 : 1]}`;
  }
  return null;
}
function operationsDone(tool, s, result, te) {
  switch (tool) {
    case "stock_move": return te ? `✅ ${s.stock}: ఇప్పుడు ${s.after} ${s.unit}.` : `✅ ${s.stock}: ${s.after} ${s.unit} now.`;
    case "purchase_order_draft_low_stock": {
      const list = result.drafts.map((d) => `PO ${d.poNumber}${d.supplier ? ` (${d.supplier})` : ""}`).join(", ");
      const n = result.drafts[0]?.poNumber;
      return te ? `✅ తయారు చేశాను: ${list}. యజమాని ఖాయం చేయాలి: "confirm po ${n}".` : `✅ Drafted: ${list}. The owner confirms it with "confirm po ${n}".`;
    }
    case "purchase_order_confirm": return te ? `✅ PO ${s.poNumber} ఖాయం చేశాను. సరుకు వచ్చాక "po ${s.poNumber} received" అనండి.`
      : `✅ PO ${s.poNumber} is confirmed. When the goods come, say "po ${s.poNumber} received".`;
    case "purchase_order_receive": return te ? `✅ PO ${s.poNumber} సరుకు స్టాక్‌లో చేర్చాను.` : `✅ The goods of PO ${s.poNumber} are in stock.`;
    case "attendance_clock": return s.clock === "in" ? (te ? "✅ పని మొదలైనట్టు నమోదు చేశాను." : "✅ You are clocked in.")
      : te ? "✅ పని ముగిసినట్టు నమోదు చేశాను." : "✅ You are clocked out.";
    case "task_update": return te ? `✅ ${s.task}: అయింది.` : `✅ ${s.task}: done.`;
    case "reservation_create": return result.state === "confirmed"
      ? (te ? `✅ టేబుల్ బుకింగ్ #${result.number} ఖాయం.` : `✅ Table booking #${result.number} is confirmed.`)
      : te ? `✅ టేబుల్ బుకింగ్ #${result.number} అడిగాను. రెస్టారెంట్ సమాధానం ఇక్కడే వస్తుంది.`
        : `✅ I have asked for table booking #${result.number}. The restaurant's answer will come here.`;
    case "reservation_update": {
      const word = { confirmed: ["ఖాయం", "confirmed"], rejected: ["తిరస్కరించాం", "refused"], cancelled: ["రద్దు అయింది", "cancelled"] }[s.to];
      return te ? `✅ బుకింగ్ #${s.booking.number}: ${word[0]}.` : `✅ Booking #${s.booking.number}: ${word[1]}.`;
    }
    default: return null;
  }
}

/** The question before a change, built from what Core stored. */
export function question({ tool, summary: s }, language, { payNote = "", timeZone } = {}) {
  const te = language === "te";
  const operations = operationsQuestion(tool, s, te, timeZone);
  if (operations) return operations;
  if (tool === "order_place") {
    return [
      te ? "🧾 మీ ఆర్డర్:" : "🧾 Your order:", dishes(s.lines),
      s.deliveryPaise ? `${te ? "డెలివరీ" : "Delivery"}  ${rupees(s.deliveryPaise)}` : "",
      `*${te ? "మొత్తం" : "Total"}  ${rupees(s.totalPaise)}*`,
      s.orderType === "delivery" ? `📍 ${s.address}` : te ? "🏪 మీరే వచ్చి తీసుకుంటారు" : "🏪 You collect it",
      s.scheduledFor ? `🕒 ${clock(s.scheduledFor, language, timeZone)}` : "",
      payNote, "", te ? "ఈ ఆర్డర్ పెట్టాలా?" : "Shall I place this order?",
    ].filter((x, i, all) => x !== "" || i === all.length - 2).join("\n");
  }
  if (tool === "menu_item_update" || tool === "config_update") {
    const rows = s.changes.map((c) => {
      const label = FIELDS[c.field]?.[te ? 0 : 1] ?? c.field;
      return `${label}${c.size ? ` (${c.size})` : ""}: ${shown(c.field, c.before, te)} → *${shown(c.field, c.after, te)}*`;
    });
    return [s.item, ...rows, te ? "మార్చాలా?" : "Make this change?"].filter(Boolean).join("\n");
  }
  if (tool === "menu_item_availability_set") {
    return te ? `${s.item}: ${s.after ? "మళ్ళీ అందుబాటులో పెట్టాలా?" : "అయిపోయిందని పెట్టాలా?"}`
      : s.after ? `Put ${s.item} back on sale?` : `Mark ${s.item} as sold out?`;
  }
  const reason = s.reason ? (te ? `\nకారణం: ${s.reason}` : `\nReason: ${s.reason}`) : "";
  const total = s.totalPaise ? ` (${rupees(s.totalPaise)})` : "";
  return te ? `ఆర్డర్ #${s.orderNumber}${total}: ${STEP[s.to][0]}?${reason}`
    : `${STEP[s.to][1]} order #${s.orderNumber}${total}?${reason}`;
}

export const yesNo = (confirmationId, language) => [
  { id: `yes:${confirmationId}`, title: language === "te" ? "అవును" : "Yes" },
  { id: `no:${confirmationId}`, title: language === "te" ? "వద్దు" : "No" },
];

/** What to say once Core has done it. */
export function doneText({ tool, summary: s, result }, language) {
  const te = language === "te";
  const operations = operationsDone(tool, s, result, te);
  if (operations) return operations;
  if (tool === "order_place") {
    return te ? `✅ ఆర్డర్ #${result.orderNumber} పంపాను. రెస్టారెంట్ అంగీకరించగానే ఇక్కడే చెప్తాను.`
      : `✅ Order #${result.orderNumber} is sent. I will tell you here as soon as the restaurant accepts it.`;
  }
  if (s.orderNumber) {
    const state = STATES[s.to]?.[te ? 0 : 1] ?? s.to;
    return te ? `✅ ఆర్డర్ #${s.orderNumber}: ${state}.` : `✅ Order #${s.orderNumber}: ${state}.`;
  }
  if (tool === "menu_item_availability_set") {
    return te ? `✅ ${s.item} ${s.after ? "మళ్ళీ అందుబాటులో ఉంది" : "అయిపోయిందని పెట్టాను"}.`
      : `✅ ${s.item} is ${s.after ? "back on sale" : "marked sold out"}.`;
  }
  const c = s.changes[0];
  const label = s.item ?? FIELDS[c.field]?.[te ? 0 : 1] ?? c.field;
  return `✅ ${label}: ${shown(c.field, c.after, te)}`;
}

const ERRORS = {
  OUT_OF_STOCK: ["క్షమించండి, అందులో ఒక ఐటమ్ ఇప్పుడే అయిపోయింది. వేరేది చెప్పండి.", "Sorry, one of those dishes has just sold out. Please choose another."],
  OUTSIDE_DELIVERY_AREA: ["క్షమించండి, ఆ చిరునామాకి డెలివరీ లేదు. వేరే చిరునామా చెప్పండి, లేదా వచ్చి తీసుకోవచ్చు.", "Sorry, we do not deliver to that address. Send another address, or collect it yourself."],
  PRICE_CHANGED: ["ఈలోగా ధర లేదా ఐటమ్స్ మారాయి. కొత్త బిల్లు చూడండి.", "The price or a dish changed meanwhile. Please look at the new bill."],
  SLOT_FULL: ["ఆ సమయం నిండిపోయింది. వేరే సమయం ఎంచుకోండి.", "That time is full. Please choose another."],
  SLOT_CLOSED: ["ఆ సమయానికి బుకింగ్ అయిపోయింది. వేరే సమయం ఎంచుకోండి.", "That time can no longer be booked. Please choose another."],
  SESSION_CLOSED: ["ఇప్పుడు రెస్టారెంట్ ఆర్డర్లు తీసుకోవడం లేదు. తర్వాతి సమయం ఎంచుకోండి.", "The restaurant is not taking orders right now. Please choose a later time."],
  ORDERS_PAUSED: ["వంటగది చాలా బిజీగా ఉంది. కొంచెం సేపట్లో మళ్ళీ అడగండి, లేదా తర్వాతి సమయం ఎంచుకోండి.", "The kitchen is very busy right now. Please try again in a little while, or choose a later time."],
  CHOICE_REQUIRED: ["ఒక ఐటమ్‌కి ఇంకా ఏదో ఎంచుకోవాలి. ఆ ఐటమ్ పేరు మళ్ళీ చెప్పండి.", "One of the dishes still needs a choice. Please name that dish again."],
  MODULE_DISABLED: ["ఇది ఈ రెస్టారెంట్‌లో ఇప్పుడు ఆఫ్‌లో ఉంది.", "This is switched off at this restaurant."],
  STATE_CONFLICT: ["ఇది ఇప్పుడు చేయడం కుదరదు, పరిస్థితి మారింది.", "That is no longer possible; something changed meanwhile."],
  FORBIDDEN_SCOPE: ["దీనికి మీకు అనుమతి లేదు.", "You do not have permission for this."],
  NOT_FOUND: ["అది దొరకలేదు.", "I could not find that."],
};
export const problem = (err, language) =>
  (ERRORS[err.code] ?? ["క్షమించండి, ఇప్పుడు ఇది చేయలేకపోయాను. కొంచెం సేపట్లో మళ్ళీ ప్రయత్నించండి.",
    "Sorry, I could not do that right now. Please try again in a moment."])[language === "te" ? 0 : 1];
