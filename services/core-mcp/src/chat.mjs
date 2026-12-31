// Chat in Core (docs/chat-and-agents.md).
//
//  1. The channel API (/channel/*): the gateway hands in what a person wrote
//     and takes messages to send. Signed; it can touch chat tables only.
//  2. The chat gate: which tools a chat may use, and the rule that nothing
//     changes until the person has agreed. A write from a chat only stores a
//     proposal; confirm_action runs it after Core itself has read the
//     person's "yes" in a later message.
//  3. The staff side: read, answer and take over customer chats.
import { createHmac } from "node:crypto";
import { ApiError, allowDevAuth, normalizePhone, safeEqualHex, signToken } from "./auth.mjs";
import {
  TOOLS, assertOpenNow, assertUuid, audit, cartQuote, fetchItems, fetchOrder, getTenantConfig,
  identityByPhone, iso, isPlainObject, loadConfig, moduleEnabled, num, optionalString,
  registerChat, stableStringify, validationError, withActor,
} from "./tools.mjs";
import { isYes } from "../../../packages/contracts/chat-words.mjs";
import { renderMessage } from "./chat-text.mjs";

const FRONT = ["owner", "manager", "cashier"];
const CHANNELS = ["whatsapp", "telegram"];
const SESSION_SECONDS = 600;
const CONFIRM_MINUTES = 10;
const HUMAN_MODE_HOURS = 12; // a forgotten takeover ends by itself
const DEMO_SECRET = "dev-only-channel-secret-change-me";

// ------------------------------------------------------------ channel API --
export function channelSecret() {
  const value = process.env.CHAT_GATEWAY_SECRET || (allowDevAuth() ? DEMO_SECRET : "");
  if (!value) throw new ApiError("INTERNAL", "CHAT_GATEWAY_SECRET must be set", 500);
  return value;
}
export const signChannelCall = (secret, timestamp, action, rawBody) =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.${action}.${rawBody}`).digest("hex")}`;

function text(value, field, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw validationError(`${field} must be a text of 1..${max} characters`);
  }
  return value;
}
const asChannel = (tenantId) => ({ tenantId, role: "channel" });

// Activation and invite codes never belong in a chat (security ADR section 9).
const withoutCodes = (body) => body?.replace(
  /\b(?:[2-9A-HJKMNP-TV-Z]{4}[- ]){3}[2-9A-HJKMNP-TV-Z]{4}\b/g, "[code removed]") ?? null;

async function inbound(db, input) {
  const channel = CHANNELS.includes(input.channel) ? input.channel : null;
  if (!channel) throw validationError("unknown channel");
  const endpoint = text(input.endpoint, "endpoint", 100);
  const externalId = text(input.externalId, "externalId", 200);
  const messageId = text(input.messageId, "messageId", 300);
  const kind = input.kind === "voice" ? "voice" : "text";
  const body = withoutCodes(optionalString(input.text, "text", { max: 4000 }));
  const buttonId = optionalString(input.buttonId, "buttonId", { max: 200 });
  const name = optionalString(input.name, "name", { max: 100 });
  let phone = null;
  if (input.phone) phone = normalizePhone(input.phone);
  let slug = optionalString(input.slug, "slug", { max: 100 })?.toLowerCase() ?? null;
  if (buttonId?.startsWith("restaurant:")) slug = buttonId.slice(11);

  const resolve = (withSlug) => withActor(db, asChannel(null), (q) => q(
    "SELECT * FROM restaurent_app.chat_resolve($1,$2,$3,$4,$5)",
    [channel, endpoint, externalId, withSlug, phone]));
  if (buttonId === "restaurant_change") {
    await withActor(db, asChannel(null), (q) => q(
      "SELECT restaurent_app.chat_unbind($1,$2,$3)", [channel, endpoint, externalId]));
  }
  let [found] = await resolve(slug);
  if (!found.tenant_id) {
    const restaurants = await withActor(db, asChannel(null), (q) => q(
      "SELECT * FROM restaurent_app.chat_directory($1)", [channel]));
    if (restaurants.length !== 1) return { restaurants };
    [found] = await resolve(restaurants[0].slug);
    if (!found.tenant_id) return { restaurants: [] };
  }
  const tenantId = found.tenant_id;
  const who = found.phone_e164
    ? await identityByPhone(db, tenantId, found.phone_e164, { name })
    : { role: "guest", actorId: null, branchId: null, userId: null, customerId: null };

  const stored = await withActor(db, asChannel(tenantId), async (q) => {
    const [conversation] = await q(
      `INSERT INTO restaurent.conversation AS c
         (tenant_id, channel, endpoint, external_id, display_name, role, customer_id,
          membership_id, last_inbound_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
       ON CONFLICT (tenant_id, channel, endpoint, external_id) DO UPDATE SET
         display_name = coalesce(EXCLUDED.display_name, c.display_name),
         role = EXCLUDED.role, customer_id = EXCLUDED.customer_id,
         membership_id = EXCLUDED.membership_id, last_inbound_at = now(), updated_at = now(),
         -- Another person or role: nothing half-finished carries over, except
         -- a guest's cart when they share their number.
         state = CASE WHEN c.role = EXCLUDED.role OR (c.role = 'guest' AND EXCLUDED.role = 'customer')
                      THEN c.state ELSE '{}'::jsonb END,
         mode = CASE WHEN c.mode = 'human' AND c.handover_at > now() - make_interval(hours => $9)
                     THEN 'human' ELSE 'agent' END
       RETURNING *`,
      [tenantId, channel, endpoint, externalId, name, who.role, who.customerId,
       who.role === "guest" || who.role === "customer" ? null : who.actorId, HUMAN_MODE_HOURS]);
    const history = await q(
      `SELECT direction, author, body, template, params FROM restaurent.chat_message
        WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 12`, [conversation.id]);
    const [message] = await q(
      `INSERT INTO restaurent.chat_message
         (tenant_id, conversation_id, direction, author, kind, body, button_id, provider_id)
       VALUES ($1,$2,'in','person',$3,$4,$5,$6)
       ON CONFLICT (conversation_id, provider_id) WHERE direction = 'in' DO NOTHING
       RETURNING id`,
      [tenantId, conversation.id, kind, body, buttonId, messageId]);
    return { conversation, message, history };
  });
  if (!stored.message) return { duplicate: true };
  const { conversation } = stored;

  const actor = { ...who, tenantId, tenantSlug: found.slug, phone: found.phone_e164 };
  const config = await getTenantConfig(db, actor);
  const { token } = signToken({
    tenant_id: tenantId, tenant_slug: found.slug, branch_id: who.branchId, actor_id: who.actorId,
    user_id: who.userId, customer_id: who.customerId, role: who.role, phone: found.phone_e164,
    via: "chat", channel, conversation_id: conversation.id, message_id: stored.message.id,
  }, SESSION_SECONDS);
  return {
    tenantId, tenantSlug: found.slug, restaurant: config.public.name ?? found.slug,
    ownEndpoint: found.own_endpoint, conversationId: conversation.id, mode: conversation.mode,
    role: who.role, name: conversation.display_name, language: conversation.language,
    state: conversation.state, token,
    voice: moduleEnabled(config.public, "voice_ordering"),
    agents: isPlainObject(config.public.agents) ? config.public.agents : {},
    history: stored.history.reverse().map((m) => ({
      from: m.direction === "in" ? "person" : m.author,
      text: renderMessage({ ...m, language: conversation.language }),
    })),
  };
}

