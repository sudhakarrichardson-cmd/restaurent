// The restaurant's public website (/site/<slug>): story, menu, hours, address
// and a link to the shop. Rendered here on the server from the same public
// settings and menu as the shop, so there is one place to change a price.
// Works without JavaScript. Missing details are left out, never invented.
import { brandColors } from "./brand.js";
import { configPayload, menuPayload, normConfig, normMenu } from "./core-api.js";
import { mealPicture } from "./site-picture.mjs";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN",
  { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });

const TEXT = {
  en: { skip: "Skip to content", story: "Our story", menu: "Menu", dishes: "Our dishes", visit: "Visit us", order: "Order online",
    call: "Call", other: "తెలుగు", openNow: "Open now", closedNow: "Closed now",
    until: (x) => `until ${x}`, opens: (x) => `opens at ${x}`, hours: "Opening hours", address: "Address", phone: "Phone",
    directions: "Get directions", delivery: "Home delivery", from: "from", soldOut: "Sold out today",
    taxIncluded: "Prices include GST.", taxExtra: "GST is added to these prices.",
    minOrder: (x) => `Smallest order ${x}`, charge: (x) => `Delivery ${x}`, freeAbove: (x) => `free from ${x}`,
    veg: "Vegetarian", nonVeg: "Non-vegetarian", closing: "Hungry already?",
    sampleMenu: "Test page: the menu, prices, hours and delivery charges are samples.",
    breakfast: "Breakfast", lunch: "Lunch", snacks: "Snacks", dinner: "Dinner",
    404: ["We could not find this restaurant", "Please check the web address."],
    503: ["This page is not available right now", "Please try again in a minute."] },
  te: { skip: "విషయానికి వెళ్ళండి", story: "మా కథ", menu: "మెనూ", dishes: "మా వంటకాలు", visit: "మమ్మల్ని కలవండి", order: "ఆర్డర్ చేయండి",
    call: "కాల్ చేయండి", other: "English", openNow: "ఇప్పుడు తెరిచి ఉంది", closedNow: "ఇప్పుడు మూసి ఉంది",
    until: (x) => `${x} వరకు`, opens: (x) => `${x}కి తెరుస్తారు`, hours: "తెరిచి ఉండే సమయాలు", address: "చిరునామా", phone: "ఫోన్",
    directions: "దారి చూడండి", delivery: "హోమ్ డెలివరీ", from: "కనీసం", soldOut: "ఈ రోజు అయిపోయింది",
    taxIncluded: "ధరల్లో GST కలిసి ఉంది.", taxExtra: "ఈ ధరలకు GST అదనం.",
    minOrder: (x) => `కనీస ఆర్డర్ ${x}`, charge: (x) => `డెలివరీ ${x}`, freeAbove: (x) => `${x} నుంచి ఉచితం`,
    veg: "శాకాహారం", nonVeg: "మాంసాహారం", closing: "ఆకలిగా ఉందా?",
    sampleMenu: "పరీక్ష పేజీ: మెనూ, ధరలు, సమయాలు, డెలివరీ చార్జీలు నమూనా మాత్రమే.",
    breakfast: "అల్పాహారం", lunch: "మధ్యాహ్న భోజనం", snacks: "స్నాక్స్", dinner: "రాత్రి భోజనం",
    404: ["ఈ రెస్టారెంట్ కనబడలేదు", "దయచేసి వెబ్ చిరునామా సరిచూడండి."],
    503: ["ఈ పేజీ ఇప్పుడు అందుబాటులో లేదు", "దయచేసి ఒక నిమిషం తర్వాత ప్రయత్నించండి."] },
};

