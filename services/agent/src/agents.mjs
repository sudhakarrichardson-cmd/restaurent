// The 9 agents: the orchestrator picks one, that one answers. Rules only, so
// ordering works with no AI account; claude.mjs can take over the talking.
// An agent reads and proposes through its own MCP tools (skills.mjs). Core
// holds every change until the person agrees.
import { isNo, isYes } from "../../../packages/contracts/chat-words.mjs";
import {
  findDishes, languageOf, meaning, noteIn, numbers, timeIn, toLatin, withoutTime, words,
} from "./understand.mjs";
import { STATES, clock, dishes, doneText, problem, question, rupees, yesNo } from "./say.mjs";
import { onlyTools } from "./skills.mjs";
import { ToolError } from "./core-client.mjs";
import { bookTable, employeeAgent, inventoryAgent, prepPlan, tableBookings } from "./operations.mjs";

const OPEN = ["placed", "scheduled_pending_acceptance", "scheduled", "accepted", "preparing", "ready",
  "out_for_delivery", "delivery_failed"];

/** Orchestrator: which agent answers this. It never answers itself. */
export function route(role, m, text, awaiting, button = "") {
  const owner = { clock: "employee", task: "employee", stock: "inventory", po: "inventory" }[button.split(":")[0]];
  if (owner && role !== "guest" && role !== "customer") return owner;
  if (role === "guest" || role === "customer") {
    return !awaiting && !m.cancel && (m.human || m.complaint) && !m.margin && !m.table ? "support" : "order";
  }
  const has = (...keys) => keys.some((k) => m[k]);
  if ((has("inventory") && !m.soldOut) || has("stockChange")) return "inventory";
  if (has("employee")) return "employee";
  if (role === "delivery") return "delivery";
  if (role === "chef" || has("table", "prep")) return "kitchen";
  const order = numbers(text).length > 0;
  if (role === "owner") {
    if (has("price", "change") && order) return "owner";
    if (has("sales")) return "reports";
    if (has("margin")) return "owner";
    if (!awaiting && (has("orders", "accept", "reject", "preparing") || (order && has("ready", "cancel")))
        && !has("off", "on", "feedback")) return "kitchen";
    return "owner";
  }
  return has("sales") ? "reports" : "kitchen";
}

export async function handleTurn({ session, message, core, llm = null, now = Date.now() }) {
  const text = message.text ?? "";
  const state = structuredClone(session.state ?? {});
  // An address says nothing about the language ("Kavali" is a town and "want").
  const heard = state.awaiting === "address" && !/[\u0C00-\u0C7F]/.test(text) ? null : languageOf(text);
  let language = heard ?? session.language ?? "te";
  if (/^(english|ఇంగ్లీష్)$/i.test(text.trim())) language = "en";
  if (/^(telugu|తెలుగు)$/i.test(text.trim())) language = "te";
  const t = (te, en) => (language === "te" ? te : en);
  const m = meaning(text);
  const ctx = { session, message, text, button: message.buttonId ?? null, state, language, t, m, core, now, out: [] };
  ctx.say = (body, buttons = []) => { ctx.out.push({ text: body, buttons }); };
  const done = () => ({ messages: ctx.out, state: ctx.state, language });
  try {
    if (await answerOpenQuestion(ctx)) return done();
    if (message.shared) { // their phone number, just now: go on with the order
      ctx.agent = "order";
      ctx.tools = onlyTools(core, "order");
      if (state.booking && session.role === "customer") await bookTable(ctx);
      else if (state.cart?.length && session.role === "customer") await nextStep(ctx);
      else ctx.say(t("ధన్యవాదాలు, మీ నంబర్ అందింది. ఏం కావాలో చెప్పండి.", "Thank you, I have your number. What would you like?"));
      return done();
    }
    if (!text && !ctx.button) {
      ctx.say(t("నేను వాయిస్ మెసేజ్‌లు, టెక్స్ట్ మాత్రమే అర్థం చేసుకోగలను.", "I can read text and listen to voice messages only."));
      return done();
    }
    const name = route(session.role, m, text, state.awaiting, ctx.button ?? "");
    if (session.agents?.[name] === false) {
      if (session.role === "customer" || session.role === "guest") await callHuman(ctx, text || "-");
      else ctx.say(t("ఈ సహాయకుడిని యజమాని ఆఫ్ చేశారు.", "The owner has switched this assistant off."));
      return done();
    }
    ctx.agent = name;
    ctx.tools = onlyTools(core, name);
    if (m.margin && !(name === "order" && !/margin|profit|మార్జిన్|లాభం|కొన్న/i.test(text))) {
      ctx.say(t("కొన్న ధర, లాభం వివరాలు చాట్‌లో చెప్పను. అమ్మే ధరలు మాత్రమే చెప్పగలను.",
        "Bought prices and margins are never given in a chat. I can only tell selling prices."));
      return done();
    }
    if (llm && text && !ctx.button && !state.awaiting) {
      const answer = await llm(ctx);
      if (answer) {
        if (answer.proposal) ask(ctx, answer.proposal);
        else ctx.say(answer.text);
        return done();
      }
    }
    await AGENTS[name](ctx);
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    ctx.say(problem(err, language));
  }
  return done();
}

/** Show a proposal and remember that a yes or no is expected. */
export function ask(ctx, proposal, options) {
  ctx.state.confirmationId = proposal.confirmationId;
  ctx.state.confirming = proposal.tool;
  ctx.say(question(proposal, ctx.language, options), yesNo(proposal.confirmationId, ctx.language));
}