const queueMessage = (q, tenantId, conversationId, m) => q(
  `INSERT INTO restaurent.chat_message
     (tenant_id, conversation_id, direction, author, author_id, kind, body, template, params,
      buttons, delivery)
   VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,'queued')`,
  [tenantId, conversationId, m.author, m.authorId ?? null, m.kind ?? "text", m.body ?? null,
   m.template ?? null, m.params ? JSON.stringify(m.params) : null,
   m.buttons?.length ? JSON.stringify(m.buttons) : null]);

async function reply(db, input) {
  const tenantId = assertUuid(input.tenantId, "tenantId");
  const conversationId = assertUuid(input.conversationId, "conversationId");
  const messages = Array.isArray(input.messages) ? input.messages.slice(0, 5) : [];
  const state = input.state === undefined ? null : input.state;
  if (state !== null && (!isPlainObject(state) || JSON.stringify(state).length > 20_000)) {
    throw validationError("state must be a small object");
  }
  await withActor(db, asChannel(tenantId), async (q) => {
    const rows = await q(
      `UPDATE restaurent.conversation SET state = coalesce($2::jsonb, state),
              language = coalesce($3, language), updated_at = now()
        WHERE id = $1 RETURNING id`,
      [conversationId, state && JSON.stringify(state),
       ["te", "en"].includes(input.language) ? input.language : null]);
    if (!rows.length) throw new ApiError("NOT_FOUND", "conversation not found", 404);
    for (const m of messages) {
      await queueMessage(q, tenantId, conversationId, {
        author: "agent", kind: m.kind === "voice" ? "voice" : "text",
        body: text(m.text, "text", 4000),
        buttons: (m.buttons ?? []).slice(0, 10).map((b) => (b.contact
          ? { contact: true, title: text(b.title, "button title", 40) }
          : { id: text(b.id, "button id", 200), title: text(b.title, "button title", 40) })),
      });
    }
  });
  return { queued: messages.length };
}

async function outbox(db, input) {
  const channels = (Array.isArray(input.channels) ? input.channels : [])
    .filter((c) => CHANNELS.includes(c));
  if (!channels.length) return { messages: [] };
  const rows = await withActor(db, asChannel(null), (q) => q(
    "SELECT * FROM restaurent_app.chat_outbox_claim($1::text[], $2)",
    [channels, Number.isInteger(input.limit) ? input.limit : 20]));
  return {
    messages: rows.map((m) => ({
      id: m.id, channel: m.channel, endpoint: m.endpoint, externalId: m.external_id,
      kind: m.kind, text: renderMessage(m), buttons: m.buttons ?? [], language: m.language,
      template: m.template, params: m.params, windowOpen: m.window_open,
    })),
  };
}

async function sent(db, input) {
  const [row] = await withActor(db, asChannel(null), (q) => q(
    "SELECT restaurent_app.chat_outbox_done($1,$2,$3,$4) AS state",
    [assertUuid(input.id, "id"), optionalString(input.providerId, "providerId", { max: 300 }),
     input.error ? String(input.error).slice(0, 300) : null, input.retry === true]));
  return { state: row.state };
}

const CHANNEL_ACTIONS = { inbound, reply, outbox, sent };

export async function channelCall(db, { action, headers, rawBody }) {
  const secret = channelSecret();
  const timestamp = String(headers["x-chat-timestamp"] ?? "");
  const fresh = /^\d{1,12}$/.test(timestamp)
    && Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300;
  if (!fresh || !safeEqualHex(headers["x-chat-signature"],
    signChannelCall(secret, timestamp, action, rawBody))) {
    throw new ApiError("UNAUTHENTICATED", "invalid channel signature", 401);
  }
  const fn = Object.hasOwn(CHANNEL_ACTIONS, action) ? CHANNEL_ACTIONS[action] : null;
  if (!fn) throw new ApiError("NOT_FOUND", `unknown channel action: ${action}`, 404);
  let input;
  try { input = JSON.parse(rawBody); } catch { throw validationError("request body must be JSON"); }
  if (!isPlainObject(input)) throw validationError("request body must be a JSON object");
  return fn(db, input);
}