/* ---------- data ---------- */
export async function loadSite({ coreUrl, slug, forwardedFor, fetchImpl = fetch }) {
  const tool = async (name, body) => {
    const r = await fetchImpl(new URL(`/api/tools/${name}`, coreUrl), { method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": forwardedFor || "" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const envelope = await r.json();
    if (!envelope.ok)
      throw Object.assign(new Error(envelope.error?.message || `core answered ${r.status}`), { status: r.status });
    return envelope.data;
  };
  const [config, menu] = await Promise.all([
    tool("get_tenant_config", configPayload(slug)), tool("menu_browse", menuPayload(slug))]);
  if (config.public?.modules?.website === false)
    throw Object.assign(new Error("website is switched off"), { status: 404 });
  return { slug, config, menu };
}

/* ---------- opening hours ---------- */
const minutes = (v) => { const m = String(v ?? "").match(/^(\d{1,2}):(\d{2})/); return m ? m[1] * 60 + +m[2] : null; };
const clock = (min, lang) => {
  const h = Math.floor(min / 60) % 24, m = min % 60;
  const time = `${(h + 11) % 12 + 1}${m ? ":" + String(m).padStart(2, "0") : ""}`;
  if (lang !== "te") return `${time} ${h >= 12 ? "pm" : "am"}`;
  const part = h < 4 || h >= 19 ? "రాత్రి" : h < 12 ? "ఉదయం" : h < 16 ? "మధ్యాహ్నం" : "సాయంత్రం";
  return `${part} ${time}`;
};
// Meal times that touch (lunch to 15:30, snacks from 15:30) are one opening.
// A meal that ends after midnight ends on the next day (above 1440).
export function openingState(sessions, now, timeZone) {
  const spans = [];
  for (const s of [...sessions].sort((a, b) => a.from - b.from)) {
    const last = spans.at(-1);
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else spans.push({ from: s.from, to: s.to });
  }
  if (!spans.length) return null;
  if (spans[0].from === 0 && spans.at(-1).to >= 1440) spans.at(-1).to = 1440 + spans[0].to;
  const at = minutes(new Intl.DateTimeFormat("en-GB",
    { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now));
  for (const minute of [at, at + 1440]) {
    const span = spans.find((x) => minute >= x.from && minute < x.to);
    if (span) return { open: true, until: span.to - span.from >= 1440 ? null : span.to };
  }
  return { open: false, opens: (spans.find((x) => x.from > at) ?? spans[0]).from };
}

/* ---------- page ---------- */
const stylesheet = `<link rel="icon" href="data:,"><link rel="stylesheet" href="/site.css">`;
const head = (lang, title, extra = "") => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>${stylesheet}${extra}</head>`;

export function renderError(status, lang = "en") {
  const [title, text] = TEXT[lang][status];
  return `${head(lang, title, `<meta name="robots" content="noindex">`)}
<body class="problem"><main><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`;
}

const paragraphs = (text) => text.split(/\n\s*\n/).map((p) => `<p>${esc(p.trim())}</p>`).join("");
const lines = (text) => esc(text).replace(/\n/g, "<br>");
const picture = (src, alt, eager) =>
  `<img src="${esc(src)}" alt="${esc(alt)}"${eager ? "" : ` loading="lazy"`}>`;

export function renderSite({ slug, config: raw, menu: rawMenu }, { lang = "en", now = new Date() } = {}) {
  const t = TEXT[lang], pub = raw.public ?? {}, web = pub.website ?? {}, delivery = pub.delivery ?? {};
  const c = normConfig(raw, slug), { sessions, categories } = normMenu(rawMenu);
  const say = (key) => (lang === "te" && web[`${key}_te`]) || web[key] || "";
  const story = say("story"), address = say("address");
  const tagline = say("tagline") || c.description;
  const name = (lang === "te" && web.name_te) || c.name;
  const phones = [c.phone, ...(web.more_phones ?? [])].filter(Boolean).map((p) => String(p).replace(/[^\d+]/g, ""));
  const phone = phones[0];
  const phoneText = (p) => p.replace(/^\+91(\d{5})(\d{5})$/, "+91 $1 $2");
  // The dishes the restaurant is known for: all of them until there is a menu
  // with prices, after that only the ones with a photo.
  const dishes = (web.dishes ?? []).filter((d) => !categories.length || d.photo_url);
  const dishName = (d) => (lang === "te" && d.name_te) || d.name;
  const opening = web.hero_photo_url ? picture(web.hero_photo_url, name, true)
    : (web.dishes ?? []).filter((d) => d.photo_url).slice(0, 4);
  const shown = dishes.filter((d) => d.photo_url), named = dishes.filter((d) => !d.photo_url);
  const meals = sessions.filter((s) => s.enabled).map((s) => {
    const from = minutes(s.start), end = minutes(s.end);
    return { name: s.name, from, to: end <= from ? end + 1440 : end };
  }).filter((s) => s.from !== null && Number.isFinite(s.to));
  const state = openingState(meals, now, pub.timezone || "Asia/Kolkata");
  const colors = brandColors(c.seed);
  const query = lang === "te" ? "?lang=te" : "?lang=en";
  const here = `/site/${encodeURIComponent(slug)}`;
  const orderUrl = `/r/${encodeURIComponent(slug)}${query}`;
  const canOrder = c.webOrdering && categories.length > 0;
  const mapUrl = web.map_url || (web.address
    && `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${c.name}, ${web.address.replace(/\n/g, ", ")}`)}`);
  const areas = [...(delivery.service_areas ?? []).map((a) => a.replace(/(^|\s)\p{Ll}/gu, (x) => x.toUpperCase())),
    ...(delivery.service_pincodes ?? [])];
  const delivers = canOrder && c.deliveryEnabled && areas.length > 0;
  const button = (cls = "") => canOrder ? `<a class="button ${cls}" href="${orderUrl}">${esc(t.order)}</a>` : "";
  const hasVisit = address || phone || meals.length > 0 || delivers;

  const data = { "@context": "https://schema.org", "@type": "Restaurant", name: c.name,
    ...(tagline ? { description: tagline } : {}), ...(phone ? { telephone: phone } : {}),
    ...(web.address ? { address: web.address.replace(/\n/g, ", ") } : {}),
    ...(web.hero_photo_url?.startsWith("https:") ? { image: web.hero_photo_url } : {}) };
  const extra = `
<meta name="description" content="${esc(tagline || c.name)}">
<meta name="theme-color" content="${colors?.primary ?? "#9A3412"}">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(name)}">
<meta property="og:description" content="${esc(tagline || c.name)}">
${data.image ? `<meta property="og:image" content="${esc(data.image)}">` : ""}
<link rel="alternate" hreflang="en" href="${here}?lang=en"><link rel="alternate" hreflang="te" href="${here}?lang=te">
${colors ? `<style>:root{--primary:${colors.primary};--deep:${colors.pressed};--tint:${colors.tint}}</style>` : ""}
<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;

  const dish = (it) => {
    const price = it.variants.length ? Math.min(...it.variants.map((v) => v.price)) : it.price;
    return `<li${it.available ? "" : ` class="sold-out"`}>
      <span class="mark ${it.veg ? "veg" : "nonveg"}" role="img" aria-label="${esc(it.veg ? t.veg : t.nonVeg)}"></span>
      <span class="dish">${esc((lang === "te" && web.menu_names_te?.[it.name]) || it.name)}${it.description ? `<small>${esc(it.description)}</small>` : ""}${
        it.available ? "" : `<small>${esc(t.soldOut)}</small>`}</span>
      <span class="price">${it.variants.length ? `<small>${esc(t.from)}</small> ` : ""}${esc(inr(price))}</span></li>`;
  };

  return `${head(lang, tagline ? `${name} | ${tagline}` : name, extra)}
<body>
<a class="skip" href="#main">${esc(t.skip)}</a>
<header class="bar">
  <a class="name" href="${here}${query}">${c.logoUrl ? picture(c.logoUrl, "", true) : ""}<span>${esc(name)}</span></a>
  <nav>${story ? `<a class="jump" href="#story">${esc(t.story)}</a>` : ""}${
    dishes.length ? `<a class="jump" href="#dishes">${esc(t.dishes)}</a>` : ""}${
    categories.length ? `<a class="jump" href="#menu">${esc(t.menu)}</a>` : ""}${
    hasVisit ? `<a class="jump" href="#visit">${esc(t.visit)}</a>` : ""}
    <a class="language" lang="${lang === "te" ? "en" : "te"}" href="${here}?lang=${lang === "te" ? "en" : "te"}">${t.other}</a>
    ${button("small")}</nav>
</header>
<main id="main">
${pub.sample_menu ? `<p class="sample-menu">${esc(t.sampleMenu)}</p>` : ""}
<section class="hero${web.hero_photo_url ? " with-photo" : ""}">
  <div class="hero-text">
    ${state ? `<p class="state ${state.open ? "open" : "closed"}">${esc(state.open ? t.openNow : t.closedNow)}${
      state.open ? (state.until !== null ? `, ${esc(t.until(clock(state.until, lang)))}` : "") : `, ${esc(t.opens(clock(state.opens, lang)))}`}</p>` : ""}
    <h1>${esc(name)}</h1>
    ${tagline ? `<p class="tagline">${esc(tagline)}</p>` : ""}
    <p class="actions">${button("light")}${phone ? `<a class="button ${canOrder ? "outline" : "light"}" href="tel:${esc(phone)}">${esc(t.call)}</a>` : ""}</p>
  </div>
  <div class="hero-picture">${typeof opening === "string" ? opening : opening.length < 4 ? mealPicture
    : `<div class="mosaic">${opening.map((d) => picture(d.photo_url, dishName(d), true)).join("")}</div>`}</div>
</section>
${story ? `<section class="story${web.story_photo_url ? " with-photo" : ""}" id="story">
  <h2>${esc(t.story)}</h2><div class="prose">${paragraphs(story)}</div>
  ${web.story_photo_url ? picture(web.story_photo_url, "", false) : ""}
</section>` : ""}
${dishes.length ? `<section class="menu" id="dishes">
  <div class="section-head"><h2>${esc(t.dishes)}</h2></div>
  ${shown.length ? `<ul class="photos">${shown.map((d) =>
    `<li>${picture(d.photo_url, "", false)}<h3>${esc(dishName(d))}</h3></li>`).join("")}</ul>` : ""}
  ${named.length ? `<ul class="names">${named.map((d) => `<li>${esc(dishName(d))}</li>`).join("")}</ul>` : ""}
</section>` : ""}
${categories.length ? `<section class="menu" id="menu">
  <div class="section-head"><h2>${esc(t.menu)}</h2>${
    c.gstEnabled ? `<p>${esc(c.pricesIncludeTax ? t.taxIncluded : t.taxExtra)}</p>` : ""}</div>
  <div class="menu-columns">${categories.map((g) => `<div class="group"><h3>${esc(g.name)}</h3>
    <ul>${g.items.map(dish).join("")}</ul></div>`).join("")}</div>
  ${canOrder ? `<p class="menu-order"><strong>${esc(t.closing)}</strong>${button()}</p>` : ""}
</section>` : ""}
${hasVisit ? `<section class="visit" id="visit">
  <h2>${esc(t.visit)}</h2>
  <div class="facts">
    ${address ? `<div><h3>${esc(t.address)}</h3><p>${lines(address)}</p>${
      mapUrl ? `<p><a href="${esc(mapUrl)}" target="_blank" rel="noopener">${esc(t.directions)}</a></p>` : ""}</div>` : ""}
    ${meals.length ? `<div><h3>${esc(t.hours)}</h3><dl>${meals.map((m) =>
      `<div><dt>${esc(t[m.name] ?? m.name.replace(/^./, (x) => x.toUpperCase()))}</dt><dd>${clock(m.from, lang)} – ${clock(m.to, lang)}</dd></div>`).join("")}</dl></div>` : ""}
    ${phone ? `<div><h3>${esc(t.phone)}</h3>${phones.map((p) => `<p><a href="tel:${esc(p)}">${esc(phoneText(p))}</a></p>`).join("")}</div>` : ""}
    ${delivers ? `<div><h3>${esc(t.delivery)}</h3><p>${esc(areas.join(", "))}</p><p>${[
      c.deliveryCharge ? t.charge(inr(c.deliveryCharge)) + (c.freeAbove ? `, ${t.freeAbove(inr(c.freeAbove))}` : "") : "",
      c.minOrder ? t.minOrder(inr(c.minOrder)) : ""].filter(Boolean).map(esc).join("<br>")}</p></div>` : ""}
  </div>
</section>` : ""}
</main>
<footer><span>${esc(name)}</span>${canOrder ? `<a href="${orderUrl}">${esc(t.order)}</a>` : ""}</footer>
</body></html>`;
}