async function answerOpenQuestion(ctx) {
  const { state, button, t } = ctx;
  const pressed = /^(yes|no):(.+)$/.exec(button ?? "");
  const confirmationId = pressed?.[2] ?? state.confirmationId;
  const yes = pressed ? pressed[1] === "yes" : !button && isYes(ctx.text);
  const no = pressed ? pressed[1] === "no" : !button && isNo(ctx.text);
  if (!confirmationId || !(yes || no)) return false;
  const kind = state.confirming;
  delete state.confirmationId;
  delete state.confirming;
  try {
    const result = await ctx.core.confirm(confirmationId, yes);
    if (yes) {
      if (result.tool === "order_place") ctx.state = {};
      ctx.say(doneText(result, ctx.language));
    } else if (result.tool === "order_place") {
      ctx.say(t("సరే, ఆర్డర్ పెట్టలేదు. ఏం మార్చాలో చెప్పండి, లేదా \"క్లియర్\" అనండి.",
        "All right, nothing was ordered. Tell me what to change, or say \"clear\"."));
    } else ctx.say(t("సరే, ఏమీ మార్చలేదు.", "All right, nothing was changed."));
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    const stale = err.code === "STATE_CONFLICT" && err.details?.reason;
    ctx.say(stale ? t("ఆ ప్రశ్నకి సమయం అయిపోయింది. మళ్ళీ చెప్పండి.", "That question is no longer open. Please ask again.")
      : problem(err, ctx.language));
    // Same cart, fresh bill: the person sees the new total before saying yes.
    if (kind === "order_place" && (stale || err.code === "PRICE_CHANGED") && state.cart?.length) {
      ctx.agent = "order";
      ctx.tools = onlyTools(ctx.core, "order");
      await nextStep(ctx);
    }
  }
  return true;
}

async function callHuman(ctx, reason) {
  await onlyTools(ctx.core, "support").call("handover_request", { reason: reason.slice(0, 300) });
  ctx.state = { ...ctx.state, awaiting: undefined };
  ctx.say(ctx.t("సరే, రెస్టారెంట్ వాళ్ళకి చెప్పాను. వాళ్ళు ఇక్కడే మీకు సమాధానం ఇస్తారు.",
    "I have told the restaurant. Somebody will answer you right here."));
}

// ------------------------------------------------------------------ 1 order --
export const fits = (title, max = 20) => ([...title].length > max ? `${[...title].slice(0, max - 1).join("")}…` : title);
const shape = (line) => ({ itemId: line.itemId, qty: line.qty,
  ...(line.variantId ? { variantId: line.variantId } : {}),
  ...(line.addonIds?.length ? { addonIds: line.addonIds } : {}), ...(line.note ? { note: line.note } : {}) });

function toLine({ item, variant, addons, qty, note }) {
  const size = variant ?? item.variants.find((v) => v.name === "Regular") ?? item.variants[0] ?? null;
  return { itemId: item.id, name: item.name, variantId: size?.id ?? null, size: size?.name ?? null,
    addonIds: addons.map((a) => a.id), addons: addons.map((a) => a.name), qty, note };
}

function putInCart(state, line, add) {
  state.cart ??= [];
  const same = state.cart.find((c) => c.itemId === line.itemId && c.variantId === line.variantId
    && c.note === line.note && String(c.addonIds) === String(line.addonIds));
  if (same) same.qty = Math.min(100, add ? same.qty + line.qty : line.qty);
  else state.cart.push(line);
}

const priceOf = (item) => (item.variants.length
  ? item.variants.map((v) => `${v.name} ${rupees(v.pricePaise)}`).join(", ") : rupees(item.pricePaise));

function menuText(ctx, items) {
  const groups = new Map();
  for (const i of items.filter((x) => x.isAvailable)) {
    groups.set(i.category ?? "", [...groups.get(i.category ?? "") ?? [], i]);
  }
  return [...groups].map(([category, list]) => [category && `*${category}*`,
    ...list.map((i) => `${i.isVeg === false ? "🔴" : "🟢"} ${i.name}  ${priceOf(i)}`)]
    .filter(Boolean).join("\n")).join("\n\n");
}