// ---------------------------------------------------------- tools for chats --
const orderNumberOf = async (db, actor, orderId) => {
  const o = await TOOLS.order_status(db, actor, { orderId: assertUuid(orderId, "orderId") });
  return { orderNumber: o.orderNumber, state: o.state,
    ...(actor.role === "chef" || actor.role === "delivery" ? {} : { totalPaise: o.totalPaise }) };
};
const orderStep = (to) => async (db, actor, input) => ({
  ...(await orderNumberOf(db, actor, input.orderId)), to: to ?? input.state,
  ...(input.reason ? { reason: input.reason } : {}),
});

async function priceOrItemChange(db, actor, input) {
  const { items } = await TOOLS.menu_browse(db, actor);
  const item = items.find((i) => i.id === input.itemId);
  if (!item) throw new ApiError("NOT_FOUND", "menu item not found", 404);
  const changes = [];
  if (input.pricePaise !== undefined) {
    if (!Number.isSafeInteger(input.pricePaise) || input.pricePaise <= 0) {
      throw validationError("pricePaise must be a positive number of paise");
    }
    const variant = item.variants.find((v) => v.id === input.variantId) ?? null;
    if (item.variants.length && !variant) {
      throw new ApiError("VALIDATION_ERROR", "this item has sizes; say which size", 400,
        { variants: item.variants.map((v) => ({ id: v.id, name: v.name, pricePaise: v.pricePaise })) });
    }
    changes.push({ field: "price", size: variant?.name ?? null,
      before: (variant ?? item).pricePaise, after: input.pricePaise });
  }
  for (const field of ["name", "description", "category"]) {
    if (input[field] !== undefined) {
      changes.push({ field, before: item[field] ?? null, after: input[field] });
    }
  }
  if (!changes.length) throw validationError("nothing to change");
  return { item: item.name, changes };
}

async function soldOutChange(db, actor, input) {
  if (typeof input.isAvailable !== "boolean") throw validationError("isAvailable must be true or false");
  const { items } = actor.role === "chef"
    ? await TOOLS.kitchen_menu(db, actor) : await TOOLS.menu_browse(db, actor);
  const item = items.find((i) => i.id === input.itemId);
  if (!item) throw new ApiError("NOT_FOUND", "menu item not found", 404);
  return { item: item.name, before: item.isAvailable, after: input.isAvailable };
}

async function orderBill(db, actor, input) {
  const delivery = input.orderType === "delivery";
  if (delivery && !input.address && !input.addressId) {
    throw validationError("delivery order needs address or addressId");
  }
  const priced = await cartQuote(db, actor, input);
  return withActor(db, actor, async (q) => {
    // Refuse now rather than after the customer has said yes.
    if (!input.slotId) await assertOpenNow(q, actor, (await loadConfig(q, actor)).public, priced.lines);
    const [address] = delivery && input.addressId ? await q(
      "SELECT line1, line2, city, pincode FROM restaurent.customer_address WHERE id = $1",
      [assertUuid(input.addressId, "addressId")]) : [];
    if (delivery && input.addressId && !address) {
      throw new ApiError("NOT_FOUND", "saved address not found", 404);
    }
    const [slot] = input.slotId ? await q(
      "SELECT starts_at FROM restaurent.slot WHERE id = $1", [assertUuid(input.slotId, "slotId")]) : [];
    if (input.slotId && !slot) throw new ApiError("NOT_FOUND", "slot not found", 404);
    const a = address ?? (isPlainObject(input.address) ? input.address : { line1: input.address });
    return {
      orderType: priced.orderType,
      lines: priced.lines.map((l, i) => ({
        name: l.name, size: l.variantName, addons: l.addons.map((x) => x.name), qty: l.qty,
        note: l.note, totalPaise: priced.quote.lines[i].line_total_paise,
      })),
      deliveryPaise: priced.quote.delivery?.total_paise ?? 0,
      totalPaise: priced.quote.grand_total_paise,
      address: delivery
        ? [a.line1, a.line2, a.area ?? a.city, a.pincode].filter(Boolean).join(", ") : null,
      scheduledFor: iso(slot?.starts_at), note: input.note ?? null,
    };
  });
}

async function settingsChange(db, actor, input) {
  if (!isPlainObject(input.changes)) throw validationError("changes must be an object");
  const { public: now } = await getTenantConfig(db, actor);
  return { changes: Object.entries(input.changes).flatMap(([group, value]) => (isPlainObject(value)
    ? Object.entries(value).map(([k, after]) => {
      const before = now[group]?.[k];
      return { field: `${group}.${k}`, after,
        before: (isPlainObject(before) ? before.enabled : before) ?? null };
    })
    : [{ field: group, before: null, after: value }])) };
}

// ------------------------------------------- stock, staff and bookings ------
// Bought prices never enter a chat, not even the owner's own.
const stockOut = (i) => ({ id: i.id, name: i.name, unit: i.unit, qty: i.qty, lowStockLevel: i.lowStockLevel, low: i.low });
const purchaseOut = (p) => ({ id: p.id, poNumber: p.poNumber, state: p.state, supplier: p.supplierName,
  lines: p.lines.map((l) => ({ name: l.name, unit: l.unit, qty: l.qty, receivedQty: l.receivedQty })) });
