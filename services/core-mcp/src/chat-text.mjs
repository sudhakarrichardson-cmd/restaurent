// Wording of the messages Core itself sends to a chat, Telugu and English.
const rupees = (paise) => `₹${(paise / 100).toLocaleString("en-IN", {
  minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

const when = (at, tz) => new Date(at).toLocaleString("en-IN", {
  timeZone: tz ?? "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

const TEXT = {
  order_accepted: {
    te: (p) => `✅ మీ ఆర్డర్ #${p.orderNumber} తీసుకున్నాం. వంట మొదలవుతోంది.`,
    en: (p) => `✅ Order #${p.orderNumber} is accepted. The kitchen is starting on it.`,
  },
  order_scheduled: {
    te: (p) => `✅ మీ ఆర్డర్ #${p.orderNumber} ${when(p.scheduledFor)} కి ఖాయం అయింది.`,
    en: (p) => `✅ Order #${p.orderNumber} is booked for ${when(p.scheduledFor)}.`,
  },
  order_rejected: {
    te: (p) => `క్షమించండి, మీ ఆర్డర్ #${p.orderNumber} తీసుకోలేకపోయాం.${p.reason ? ` కారణం: ${p.reason}` : ""}`,
    en: (p) => `Sorry, we could not take order #${p.orderNumber}.${p.reason ? ` Reason: ${p.reason}` : ""}`,
  },
  order_cancelled: {
    te: (p) => `మీ ఆర్డర్ #${p.orderNumber} రద్దు అయింది.${p.reason ? ` కారణం: ${p.reason}` : ""}`,
    en: (p) => `Order #${p.orderNumber} is cancelled.${p.reason ? ` Reason: ${p.reason}` : ""}`,
  },
  order_ready: {
    te: (p) => `🍽️ మీ ఆర్డర్ #${p.orderNumber} సిద్ధంగా ఉంది. వచ్చి తీసుకోండి.`,
    en: (p) => `🍽️ Order #${p.orderNumber} is ready. Please come and collect it.`,
  },
  order_out_for_delivery: {
    te: (p) => `🛵 మీ ఆర్డర్ #${p.orderNumber} బయలుదేరింది.${p.collectPaise ? ` చెల్లించాల్సింది ${rupees(p.collectPaise)}.` : ""}`,
    en: (p) => `🛵 Order #${p.orderNumber} is on its way.${p.collectPaise ? ` Please keep ${rupees(p.collectPaise)} ready.` : ""}`,
  },
  order_delivered: {
    te: (p) => `మీ ఆర్డర్ #${p.orderNumber} అందింది. ధన్యవాదాలు! ఎలా ఉందో ఇక్కడే చెప్పండి.`,
    en: (p) => `Order #${p.orderNumber} is delivered. Thank you! Tell us here how it was.`,
  },
  order_picked_up: {
    te: (p) => `ఆర్డర్ #${p.orderNumber} తీసుకున్నందుకు ధన్యవాదాలు! ఎలా ఉందో ఇక్కడే చెప్పండి.`,
    en: (p) => `Thank you for collecting order #${p.orderNumber}! Tell us here how it was.`,
  },
  order_delivery_failed: {
    te: (p) => `మీ ఆర్డర్ #${p.orderNumber} ఇవ్వలేకపోయాం.${p.reason ? ` కారణం: ${p.reason}.` : ""} రెస్టారెంట్ మిమ్మల్ని సంప్రదిస్తుంది.`,
    en: (p) => `We could not deliver order #${p.orderNumber}.${p.reason ? ` Reason: ${p.reason}.` : ""} The restaurant will contact you.`,
  },
  handover_alert: {
    te: (p) => `🙋 ${p.name || "ఒక కస్టమర్"} మీతో మాట్లాడాలనుకుంటున్నారు: "${p.reason}". వెబ్ షాప్‌లో Chats తెరిచి సమాధానం ఇవ్వండి.`,
    en: (p) => `🙋 ${p.name || "A customer"} wants to talk to a person: "${p.reason}". Open Chats in the web shop to answer.`,
  },
};

/** Text of a stored message: its own body, or a system template. */
export function renderMessage({ body, template, params, language }) {
  if (!template) return body ?? "";
  const words = TEXT[template];
  return words ? (words[language] ?? words.te)(params ?? {}) : "";
}