async function orderAgent(ctx) {
  const { text, button, state, t, m, tools } = ctx;
  if (m.human && !button) return callHuman(ctx, text);
  if (button) return orderButton(ctx);
  if (state.awaiting === "address" && !m.cancel && !m.pickup && !m.menu) return takeAddress(ctx);
  if (m.table || (state.awaiting === "booking" && (numbers(text).length || timeIn(text) || m.cancel || m.clear))) return bookTable(ctx);
  delete state.awaiting; delete state.booking;

  if (m.cancel || m.clear) {
    if (state.cart?.length) {
      ctx.state = {};
      return ctx.say(t("సరే, లిస్ట్ ఖాళీ చేశాను. ఏం కావాలో చెప్పండి.", "All right, I cleared your list. What would you like?"));
    }
    if (m.cancel) return cancelOrder(ctx);
  }

  const { items } = await tools.call("menu_browse");
  const found = findDishes(withoutTime(text), items);
  const dishSaid = found.lines.length + found.ambiguous.length + found.missing.length > 0;
  const time = timeIn(text);

  if (!dishSaid) {
    if (m.repeat) return repeatOrder(ctx, items);
    if (m.bill) return showBill(ctx);
    if (m.status || (m.orders && (m.ready || m.out || m.delivered || numbers(text).length > 0))) return showStatus(ctx);
    if (m.eta && !time) return showEta(ctx);
  }
  if (m.remove && found.lines.length && state.cart?.length) {
    const drop = new Set(found.lines.map((l) => l.item.id));
    state.cart = state.cart.filter((c) => !drop.has(c.itemId));
    if (state.cart.length) return nextStep(ctx);
    return ctx.say(t("తీసేశాను. ఇప్పుడు లిస్ట్ ఖాళీ. ఏం కావాలి?", "Removed. Your list is empty now. What would you like?"));
  }
  const notes = [];
  if (found.missing.length) {
    notes.push(t(`క్షమించండి, "${found.missing.join(", ")}" మా మెనూలో లేదు.`,
      `Sorry, "${found.missing.join(", ")}" is not on our menu.`));
  }
  const asking = (m.price || m.available) && !found.lines.some((l) => l.counted);
  if (dishSaid && asking) {
    const about = [...found.lines.map((l) => l.item), ...found.ambiguous.flatMap((a) => a.items)];
    for (const item of about) {
      notes.push(item.isAvailable ? `${item.name}: ${priceOf(item)}`
        : t(`${item.name} ఇప్పుడు అయిపోయింది.`, `${item.name} is sold out right now.`));
    }
    if (about.some((i) => i.isAvailable)) notes.push(t("ఎన్ని కావాలో చెప్పండి.", "Tell me how many you would like."));
    return ctx.say(about.length ? notes.join("\n") : `${notes.join("\n")}\n\n${menuText(ctx, items)}`);
  }
  for (const l of found.lines) {
    if (!l.item.isAvailable) {
      notes.push(t(`${l.item.name} ఇప్పుడు అయిపోయింది.`, `${l.item.name} is sold out right now.`));
    } else putInCart(state, toLine(l), m.more);
  }
  // "Not that? Then this": the substitute is shown on the bill to agree to.
  if (m.delivery) state.orderType = "delivery";
  if (m.pickup) { state.orderType = "takeaway"; delete state.address; delete state.addressId; }

  const count = numbers(withoutTime(text));
  if (!dishSaid && state.cart?.length === 1 && count.length === 1 && !time && count[0] >= 1 && count[0] <= 100) {
    state.cart[0].qty = count[0];
    return nextStep(ctx);
  }
  if (!dishSaid && state.cart?.length && noteIn(words(text))) {
    for (const c of state.cart) c.note = noteIn(words(text));
    return nextStep(ctx);
  }
  if (found.ambiguous.length) {
    const [first] = found.ambiguous;
    if (notes.length) ctx.say(notes.join("\n"));
    const choices = first.items.filter((i) => i.isAvailable).slice(0, 10);
    return ctx.say(t("ఏది కావాలి?", "Which one would you like?"),
      choices.map((i) => ({ id: `item:${i.id}:${first.qty}`, title: fits(i.name, 24) })));
  }
  if (time && time.minutes === null && state.cart?.length) {
    if (notes.length) ctx.say(notes.join("\n"));
    return offerSlots(ctx, time);
  }
  if (time) {
    if (state.cart?.length) {
      const wait = await chooseSlot(ctx, time);
      if (wait) return undefined;
    } else state.wantedTime = time;
  }
  if (found.lines.some((l) => l.item.isAvailable) || (state.cart?.length && (m.delivery || m.pickup || time || isYes(text) || m.orders))) {
    if (notes.length) ctx.say(notes.join("\n"));
    if (state.wantedTime && !state.slotId) {
      const wanted = state.wantedTime;
      delete state.wantedTime;
      if (await chooseSlot(ctx, wanted)) return undefined;
    }
    return nextStep(ctx);
  }
  if (notes.length) return ctx.say(`${notes.join("\n")}\n\n${menuText(ctx, items)}`);
  if (m.thanks) return ctx.say(t("ధన్యవాదాలు! 🙏", "Thank you! 🙏"));
  if (m.menu || m.suggest || m.price || m.available || m.margin) {
    return ctx.say(`${menuText(ctx, items)}\n\n${t("ఏం కావాలో, ఎన్ని కావాలో చెప్పండి.", "Tell me what you would like and how many.")}`);
  }
  if (m.greeting || !text || m.orders) return welcome(ctx, items);
  // Two misses in a row: offer a person instead of going in circles.
  state.lost = (state.lost ?? 0) + 1;
  const buttons = [{ id: "menu", title: t("మెనూ", "Menu") }];
  if (state.lost >= 2) buttons.push({ id: "human", title: t("మనిషితో మాట్లాడాలి", "Talk to a person") });
  return ctx.say(t("క్షమించండి, సరిగ్గా అర్థం కాలేదు. ఉదాహరణ: \"రెండు మసాలా దోశ, ఒక కాఫీ\".",
    "Sorry, I did not understand. For example: \"2 masala dosa and 1 coffee\"."), buttons);
}

function welcome(ctx, items) {
  const { t, session } = ctx;
  const some = items.filter((i) => i.isAvailable).slice(0, 3).map((i) => i.name).join(", ");
  ctx.say(t(`నమస్కారం! ${session.restaurant} కి స్వాగతం. 🙏\nఏం కావాలో తెలుగులో లేదా ఇంగ్లీష్‌లో రాయండి, లేదా వాయిస్ మెసేజ్ పంపండి.\nమా దగ్గర: ${some}...`,
    `Welcome to ${session.restaurant}! 🙏\nWrite or send a voice message in Telugu or English and tell me what you would like.\nWe have ${some} and more.`),
  [{ id: "menu", title: t("మెనూ", "Menu") },
    ...(session.role === "customer" ? [{ id: "repeat", title: t("గత ఆర్డర్ మళ్ళీ", "Repeat last order") }] : []),
    ...(session.ownEndpoint ? [] : [{ id: "restaurant_change", title: t("వేరే రెస్టారెంట్", "Other restaurant") }])]);
}