const bookingOut = (r) => ({ id: r.id, number: r.number, state: r.state, name: r.name, partySize: r.partySize,
  startsAt: r.startsAt, tables: r.tables, note: r.note });

async function stockChange(db, actor, input) {
  const { items } = await TOOLS.stock_list(db, actor);
  const item = items.find((i) => i.id === input.stockItemId);
  if (!item) throw new ApiError("NOT_FOUND", "stock item not found", 404);
  const after = { in: item.qty + input.qty, count: input.qty }[input.kind] ?? item.qty - input.qty;
  return { stock: item.name, unit: item.unit, kind: input.kind, qty: input.qty, before: item.qty,
    after: Math.round(after * 1000) / 1000, reason: input.reason ?? null };
}
async function purchaseStep(db, actor, input) {
  const { purchaseOrders } = await TOOLS.purchase_order_list(db, actor);
  const po = purchaseOrders.find((p) => p.id === input.purchaseOrderId);
  if (!po) throw new ApiError("NOT_FOUND", "purchase order not found", 404);
  const { id: _id, ...shown } = purchaseOut(po);
  return shown;
}
async function lowStockDraft(db, actor) {
  const { items } = await TOOLS.stock_list(db, actor, { lowOnly: true });
  const lines = items.filter((i) => i.onOrderQty === 0).map((i) => ({ name: i.name, unit: i.unit, qty: i.buyQty }));
  if (!lines.length) throw new ApiError("STATE_CONFLICT", "nothing is low, or it is already ordered", 409, { code: "NOTHING_LOW" });
  return { lines };
}
async function clockStep(db, actor, input) {
  const { atWork } = await TOOLS.my_work(db, actor);
  return { clock: input.action, atWork };
}
async function taskStep(db, actor, input) {
  const { tasks } = await TOOLS.task_list(db, actor, { openOnly: true });
  const task = tasks.find((x) => x.id === input.taskId);
  if (!task) throw new ApiError("NOT_FOUND", "task not found", 404);
  return { task: task.title, to: input.state };
}
async function newBooking(db, actor, input) {
  const { times, maxParty } = await TOOLS.reservation_availability(db, actor, {
    partySize: input.partySize, date: input.date });
  const at = times.find((x) => x.startsAt === iso(input.startsAt));
  if (!at) throw new ApiError("SLOT_CLOSED", "tables cannot be booked at that time", 409);
  if (!at.available) throw new ApiError("SLOT_FULL", "no table is free at that time", 409);
  return { booking: { startsAt: at.startsAt, partySize: input.partySize, name: input.name, maxParty } };
}
async function bookingStep(db, actor, input) {
  const { reservations } = await TOOLS.reservation_list(db, actor, input.date ? { from: input.date, to: input.date } : {});
  const r = reservations.find((x) => x.id === input.reservationId);
  if (!r) throw new ApiError("NOT_FOUND", "booking not found", 404);
  const { id: _id, note: _note, tables: _tables, ...shown } = bookingOut(r);
  return { booking: shown, to: input.state, reason: input.reason ?? null };
}