async function orderButton(ctx) {
  const { button, state, t, tools } = ctx;
  const [kind, id, extra] = button.split(":");
  const items = async () => (await tools.call("menu_browse")).items;
  delete state.awaiting;
  switch (kind) {
    case "menu": return ctx.say(`${menuText(ctx, await items())}\n\n${t("ఏం కావాలో చెప్పండి.", "Tell me what you would like.")}`);
    case "table": return bookTable(ctx);
    case "human": return callHuman(ctx, t("మనిషితో మాట్లాడాలి", "Wants to talk to a person"));
    case "repeat": return repeatOrder(ctx, await items());
    case "clear": ctx.state = {}; return welcome(ctx, await items());
    case "item": {
      const item = (await items()).find((i) => i.id === id && i.isAvailable);
      if (!item) return ctx.say(t("అది ఇప్పుడు లేదు.", "That is not available right now."));
      putInCart(state, toLine({ item, variant: null, addons: [], qty: Number(extra) || 1, note: null }), false);
      return nextStep(ctx);
    }
    case "pick": {
      const line = state.cart?.[Number(id)];
      const addon = (await items()).find((i) => i.id === line?.itemId)?.addons.find((a) => a.id === extra && a.isAvailable);
      if (addon && !line.addonIds.includes(addon.id)) { line.addonIds.push(addon.id); line.addons.push(addon.name); }
      return nextStep(ctx);
    }
    case "type": state.orderType = id === "delivery" ? "delivery" : "takeaway"; return nextStep(ctx);
    case "addr":
      if (id === "new") return askAddress(ctx);
      state.addressId = id; delete state.address; return nextStep(ctx);
    case "slot": state.slotId = id; return nextStep(ctx);
    case "slots": return offerSlots(ctx, { day: 0, minutes: null });
    default: return welcome(ctx, await items());
  }
}

/** "Choose 1 of these" on a dish, one question at a time. */
async function askChoice(ctx) {
  const { items } = await ctx.tools.call("menu_browse");
  for (const [n, line] of ctx.state.cart.entries()) {
    const item = items.find((i) => i.id === line.itemId);
    for (const c of item?.choices ?? []) {
      const options = item.addons.filter((a) => a.choiceId === c.id);
      const picked = options.filter((a) => line.addonIds.includes(a.id));
      if (picked.length >= c.min && picked.length <= c.max) continue;
      if (picked.length > c.max) {
        line.addonIds = line.addonIds.filter((id) => !picked.some((p) => p.id === id));
        line.addons = line.addons.filter((name) => !picked.some((p) => p.name === name));
      }
      ctx.say(`${line.name}${line.size && line.size !== "Regular" ? ` (${line.size})` : ""}: ${c.name}? ${ctx.t("ఒకటి ఎంచుకోండి.", "Please choose one.")}`,
        options.filter((a) => a.isAvailable && !line.addonIds.includes(a.id)).slice(0, 10)
          .map((a) => ({ id: `pick:${n}:${a.id}`, title: fits(a.pricePaise ? `${a.name} +${rupees(a.pricePaise)}` : a.name, 24) })));
      return true;
    }
  }
  return false;
}

/** Ask for the one thing still missing, or show the bill. */
async function nextStep(ctx) {
  const { state, t, session, tools } = ctx;
  delete state.lost;
  if (!state.cart?.length) return ctx.say(t("ఏం కావాలో చెప్పండి.", "What would you like?"));
  const { public: config } = await tools.call("get_tenant_config");
  if (config.modules?.menu_choices === true && await askChoice(ctx)) return undefined;
  const types = config.order_types ?? ["delivery", "takeaway"];
  if (state.orderType && !types.includes(state.orderType)) {
    ctx.say(state.orderType === "delivery" ? t("ఇక్కడ డెలివరీ లేదు, వచ్చి తీసుకోవాలి.", "There is no delivery here, only collection.")
      : t("ఇక్కడ డెలివరీ మాత్రమే ఉంది.", "Only delivery is offered here."));
    delete state.orderType;
  }
  if (types.length === 1) [state.orderType] = types;
  if (!state.orderType) {
    return ctx.say(`${dishes(state.cart)}\n\n${t("ఇంటికి పంపాలా, మీరే వచ్చి తీసుకుంటారా?", "Shall we deliver it, or will you collect it?")}`,
      [{ id: "type:delivery", title: t("ఇంటికి పంపండి", "Deliver") }, { id: "type:takeaway", title: t("నేనే వస్తాను", "I will collect") }]);
  }
  if (session.role === "guest") {
    return ctx.say(t("ఆర్డర్ పెట్టడానికి మీ ఫోన్ నంబర్ కావాలి. కింద బటన్ నొక్కి పంపండి.",
      "To place the order we need your phone number. Please share it with the button below."),
    [{ contact: true, title: t("నా నంబర్ పంపు", "Share my number") }]);
  }
  if (state.orderType === "delivery" && !state.address && !state.addressId) {
    const { addresses } = await tools.call("order_history");
    if (!addresses.length) return askAddress(ctx);
    return ctx.say(t("ఏ చిరునామాకి పంపాలి?", "Where should we deliver?"), [
      ...addresses.slice(0, 2).map((a) => ({ id: `addr:${a.id}`, title: fits(a.line1) })),
      { id: "addr:new", title: t("కొత్త చిరునామా", "New address") }]);
  }
  const order = {
    lines: state.cart.map(shape), orderType: state.orderType,
    ...(state.orderType === "delivery" ? (state.addressId ? { addressId: state.addressId } : { address: state.address }) : {}),
    ...(state.slotId ? { slotId: state.slotId } : {}),
  };
  try {
    const methods = config.payment_methods ?? [];
    ask(ctx, await tools.call("order_place", order), { timeZone: config.timezone,
      payNote: state.orderType === "delivery"
        ? methods.includes("upi_on_delivery") ? t("💵 డెలివరీ సమయంలో నగదు లేదా UPI", "💵 Pay cash or UPI on delivery")
          : t("💵 డెలివరీ సమయంలో నగదు", "💵 Pay cash on delivery")
        : t("💵 కౌంటర్‌లో చెల్లించండి", "💵 Pay at the counter") });
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    if (err.code === "OUTSIDE_DELIVERY_AREA") {
      delete state.address; delete state.addressId;
      state.awaiting = "address";
      return ctx.say(problem(err, ctx.language), [{ id: "type:takeaway", title: t("నేనే వస్తాను", "I will collect") }]);
    }
    if (["SLOT_FULL", "SLOT_CLOSED", "SESSION_CLOSED"].includes(err.code)) {
      delete state.slotId;
      ctx.say(problem(err, ctx.language));
      return offerSlots(ctx, { day: 0, minutes: null });
    }
    if (err.code === "OUT_OF_STOCK") {
      const { items } = await tools.call("menu_browse");
      const on = new Set(items.filter((i) => i.isAvailable).map((i) => i.id));
      const gone = state.cart.filter((c) => !on.has(c.itemId));
      state.cart = state.cart.filter((c) => on.has(c.itemId));
      return ctx.say(gone.length ? t(`${gone.map((g) => g.name).join(", ")} ఇప్పుడే అయిపోయింది, లిస్ట్ నుంచి తీసేశాను.`,
        `${gone.map((g) => g.name).join(", ")} has just sold out, so I took it off your list.`) : problem(err, ctx.language));
    }
    if (/smallest order|minimum/i.test(err.message)) {
      const min = config.minimum_order_paise;
      return ctx.say(t(`కనీస ఆర్డర్ ${rupees(min)}. ఇంకేమైనా చేర్చండి.`, `The smallest order is ${rupees(min)}. Please add something.`));
    }
    throw err;
  }
  return undefined;
}