const id = { type: "string", format: "uuid" };
const date = { type: "string", format: "date" };
const object = (properties, required = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const cart = {
  lines: { type: "array", minItems: 1, maxItems: 50, items: object({
    itemId: id, variantId: id, addonIds: { type: "array", items: id },
    qty: { type: "integer", minimum: 1, maximum: 100 },
    note: { type: "string", maxLength: 200 },
  }, ["itemId", "qty"]) },
  orderType: { type: "string", enum: ["delivery", "takeaway"] },
  address: object({ line1: { type: "string" }, area: { type: "string" }, pincode: { type: "string" },
    landmark: { type: "string" } }, ["line1"]),
};
const orderId = object({ orderId: id }, ["orderId"]);
const ALL = ["guest", "customer", ...FRONT];

// Every tool a chat can reach. `summary` marks a change: it says, from live
// data, what would happen, and is shown to the person before they agree.
export const CHAT_TOOLS = {
  get_tenant_config: { roles: [...ALL, "chef", "delivery"], schema: object({}),
    description: "Restaurant name, opening, order types, delivery area and charge, payment methods." },
  menu_browse: { roles: ALL, schema: object({ session: { type: "string" } }),
    description: "Live menu: items, sizes, add-ons, selling prices (paise) and availability." },
  kitchen_menu: { roles: ["chef"], schema: object({}),
    description: "Dish names and whether each is available. No prices." },
  cart_quote: { roles: ALL, schema: object(cart, ["lines"]),
    description: "Exact bill for a cart. The only source for a total." },
  get_available_slots: { roles: ALL, schema: object({}),
    description: "Times that can be booked for a later order." },
  order_history: { roles: ["customer"], schema: object({}),
    description: "This customer's last orders and saved addresses." },
  order_status: { roles: ["customer", ...FRONT, "chef", "delivery"], schema: orderId,
    description: "State of one order." },
  order_queue: { roles: FRONT, schema: object({}), description: "Open orders of the restaurant." },
  kot_list: { roles: ["chef", ...FRONT], schema: object({}),
    description: "Kitchen tickets, without prices." },
  delivery_assigned_list: { roles: ["delivery"], schema: object({}),
    description: "Deliveries assigned to this person: address and amount to collect." },
  daily_sales: { roles: ["owner"], schema: object({ date: { type: "string", format: "date" } }),
    description: "Sales of one business day (default today): orders, totals, payments, top items." },
  feedback_list: { roles: ["owner", "manager"], schema: object({}),
    description: "Latest customer complaints and feedback." },
  feedback_submit: { roles: ["customer"],
    schema: object({ text: { type: "string", maxLength: 2000 }, orderId: id }, ["text"]),
    description: "Record the customer's complaint or feedback in their own words." },
  handover_request: { roles: ["guest", "customer"],
    schema: object({ reason: { type: "string", maxLength: 300 } }, ["reason"]),
    description: "Stop the assistant in this chat and call restaurant staff to answer." },

  order_place: { roles: ["customer"], summary: orderBill,
    schema: object({ ...cart, addressId: id, slotId: id, note: { type: "string", maxLength: 500 },
      paymentMethod: { type: "string", enum: ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"] },
    }, ["lines", "orderType"]),
    description: "Propose an order. It is placed only after the customer agrees to the bill." },
  order_cancel_request: { roles: ["customer", ...FRONT], summary: orderStep("cancelled"),
    schema: object({ orderId: id, reason: { type: "string", maxLength: 300 } }, ["orderId"]),
    description: "Propose cancelling an order." },
  order_accept: { roles: FRONT, summary: orderStep("accepted"), schema: orderId,
    description: "Propose accepting a waiting order; the kitchen ticket follows." },
  order_reject: { roles: FRONT, summary: orderStep("rejected"),
    schema: object({ orderId: id, reason: { type: "string", maxLength: 300 } }, ["orderId", "reason"]),
    description: "Propose refusing a waiting order, with the reason the customer will see." },
  order_kitchen_update: { roles: ["chef", ...FRONT], summary: orderStep(),
    schema: object({ orderId: id, state: { type: "string", enum: ["preparing", "ready"] } },
      ["orderId", "state"]),
    description: "Propose marking an order as being cooked or ready." },
  order_delivery_update: { roles: ["delivery", ...FRONT], summary: orderStep(),
    schema: object({ orderId: id, reason: { type: "string", maxLength: 300 }, state: { type: "string",
      enum: ["out_for_delivery", "delivered", "delivery_failed", "returned", "picked_up"] } },
    ["orderId", "state"]),
    description: "Propose a delivery step." },
  menu_item_update: { roles: ["owner"], summary: priceOrItemChange,
    schema: object({ itemId: id, variantId: id, pricePaise: { type: "integer", minimum: 1 },
      name: { type: "string" }, description: { type: "string" }, category: { type: "string" } },
    ["itemId"]),
    description: "Propose a new selling price (paise) or text of a dish. Give variantId for a size." },
  menu_item_availability_set: { roles: ["owner", "chef"], summary: soldOutChange,
    schema: object({ itemId: id, isAvailable: { type: "boolean" } }, ["itemId", "isAvailable"]),
    description: "Propose marking a dish sold out or available again." },
  config_update: { roles: ["owner"], summary: settingsChange,
    schema: object({ changes: object({
      modules: { type: "object" }, delivery: { type: "object" }, agents: { type: "object" } }) }, ["changes"]),
    description: "Propose switching a feature on or off, for example modules.web_ordering." },

  stock_list: { roles: [...FRONT, "chef"], schema: object({ lowOnly: { type: "boolean" } }),
    show: (r) => ({ items: r.items.map(stockOut), lowCount: r.lowCount }),
    description: "Stock on hand, with what is running low. No prices." },
  stock_move: { roles: [...FRONT, "chef"], summary: stockChange, keyed: true, show: (r) => ({ item: stockOut(r.item) }),
    schema: object({ stockItemId: id, kind: { type: "string", enum: ["in", "use", "waste", "count"] },
      qty: { type: "number", minimum: 0 }, reason: { type: "string", maxLength: 200 } }, ["stockItemId", "kind", "qty"]),
    description: "Propose a stock change: used, wasted (with a reason), and for owner and manager also arrived or counted." },
  purchase_order_list: { roles: ["owner", "manager"], schema: object({ openOnly: { type: "boolean" } }),
    show: (r) => ({ purchaseOrders: r.purchaseOrders.map(purchaseOut) }), description: "Purchase orders. No prices." },
  purchase_order_draft_low_stock: { roles: ["owner", "manager"], summary: lowStockDraft, schema: object({}),
    show: (r) => ({ drafts: r.drafts.map(purchaseOut) }),
    description: "Propose drafting purchase orders for everything that is low and not ordered yet." },
  purchase_order_confirm: { roles: ["owner"], summary: purchaseStep, schema: object({ purchaseOrderId: id }, ["purchaseOrderId"]),
    show: purchaseOut, description: "Propose confirming a drafted purchase order. Owner only." },
  purchase_order_receive: { roles: ["owner", "manager"], summary: purchaseStep, keyed: true, show: purchaseOut,
    schema: object({ purchaseOrderId: id }, ["purchaseOrderId"]),
    description: "Propose marking everything on a confirmed purchase order as arrived." },

  my_work: { roles: [...FRONT, "chef", "delivery"], schema: object({}),
    description: "This person's own attendance, hours of the last 7 days, next shifts and open tasks. No salary." },
  attendance_clock: { roles: [...FRONT, "chef", "delivery"], summary: clockStep,
    schema: object({ action: { type: "string", enum: ["in", "out"] } }, ["action"]),
    description: "Propose clocking this person in or out, at the present time." },
  attendance_list: { roles: ["owner", "manager"], schema: object({ from: date, to: date }),
    show: (r) => ({ from: r.from, to: r.to, people: r.people.map(({ membershipId: _m, ...p }) => p) }),
    description: "Who worked how long (default today) and who is at work now." },
  task_update: { roles: [...FRONT, "chef", "delivery"], summary: taskStep,
    schema: object({ taskId: id, state: { type: "string", enum: ["done"] } }, ["taskId", "state"]),
    description: "Propose marking a task as done." },

  reservation_availability: { roles: ALL, schema: object({ date, partySize: { type: "integer", minimum: 1 } }),
    description: "Times at which a table can be booked on one day, and whether one is free." },
  reservation_create: { roles: ["customer"], summary: newBooking, keyed: true, show: bookingOut,
    schema: object({ startsAt: { type: "string", format: "date-time" }, date, partySize: { type: "integer", minimum: 1 },
      name: { type: "string", maxLength: 100 }, note: { type: "string", maxLength: 300 } },
    ["startsAt", "date", "partySize", "name"]),
    description: "Propose a table booking. date is the business day of startsAt. The restaurant answers afterwards." },
  reservation_list: { roles: ["customer", ...FRONT], schema: object({ from: date, to: date }),
    show: (r) => ({ reservations: r.reservations.map(bookingOut) }),
    description: "Table bookings: a customer's own, or for staff one day's (default today) and all that wait for an answer." },
  reservation_update: { roles: ["customer", ...FRONT], summary: bookingStep, show: bookingOut,
    schema: object({ reservationId: id, state: { type: "string", enum: ["confirmed", "rejected", "cancelled"] },
      reason: { type: "string", maxLength: 300 } }, ["reservationId", "state"]),
    description: "Propose confirming, refusing (with a reason) or cancelling a table booking. A customer can only cancel, or accept another time that was offered." },
  report_prep: { roles: [...FRONT, "chef"], schema: object({ date }),
    description: "Dishes booked for one day, by time (default today). No prices." },
};
export const chatToolsFor = (role) => Object.entries(CHAT_TOOLS)
  .filter(([, t]) => t.roles.includes(role))
  .map(([name, t]) => ({ name, description: t.description, inputSchema: t.schema,
    annotations: { readOnlyHint: !t.summary && !["feedback_submit", "handover_request"].includes(name) } }));

// Only the fields a tool lists, so nothing unseen rides along to the change.
function pick(schema, input) {
  const unknown = Object.keys(input).filter((k) => !Object.hasOwn(schema.properties, k));
  if (unknown.length) throw validationError(`unknown field: ${unknown.join(", ")}`);
  const missing = schema.required.filter((k) => input[k] === undefined || input[k] === null);
  if (missing.length) throw validationError(`missing field: ${missing.join(", ")}`);
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== undefined));
}

async function propose(db, actor, tool, spec, payload) {
  const summary = await spec.summary(db, actor, payload);
  const confirmation = await withActor(db, actor, async (q) => {
    // One open question per chat: "yes" must have a single meaning.
    await q(`UPDATE restaurent.agent_confirmation SET status = 'replaced', decided_at = now()
              WHERE conversation_id = $1 AND status = 'pending'`, [actor.chat.conversationId]);
    const [row] = await q(
      `INSERT INTO restaurent.agent_confirmation
         (tenant_id, conversation_id, actor_id, actor_role, tool, payload, summary,
          proposed_message_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8, now() + make_interval(mins => $9))
       RETURNING id, expires_at`,
      [actor.tenantId, actor.chat.conversationId, actor.actorId, actor.role, tool,
       JSON.stringify(payload), JSON.stringify(summary), actor.chat.messageId, CONFIRM_MINUTES]);
    return row;
  });
  return { needsConfirmation: true, confirmationId: confirmation.id, tool, summary,
    expiresAt: iso(confirmation.expires_at) };
}

async function confirmAction(db, actor, input) {
  const confirmationId = assertUuid(input.confirmationId, "confirmationId");
  const accept = input.accept === true;
  const row = await withActor(db, actor, async (q) => {
    const [found] = await q(
      `SELECT *, expires_at <= now() AS expired FROM restaurent.agent_confirmation
        WHERE id = $1 AND conversation_id = $2 FOR UPDATE`,
      [confirmationId, actor.chat.conversationId]);
    if (!found) throw new ApiError("NOT_FOUND", "nothing to confirm", 404);
    if (found.status !== "pending" || found.expired) {
      throw new ApiError("STATE_CONFLICT", "this question is no longer open", 409,
        { reason: found.expired ? "expired" : found.status });
    }
    return found;
  });
  if (accept) {
    // Read the person's own message, not the agent's word for it.
    const [said] = await withActor(db, asChannel(actor.tenantId), (q) => q(
      `SELECT m.body, m.button_id, m.created_at > $3::timestamptz AS later
         FROM restaurent.chat_message m
        WHERE m.id = $1 AND m.conversation_id = $2 AND m.direction = 'in'`,
      [actor.chat.messageId, actor.chat.conversationId, row.created_at]));
    const agreed = said?.later && actor.chat.messageId !== row.proposed_message_id
      && (said.button_id ? said.button_id === `yes:${confirmationId}` : isYes(said.body));
    if (!agreed) {
      throw new ApiError("CONFIRMATION_REQUIRED", "the person has not agreed to this yet", 409);
    }
  }
  const spec = CHAT_TOOLS[row.tool];
  if (accept) {
    // Anything that changed since the question makes the answer out of date.
    const now = await spec.summary(db, actor, row.payload);
    if (stableStringify(JSON.parse(JSON.stringify(now))) !== stableStringify(row.summary)) {
      throw new ApiError(row.tool === "order_place" ? "PRICE_CHANGED" : "STATE_CONFLICT",
        "something changed since this was shown; ask again", 409);
    }
  }
  await withActor(db, actor, async (q) => {
    const done = await q(
      `UPDATE restaurent.agent_confirmation
          SET status = $2, decided_message_id = $3, decided_at = now()
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [confirmationId, accept ? "confirmed" : "declined", actor.chat.messageId]);
    if (!done.length) throw new ApiError("STATE_CONFLICT", "already answered", 409);
    if (accept) {
      await audit(q, actor, "chat.confirmed", "agent_confirmation", confirmationId,
        { tool: row.tool, channel: actor.chat.channel, summary: row.summary });
    }
  });
  if (!accept) return { declined: true, tool: row.tool };
  const extra = row.tool === "order_place" ? {
    idempotencyKey: confirmationId, expectedTotalPaise: row.summary.totalPaise,
    channel: actor.chat.channel, saveAddress: Boolean(row.payload.address),
  } : {};
  if (row.tool === "config_update") {
    extra.expectedVersion = (await getTenantConfig(db, actor)).configVersion;
  }
  if (spec.keyed) extra.idempotencyKey = confirmationId;
  const done = await TOOLS[row.tool](db, actor, { ...row.payload, ...extra });
  const result = spec.show ? spec.show(done) : done;
  return { done: true, tool: row.tool, summary: row.summary, result };
}

// Runs instead of the tool itself whenever the caller is a chat.
async function chatGate(db, actor, tool, input) {
  if (tool === "confirm_action") return confirmAction(db, actor, input);
  const spec = Object.hasOwn(CHAT_TOOLS, tool) ? CHAT_TOOLS[tool] : null;
  if (!spec || !spec.roles.includes(actor.role)) {
    throw new ApiError("FORBIDDEN_SCOPE", `${tool} is not available in this chat`, 403);
  }
  const payload = pick(spec.schema, input);
  if (spec.summary) return propose(db, actor, tool, spec, payload);
  const result = await TOOLS[tool](db, actor, payload);
  if (tool === "daily_sales") {
    await withActor(db, actor, (q) => audit(q, actor, "chat.read_sales", "tenant", actor.tenantId,
      { date: result.date, channel: actor.chat.channel }));
  }
  // Owner and staff sections hold set-up details that a chat never needs.
  if (tool === "get_tenant_config") {
    const { modules, order_types, payment_methods, delivery, timezone, name, minimum_order_paise,
      cancel_window_minutes, prep_minutes, agents } = result.public;
    return { public: { name, modules, order_types, payment_methods, delivery, timezone,
      minimum_order_paise, cancel_window_minutes, prep_minutes, agents } };
  }
  return spec.show ? spec.show(result) : result;
}

// ------------------------------------------------------- the tools themselves --
function requireRole(actor, roles, tool) {
  if (!actor || !roles.includes(actor.role)) {
    throw new ApiError("FORBIDDEN_SCOPE", `role ${actor?.role ?? "none"} may not use ${tool}`, 403);
  }
}
function requireChat(actor, tool) {
  if (!actor?.chat) throw new ApiError("FORBIDDEN_SCOPE", `${tool} works only inside a chat`, 403);
}

async function kitchenMenu(db, actor) {
  requireRole(actor, ["chef"], "kitchen_menu");
  const rows = await withActor(db, actor, (q) => q("SELECT * FROM restaurent_app.chef_menu()"));
  return { items: rows.map((r) => ({ id: r.id, name: r.name, isAvailable: r.is_available })) };
}

async function orderHistory(db, actor) {
  requireRole(actor, ["customer"], "order_history");
  return withActor(db, actor, async (q) => {
    const orders = await q(
      `SELECT * FROM restaurent.orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 5`,
      [actor.customerId]);
    const variants = await q(
      `SELECT id, order_id, variant_id FROM restaurent.order_item WHERE order_id = ANY($1::uuid[])`,
      [orders.map((o) => o.id)]);
    const variantOf = new Map(variants.map((v) => [v.id, v.variant_id]));
    const addresses = await q(
      `SELECT id, label, line1, line2, city, pincode FROM restaurent.customer_address
        WHERE customer_id = $1 ORDER BY is_default DESC, created_at DESC LIMIT 5`, [actor.customerId]);
    const result = [];
    for (const o of orders) {
      result.push({
        orderId: o.id, orderNumber: num(o.order_number), state: o.state, orderType: o.order_type,
        totalPaise: num(o.total_paise), createdAt: iso(o.created_at),
        scheduledFor: iso(o.scheduled_for),
        items: (await fetchItems(q, o.id)).map((i) => ({
          itemId: i.itemId, variantId: variantOf.get(i.id) ?? null, name: i.name,
          size: i.variantName, addonIds: i.addons.map((a) => a.id), qty: i.qty, note: i.note })),
      });
    }
    return { orders: result, addresses };
  });
}

async function feedbackSubmit(db, actor, input) {
  requireRole(actor, ["customer"], "feedback_submit");
  const body = text(input.text, "text", 2000);
  return withActor(db, actor, async (q) => {
    if (input.orderId) await fetchOrder(q, input.orderId); // own orders only
    const [row] = await q(
      `INSERT INTO restaurent.customer_feedback (tenant_id, customer_id, order_id, conversation_id, body)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [actor.tenantId, actor.customerId, input.orderId ?? null,
       actor.chat?.conversationId ?? null, body]);
    await audit(q, actor, "feedback.submit", "customer_feedback", row.id, {});
    return { feedbackId: row.id };
  });
}