function askAddress(ctx) {
  ctx.state.awaiting = "address";
  ctx.say(ctx.t("మీ చిరునామా రాయండి: ఇంటి నంబర్, వీధి, ఏరియా, పిన్‌కోడ్.",
    "Please write your address: house number, street, area and pincode."));
}

async function takeAddress(ctx) {
  const { state, t, tools } = ctx;
  const { public: config } = await tools.call("get_tenant_config");
  const full = [state.addressText, ctx.text.replace(/\s+/g, " ").trim()].filter(Boolean).join(", ").slice(0, 400);
  const pincode = /(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/.exec(toLatin(full))?.[0].replace(/\s/, "") ?? null;
  const latin = words(full).join(" ");
  const area = (config.delivery?.service_areas ?? []).find((a) => latin.includes(words(a).join(" "))) ?? null;
  let line1 = full.replace(/(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/, "").replace(/[\s,]+$/, "").trim();
  if (line1.length < 4 || !(pincode || area)) {
    state.awaiting = "address";
    state.addressText = line1;
    return ctx.say(line1.length < 4 ? t("ఇంటి నంబర్, వీధి కూడా చెప్పండి.", "Please add the house number and street.")
      : t("పిన్‌కోడ్ లేదా ఏరియా కూడా చెప్పండి.", "Please add the pincode or area."));
  }
  delete state.awaiting; delete state.addressText; delete state.addressId;
  let place = area;
  if (area && line1.toLowerCase().endsWith(area) && line1.length > area.length + 4) {
    place = line1.slice(-area.length);
    line1 = line1.slice(0, -area.length).replace(/[\s,]+$/, "");
  }
  state.address = { line1, ...(place ? { area: place } : {}), ...(pincode ? { pincode } : {}) };
  return nextStep(ctx);
}

export const zoned = (ms, timeZone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
};
/** Returns true when the person still has to choose. */
async function chooseSlot(ctx, time) {
  const { public: config } = await ctx.tools.call("get_tenant_config");
  const tz = config.timezone ?? "Asia/Kolkata";
  const { slots } = await ctx.tools.call("get_available_slots");
  const day = zoned(ctx.now + time.day * 86_400_000, tz).date;
  const hit = slots.find((s) => {
    const at = zoned(Date.parse(s.startsAt), tz);
    return s.isBookable && at.date === day && time.minutes >= at.minutes && time.minutes < at.minutes + 30;
  });
  if (hit) { ctx.state.slotId = hit.id; return false; }
  await offerSlots(ctx, time);
  return true;
}
async function offerSlots(ctx, time) {
  const { t, tools } = ctx;
  const { public: config } = await tools.call("get_tenant_config");
  const tz = config.timezone ?? "Asia/Kolkata";
  const wanted = ctx.now + time.day * 86_400_000;
  const open = (await tools.call("get_available_slots")).slots.filter((s) => s.isBookable)
    .filter((s) => !time.day || zoned(Date.parse(s.startsAt), tz).date === zoned(wanted, tz).date);
  if (!open.length) return ctx.say(t("ఆ రోజుకి బుక్ చేసే సమయాలు లేవు. ఇప్పుడే పంపాలా?", "No times can be booked for that day. Shall we send it now instead?"));
  if (time.minutes !== null) {
    const gap = (s) => Math.abs(zoned(Date.parse(s.startsAt), tz).minutes - time.minutes);
    open.sort((a, b) => gap(a) - gap(b));
  }
  return ctx.say(time.minutes === null ? t("ఏ సమయానికి కావాలి?", "What time would you like?")
    : t("ఆ సమయానికి బుకింగ్ లేదు. దగ్గరి సమయాలు ఇవి:", "That time cannot be booked. The nearest times are:"),
  open.slice(0, 6).map((s) => ({ id: `slot:${s.id}`, title: clock(s.startsAt, "en", tz) })));
}

async function lastOrders(ctx) {
  if (ctx.session.role === "guest") return [];
  return (await ctx.tools.call("order_history")).orders;
}
const noOrders = (ctx) => ctx.say(ctx.t("మీ పేరు మీద ఆర్డర్ ఏదీ కనిపించలేదు.", "I cannot find an order of yours."));
const chosen = (orders, text) => {
  const n = numbers(text).find((x) => orders.some((o) => o.orderNumber === x));
  return orders.find((o) => o.orderNumber === n) ?? null;
};

async function showStatus(ctx) {
  const orders = await lastOrders(ctx);
  if (!orders.length) return noOrders(ctx);
  const asked = numbers(ctx.text).filter((n) => n > 20);
  const one = chosen(orders, ctx.text);
  if (asked.length && !one) {
    return ctx.say(ctx.t(`#${asked[0]} మీ ఆర్డర్లలో లేదు.`, `#${asked[0]} is not one of your orders.`));
  }
  const live = one ? [one] : orders.filter((o) => OPEN.includes(o.state));
  return ctx.say((live.length ? live : orders.slice(0, 1)).map((o) =>
    `#${o.orderNumber}: ${STATES[o.state]?.[ctx.language === "te" ? 0 : 1] ?? o.state}`
    + (o.scheduledFor && OPEN.includes(o.state) ? ` (${clock(o.scheduledFor, ctx.language)})` : "")).join("\n"));
}

async function showEta(ctx) {
  const { public: config } = await ctx.tools.call("get_tenant_config");
  const min = config.prep_minutes ?? 20;
  ctx.say(ctx.t(`వంటకి సుమారు ${min} నిమిషాలు పడుతుంది, డెలివరీ అయితే ప్రయాణ సమయం అదనం. ఇది అంచనా మాత్రమే.`,
    `Cooking takes about ${min} minutes, plus the ride if we deliver. This is an estimate only.`));
}

async function showBill(ctx) {
  const orders = await lastOrders(ctx);
  const order = chosen(orders, ctx.text) ?? orders[0];
  if (!order) return noOrders(ctx);
  const o = await ctx.tools.call("order_status", { orderId: order.orderId });
  const q = o.quote ?? {};
  const row = (label, paise) => (paise ? `${label}  ${rupees(paise)}` : "");
  ctx.say([
    `🧾 #${o.orderNumber}${o.invoice ? `  (${o.invoice.number})` : ""}`,
    dishes(o.items.map((i) => ({ name: i.name, size: i.variantName, addons: i.addons.map((a) => a.name), qty: i.qty, totalPaise: i.lineTotalPaise }))),
    row(ctx.t("డెలివరీ", "Delivery"), q.delivery?.total_paise),
    row(ctx.t("ఇందులో CGST", "CGST included"), q.cgst_total_paise), row(ctx.t("ఇందులో SGST", "SGST included"), q.sgst_total_paise),
    row(ctx.t("ఇందులో IGST", "IGST included"), q.igst_total_paise),
    `*${ctx.t("మొత్తం", "Total")}  ${rupees(o.totalPaise)}*`,
  ].filter(Boolean).join("\n"));
}

async function repeatOrder(ctx, items) {
  const last = (await lastOrders(ctx))[0];
  if (!last) return noOrders(ctx);
  const note = noteIn(words(ctx.text));
  const byId = new Map(items.map((i) => [i.id, i]));
  const gone = [];
  ctx.state.cart = last.items.flatMap((l) => {
    const item = byId.get(l.itemId);
    const size = item?.variants.find((v) => v.id === l.variantId) ?? null;
    if (!item?.isAvailable || (l.variantId && !size?.isAvailable)) { gone.push(l.name); return []; }
    return [toLine({ item, variant: size, addons: item.addons.filter((a) => l.addonIds.includes(a.id)), qty: l.qty, note: note ?? l.note })];
  });
  ctx.state.orderType ??= last.orderType;
  if (gone.length) ctx.say(ctx.t(`${gone.join(", ")} ఇప్పుడు లేదు.`, `${gone.join(", ")} is not available now.`));
  return nextStep(ctx);
}

async function cancelOrder(ctx) {
  const orders = (await lastOrders(ctx)).filter((o) => OPEN.includes(o.state));
  const order = chosen(orders, ctx.text) ?? (orders.length === 1 ? orders[0] : null);
  if (!orders.length) return noOrders(ctx);
  if (!order) {
    return ctx.say(ctx.t(`ఏ ఆర్డర్ రద్దు చేయాలి? ఉదా: "${orders[0].orderNumber} రద్దు"`, `Which order? For example: "cancel ${orders[0].orderNumber}"`)
      + `\n${orders.map((o) => `#${o.orderNumber}  ${rupees(o.totalPaise)}`).join("\n")}`);
  }
  if (["preparing", "ready", "out_for_delivery"].includes(order.state)) {
    // The kitchen has started: a person decides, not the assistant.
    ctx.say(ctx.t(`ఆర్డర్ #${order.orderNumber} వంట ఇప్పటికే మొదలైంది, నేను రద్దు చేయలేను.`,
      `Order #${order.orderNumber} is already being cooked, so I cannot cancel it.`));
    return callHuman(ctx, `cancel #${order.orderNumber}: ${ctx.text}`);
  }
  return ask(ctx, await ctx.tools.call("order_cancel_request", { orderId: order.orderId }));
}

// ---------------------------------------------------------------- 7 support --
async function supportAgent(ctx) {
  const { t, text, m, session } = ctx;
  if (m.human || session.role === "guest") return callHuman(ctx, text);
  const { orders } = await ctx.tools.call("order_history");
  await ctx.tools.call("feedback_submit", { text: text.slice(0, 2000), ...(orders[0] ? { orderId: orders[0].orderId } : {}) });
  ctx.say(t("ఇలా జరిగినందుకు క్షమించండి. 🙏 మీ ఫిర్యాదు రెస్టారెంట్ యజమానికి నమోదు చేశాను. ఎవరితోనైనా మాట్లాడాలా?",
    "I am sorry about this. 🙏 I have recorded your complaint for the restaurant owner. Would you like to talk to somebody?"),
  [{ id: "human", title: t("అవును, మాట్లాడాలి", "Yes, please") }]);
  return undefined;
}

// ---------------------------------------------------------- 8 reports, 5, 6 --
async function reportsAgent(ctx) {
  const { t, m, session } = ctx;
  if (session.role !== "owner") {
    return ctx.say(t("అమ్మకాల వివరాలు యజమానికి మాత్రమే.", "Sales figures are for the owner only."));
  }
  let args = {};
  if (m.yesterday) {
    const today = await ctx.tools.call("daily_sales");
    args = { date: new Date(Date.parse(`${today.date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) };
  }
  const s = await ctx.tools.call("daily_sales", args);
  const [y, mo, d] = s.date.split("-");
  const method = { cash: t("నగదు", "Cash"), upi: "UPI" };
  return ctx.say([
    `📊 ${d}-${mo}-${y}`,
    t(`ఆర్డర్లు: ${s.orderCount}`, `Orders: ${s.orderCount}`),
    `*${t("అమ్మకాలు", "Sales")}: ${rupees(s.grossPaise)}*`,
    `${t("వసూలు", "Collected")}: ${rupees(s.collectedPaise)}`
      + (s.byMethod.length ? ` (${s.byMethod.map((x) => `${method[x.method] ?? x.method} ${rupees(x.collectedPaise)}`).join(", ")})` : ""),
    s.topItems.length ? `${t("ఎక్కువగా అమ్మినవి", "Top dishes")}: ${s.topItems.map((i) => `${i.name} (${i.qty})`).join(", ")}` : "",
  ].filter(Boolean).join("\n"));
}

// ------------------------------------------------------------------ 2 owner --
async function pickItem(ctx, items) {
  const found = findDishes(ctx.text, items);
  const all = [...found.lines.map((l) => l.item), ...found.ambiguous.flatMap((a) => a.items)];
  if (all.length === 1) return found.lines[0] ?? null;
  ctx.say(all.length ? ctx.t(`ఏది? ${all.map((i) => i.name).join(", ")}`, `Which one? ${all.map((i) => i.name).join(", ")}`)
    : ctx.t("ఏ ఐటమ్? మెనూలో ఉన్న పేరు చెప్పండి.", "Which dish? Please use the name on the menu."));
  return null;
}

async function soldOut(ctx, items) {
  const line = await pickItem(ctx, items);
  if (!line) return undefined;
  const isAvailable = !ctx.m.soldOut;
  if (line.item.isAvailable === isAvailable) {
    return ctx.say(ctx.t(`${line.item.name} ఇప్పటికే అలాగే ఉంది.`, `${line.item.name} is already ${isAvailable ? "on sale" : "sold out"}.`));
  }
  return ask(ctx, await ctx.tools.call("menu_item_availability_set", { itemId: line.item.id, isAvailable }));
}

async function ownerAgent(ctx) {
  const { t, m, text, button, state, tools } = ctx;
  if (button?.startsWith("size:") && state.price) {
    const { itemId, pricePaise } = state.price;
    delete state.price;
    return ask(ctx, await tools.call("menu_item_update", { itemId, pricePaise, variantId: button.slice(5) }));
  }
  if (m.feedback) {
    const { feedback } = await tools.call("feedback_list");
    return ctx.say(feedback.length ? feedback.slice(0, 5).map((f) =>
      `• ${f.orderNumber ? `#${f.orderNumber} ` : ""}${f.name ?? ""}: ${f.text}`).join("\n")
      : t("ఫిర్యాదులు ఏవీ లేవు.", "There are no complaints."));
  }
  if ((m.off || m.on) && /web|online|వెబ్|ఆన్‌?లైన్/i.test(text)) {
    return ask(ctx, await tools.call("config_update", { changes: { modules: { web_ordering: !m.off } } }));
  }
  const { items } = await tools.call("menu_browse");
  const [amount] = numbers(text).slice(-1);
  if (amount && (m.price || m.change)) {
    const line = await pickItem(ctx, items);
    if (!line) return undefined;
    const pricePaise = amount * 100;
    if (m.tomorrow) ctx.say(t("రేపటి నుంచి అని ముందుగా పెట్టలేను. అవును అంటే ఇప్పుడే మారుతుంది.", "I cannot schedule this for tomorrow. If you say yes, it changes now."));
    if (line.item.variants.length && !line.variant) {
      state.price = { itemId: line.item.id, pricePaise };
      return ctx.say(t(`${line.item.name}: ఏ సైజ్ ధర ${rupees(pricePaise)} చేయాలి?`, `${line.item.name}: which size should cost ${rupees(pricePaise)}?`),
        line.item.variants.slice(0, 10).map((v) => ({ id: `size:${v.id}`, title: fits(`${v.name} ${rupees(v.pricePaise)}`, 24) })));
    }
    return ask(ctx, await tools.call("menu_item_update", { itemId: line.item.id, pricePaise,
      ...(line.variant ? { variantId: line.variant.id } : {}) }));
  }
  if (m.soldOut || (m.back && findDishes(text, items).lines.length)) return soldOut(ctx, items);
  if (m.price || m.menu) {
    const about = findDishes(text, items).lines.map((l) => l.item);
    return ctx.say(about.length ? about.map((i) => `${i.name}: ${priceOf(i)}`).join("\n") : menuText(ctx, items));
  }
  return ctx.say(t(`నమస్కారం! ఇలా అడగండి:\n• ఈరోజు అమ్మకాలు ఎంత?\n• చికెన్ బిర్యానీ ధర 230 చేయండి\n• స్వీట్ లస్సీ అయిపోయింది\n• పెండింగ్ ఆర్డర్లు\n• స్టాక్\n• attendance\n• table bookings\n• ఫిర్యాదులు (complaints)\n• web orders ఆపండి`,
    "Hello! You can say:\n• today's sales\n• change chicken biryani price to 230\n• sweet lassi sold out\n• pending orders\n• stock\n• attendance\n• table bookings\n• complaints\n• stop web orders"));
}

// ---------------------------------------------------------------- 3 kitchen --
const kot = (o) => `#${o.orderNumber}${o.tableName ? ` (${o.tableName})` : ""}  ${o.items.map((i) => `${i.qty}× ${i.name}${i.variantName && i.variantName !== "Regular" ? ` (${i.variantName})` : ""}`
  + `${i.addons?.length ? ` + ${i.addons.map((a) => a.name).join(", ")}` : ""}${i.note ? ` [${i.note}]` : ""}`).join(", ")}`;

/** The order somebody means: by number, or the only one it can be. */
function whichOrder(ctx, orders) {
  const one = chosen(orders, ctx.text);
  if (one) return one;
  if (orders.length === 1 && !numbers(ctx.text).length) return orders[0];
  ctx.say(orders.length ? ctx.t(`ఏ ఆర్డర్? నంబర్ చెప్పండి: ${orders.map((o) => `#${o.orderNumber}`).join(", ")}`,
    `Which order? Say the number: ${orders.map((o) => `#${o.orderNumber}`).join(", ")}`)
    : ctx.t("అలాంటి ఆర్డర్ ఇప్పుడు లేదు.", "There is no such order right now."));
  return null;
}
export const reasonIn = (text) => (/(?:because|reason|కారణం|ఎందుకంటే|[:-])\s*(.{3,300})$/i.exec(text)?.[1]
  ?? text.replace(/reject|refuse|cancel|order|ఆర్డర్|#?\d+/gi, "").trim()) || null;

async function kitchenAgent(ctx) {
  const { t, m, text, state, tools, session } = ctx;
  const chef = session.role === "chef";
  if (m.table && !chef) return tableBookings(ctx);
  if (m.prep) return prepPlan(ctx);
  const say = (o) => ask(ctx, o);
  if (state.awaiting === "reason") {
    const orderId = state.rejecting;
    delete state.awaiting; delete state.rejecting;
    return say(await tools.call("order_reject", { orderId, reason: text.slice(0, 300) }));
  }
  if (chef && (m.soldOut || m.back) && !numbers(text).length) {
    const { items } = await tools.call("kitchen_menu");
    const bare = items.map((i) => ({ ...i, variants: [], addons: [] }));
    if (findDishes(text, bare).lines.length || !m.ready) return soldOut(ctx, bare);
  }
  const step = m.ready ? "ready" : m.preparing ? "preparing" : null;
  if (chef) {
    const { orders } = await tools.call("kot_list");
    if (step) {
      const fit = orders.filter((o) => (step === "ready" ? o.state === "preparing" : o.state === "accepted"));
      const order = whichOrder(ctx, chosen(orders, text) ? orders : fit);
      return order && say(await tools.call("order_kitchen_update", { orderId: order.orderId, state: step }));
    }
    return ctx.say(orders.length ? `${orders.map((o) => `${kot(o)}  (${STATES[o.state]?.[ctx.language === "te" ? 0 : 1]})`).join("\n")}\n\n`
      + t("ఉదా: \"12 మొదలు\", \"12 రెడీ\"", "For example: \"start 12\", \"12 ready\"") : t("వంటగదిలో ఆర్డర్లు లేవు.", "No orders in the kitchen."));
  }
  const { orders } = await tools.call("order_queue");
  const waiting = orders.filter((o) => ["placed", "scheduled_pending_acceptance"].includes(o.state));
  if (m.reject) {
    const order = whichOrder(ctx, waiting);
    if (!order) return undefined;
    const reason = reasonIn(text);
    if (reason) return say(await tools.call("order_reject", { orderId: order.orderId, reason }));
    state.awaiting = "reason"; state.rejecting = order.orderId;
    return ctx.say(t("కారణం చెప్పండి. కస్టమర్‌కి ఇది కనిపిస్తుంది.", "What is the reason? The customer will see it."));
  }
  if (m.accept) {
    const order = whichOrder(ctx, waiting);
    return order && say(await tools.call("order_accept", { orderId: order.orderId }));
  }
  if (step) {
    const order = whichOrder(ctx, orders.filter((o) => (step === "ready" ? o.state === "preparing" : o.state === "accepted")));
    return order && say(await tools.call("order_kitchen_update", { orderId: order.orderId, state: step }));
  }
  if (!orders.length) return ctx.say(t("ఇప్పుడు ఆర్డర్లు ఏవీ లేవు.", "There are no open orders."));
  return ctx.say(`${orders.slice(0, 15).map((o) => `${kot(o)}  ${rupees(o.totalPaise)}  (${STATES[o.state]?.[ctx.language === "te" ? 0 : 1]})`).join("\n")}\n\n`
    + t("ఉదా: \"12 accept\", \"12 reject స్టాక్ లేదు\", \"12 రెడీ\"", "For example: \"accept 12\", \"reject 12 no stock\", \"12 ready\""));
}

// --------------------------------------------------------------- 4 delivery --
async function deliveryAgent(ctx) {
  const { t, m, text, tools } = ctx;
  const { orders } = await tools.call("delivery_assigned_list");
  const step = m.failed ? "delivery_failed" : m.delivered ? "delivered" : m.out ? "out_for_delivery" : null;
  if (step) {
    const from = step === "out_for_delivery" ? ["ready", "delivery_failed", "returned"] : ["out_for_delivery"];
    const order = whichOrder(ctx, chosen(orders, text) ? orders : orders.filter((o) => from.includes(o.state)));
    return order && ask(ctx, await tools.call("order_delivery_update", { orderId: order.orderId, state: step,
      ...(step === "delivery_failed" ? { reason: reasonIn(text) ?? text } : {}) }));
  }
  return ctx.say(orders.length ? `${orders.map((o) => `#${o.orderNumber}  ${o.deliveryAddress}\n📞 ${o.phoneToCall ?? "-"}  💵 ${rupees(o.collectAmountPaise)}  (${STATES[o.state]?.[ctx.language === "te" ? 0 : 1]})`).join("\n\n")}\n\n`
    + t("ఉదా: \"12 started\", \"12 delivered\"", "For example: \"12 started\", \"12 delivered\"") : t("మీకు ఇచ్చిన డెలివరీలు లేవు.", "You have no deliveries."));
}

const AGENTS = {
  order: orderAgent, support: supportAgent, owner: ownerAgent, kitchen: kitchenAgent,
  delivery: deliveryAgent, reports: reportsAgent,
  inventory: inventoryAgent, employee: employeeAgent,
};