async function feedbackList(db, actor) {
  requireRole(actor, ["owner", "manager"], "feedback_list");
  const rows = await withActor(db, actor, (q) => q(
    `SELECT f.id, f.body, f.created_at, o.order_number, o.customer_name_snapshot AS name
       FROM restaurent.customer_feedback f LEFT JOIN restaurent.orders o ON o.id = f.order_id
      WHERE f.tenant_id = $1 ORDER BY f.created_at DESC LIMIT 20`, [actor.tenantId]));
  return { feedback: rows.map((r) => ({ id: r.id, text: r.body, at: iso(r.created_at),
    orderNumber: num(r.order_number), name: r.name })) };
}

async function handoverRequest(db, actor, input) {
  requireChat(actor, "handover_request");
  const reason = text(input.reason, "reason", 300);
  await withActor(db, asChannel(actor.tenantId), async (q) => {
    const [mine] = await q(
      `UPDATE restaurent.conversation SET mode = 'human', handover_reason = $2,
              handover_at = now(), updated_at = now()
        WHERE id = $1 AND mode = 'agent' RETURNING display_name`,
      [actor.chat.conversationId, reason]);
    if (!mine) return;
    const staff = await q(
      `SELECT id FROM restaurent.conversation WHERE tenant_id = $1
          AND role IN ('owner','manager','cashier') ORDER BY updated_at DESC LIMIT 5`, [actor.tenantId]);
    for (const s of staff) {
      await queueMessage(q, actor.tenantId, s.id, { author: "system", template: "handover_alert",
        params: { name: mine.display_name, reason } });
    }
  });
  return { handedOver: true };
}

async function chatList(db, actor) {
  requireRole(actor, FRONT, "chat_list");
  const rows = await withActor(db, actor, (q) => q(
    `SELECT c.*, m.body, m.template, m.params, m.direction, m.created_at AS message_at
       FROM restaurent.conversation c
       LEFT JOIN LATERAL (SELECT * FROM restaurent.chat_message x WHERE x.conversation_id = c.id
                           ORDER BY x.seq DESC LIMIT 1) m ON true
      WHERE c.tenant_id = $1 AND c.role IN ('guest','customer')
      ORDER BY c.mode = 'human' DESC, c.updated_at DESC LIMIT 50`, [actor.tenantId]));
  return { chats: rows.map((c) => ({
    id: c.id, channel: c.channel, name: c.display_name, mode: c.mode,
    reason: c.mode === "human" ? c.handover_reason : null, lastAt: iso(c.message_at),
    lastFrom: c.direction, lastText: renderMessage(c),
  })) };
}

async function visibleChat(q, chatId) {
  const [chat] = await q("SELECT * FROM restaurent.conversation WHERE id = $1 AND role IN ('guest','customer')",
    [assertUuid(chatId, "chatId")]);
  if (!chat) throw new ApiError("NOT_FOUND", "chat not found", 404);
  return chat;
}

async function chatMessages(db, actor, input) {
  requireRole(actor, FRONT, "chat_messages");
  return withActor(db, actor, async (q) => {
    const chat = await visibleChat(q, input.chatId);
    const rows = await q(
      `SELECT * FROM (SELECT * FROM restaurent.chat_message WHERE conversation_id = $1
                       ORDER BY seq DESC LIMIT 100) x ORDER BY seq`, [chat.id]);
    return {
      id: chat.id, name: chat.display_name, channel: chat.channel, mode: chat.mode,
      reason: chat.mode === "human" ? chat.handover_reason : null,
      messages: rows.map((m) => ({ id: m.id, from: m.author, kind: m.kind, at: iso(m.created_at),
        text: renderMessage({ ...m, language: chat.language }), delivery: m.delivery })),
    };
  });
}

async function setChatMode(q, actor, chat, mode) {
  await q(`UPDATE restaurent.conversation SET mode = $2, updated_at = now(),
             handover_at = CASE WHEN $2 = 'human' THEN now() END WHERE id = $1`, [chat.id, mode]);
  if (chat.mode !== mode) await audit(q, actor, `chat.${mode}`, "conversation", chat.id, {});
}

async function chatReply(db, actor, input) {
  requireRole(actor, FRONT, "chat_reply");
  const body = text(input.text, "text", 2000);
  return withActor(db, actor, async (q) => {
    const chat = await visibleChat(q, input.chatId);
    // WhatsApp refuses free text a day after the customer last wrote.
    if (chat.channel === "whatsapp"
        && Date.now() - new Date(chat.last_inbound_at ?? 0).getTime() > 24 * 3_600_000) {
      throw new ApiError("STATE_CONFLICT",
        "WhatsApp allows replies only within 24 hours of the customer's last message; please call them", 409);
    }
    await queueMessage(q, actor.tenantId, chat.id, { author: "staff", authorId: actor.actorId, body });
    await setChatMode(q, actor, chat, "human"); // the assistant stays quiet while staff talk
    return { queued: true };
  });
}

async function chatMode(db, actor, input) {
  requireRole(actor, FRONT, "chat_mode");
  if (!["agent", "human"].includes(input.mode)) throw validationError("mode must be agent or human");
  return withActor(db, actor, async (q) => {
    await setChatMode(q, actor, await visibleChat(q, input.chatId), input.mode);
    return { mode: input.mode };
  });
}

registerChat({
  kitchen_menu: kitchenMenu, order_history: orderHistory, feedback_submit: feedbackSubmit,
  feedback_list: feedbackList, handover_request: handoverRequest, chat_list: chatList,
  chat_messages: chatMessages, chat_reply: chatReply, chat_mode: chatMode,
  confirm_action: () => { throw new ApiError("FORBIDDEN_SCOPE", "confirm_action works only inside a chat", 403); },
}, chatGate);

