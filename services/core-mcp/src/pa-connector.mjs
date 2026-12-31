// PA Connector plugin: PlotFarms Personal Assistant inbound adapter
// (VegiStore/Textiles pattern — frozen App Interface v1, docs/pa-connector.md).
//
//   POST /pa/inbound   { app_id, action, ... }
//   headers: x-pa-timestamp (unix seconds), x-pa-signature: sha256=<hex>
//            HMAC_SHA256(secret, "<timestamp>.<raw body>")
//
// Actions: check_availability (no order written; audit-logged) /
// place_order (idempotent on pa_request_id) / order_status (plain words) /
// cancel (only when the capability is declared in config and inside the
// cancel window). Declared capabilities (scheduled_orders / delivery /
// takeaway / cancel) are enforced server-side: undeclared/false = refused.
//
// Switch: public_config.modules.pa_connector.enabled, default OFF — off is
// a clean MODULE_DISABLED rejection (design §12.9.3 name) after HMAC
// verification (so an unauthenticated caller learns nothing). Connection details live in
// owner_config.pa_connector { app_id, secret_env, branch_id?,
// service_pincodes?, rate_limit_per_minute? }; secret_env is the NAME of
// a server env var (must match PA_*), never a secret value. app_id ->
// tenant/branch mapping is resolved server-side (restaurent_app.pa_resolve_app);
// request fields can never assert tenant/branch/role.
//
// Authenticated requests run as claim role 'pa' (migration 0004): RLS
// limits it to selling-price menu reads and channel='pa' orders in its
// tenant+branch. place_order enters the SAME order pipeline as web
// (orderPlace: server price/GST truth, atomic slot reserve SLOT_FULL,
// cashier accept/KOT/bill unchanged, audit source=pa).
//
// Rule 7: PA responses are built field-by-field below and NEVER contain
// bought price/margin/cost/supplier/customer history — those fields are
// absent from the response shape, not nulled. item_cost stays owner-only.
import { createHash, createHmac } from "node:crypto";
import {
  ApiError, allowDevAuth, normalizePhone, safeEqualHex,
} from "./auth.mjs";
import {
  assertPlainObject, audit, fetchItems, fetchOrder, isPlainObject, iso,
  loadConfig, num, optionalString, orderPlace, priceCart, pricingConfig,
  transitionOrder, validationError, withActor,
} from "./tools.mjs";

export const PA_ACTIONS = ["check_availability", "place_order", "order_status", "cancel"];
const TIMESTAMP_TOLERANCE_SECONDS = 300; // replay window
const DEV_DEMO_SECRET = "dev-only-pa-demo-secret-change-me";

// ------------------------------------------------------------- rate limit --
// In-process fixed-window limiter per app_id (config
// rate_limit_per_minute, default 60). Single-instance slice: a multi-
// instance deploy must move this to a shared store (docs/pa-connector.md).
const rateWindows = new Map(); // appId -> { windowStartMs, count }
export function resetPaRateLimits() { rateWindows.clear(); }

function assertRateLimit(appId, limitPerMinute, nowMs) {
  const limit = Number.isSafeInteger(limitPerMinute) && limitPerMinute > 0
    ? limitPerMinute : 60;
  const windowStartMs = Math.floor(nowMs / 60_000) * 60_000;
  const entry = rateWindows.get(appId);
  if (!entry || entry.windowStartMs !== windowStartMs) {
    rateWindows.set(appId, { windowStartMs, count: 1 });
    return;
  }
  entry.count += 1;
  if (entry.count > limit) {
    throw new ApiError("RATE_LIMITED", "PA connector rate limit exceeded; retry shortly", 429);
  }
}

// ------------------------------------------------------------------- auth --
const unauthenticated = () =>
  new ApiError("PA_UNAUTHENTICATED", "PA authentication failed", 401);

function secretFor(secretEnv) {
  // Config holds only the env var NAME; PA_* prefix stops a config edit
  // from pointing the connector at an unrelated server secret.
  // A missing/invalid secret config is a PRE-AUTH failure: it must be
  // indistinguishable from an unknown app_id / wrong secret, otherwise
  // probing app_ids leaks which restaurants exist (and their config
  // state). The operator-facing detail goes to the server log only —
  // never the env var value, which is not in config/repo anyway.
  if (!secretEnv || typeof secretEnv !== "string"
      || !/^PA_[A-Z0-9_]{2,60}$/.test(secretEnv)) {
    console.error(JSON.stringify({
      level: "error", service: "core-mcp",
      msg: "PA connector secret_env missing or not a PA_* env name",
    }));
    throw unauthenticated();
  }
  const value = process.env[secretEnv];
  if (value) return value;
  if (secretEnv === "PA_DEMO_SECRET" && allowDevAuth()) return DEV_DEMO_SECRET;
  console.error(JSON.stringify({
    level: "error", service: "core-mcp",
    msg: `PA connector secret env ${secretEnv} is not set on the server`,
  }));
  throw unauthenticated();
}

export function paSignature(secret, timestamp, rawBody) {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

// Stable per-app actor uuid (idempotency actor_key + audit actor_id).
function paActorId(appId) {
  const hex = createHash("sha256").update(`pa-connector:${appId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function resolveApp(db, appId) {
  if (!appId || typeof appId !== "string" || appId.length > 128) throw unauthenticated();
  const rows = await db.withClaims({ role: "preauth" }, (q) =>
    q("SELECT * FROM restaurent_app.pa_resolve_app($1)", [appId]));
  if (!rows.length) throw unauthenticated(); // unknown app_id == wrong secret
  if (rows.length > 1) {
    // Duplicate app_id across tenants: migration 0006's unique index
    // prevents this in new data; if legacy data slips through, refuse
    // hard — never resolve to an arbitrary tenant. Pre-auth, so the
    // refusal is indistinguishable from an unknown app_id.
    console.error(JSON.stringify({
      level: "error", service: "core-mcp",
      msg: "PA connector duplicate app_id across tenants; refusing",
    }));
    throw unauthenticated();
  }
  return rows[0];
}

function verifySignature(app, headers, rawBody, nowMs) {
  const timestamp = String(headers["x-pa-timestamp"] ?? "");
  const signature = String(headers["x-pa-signature"] ?? "").replace(/^sha256=/i, "");
  if (!/^\d{9,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(signature)) {
    throw unauthenticated();
  }
  // Signature FIRST, staleness second: a stale-timestamp error for a
  // known app_id with a WRONG secret would leak that the app exists.
  // Only a caller who proved the secret learns its timestamp was stale.
  const expected = paSignature(secretFor(app.secret_env), timestamp, rawBody);
  if (!safeEqualHex(signature.toLowerCase(), expected)) throw unauthenticated();
  const skewSeconds = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (skewSeconds > TIMESTAMP_TOLERANCE_SECONDS) {
    throw new ApiError("PA_TIMESTAMP_STALE",
      "PA request timestamp outside the accepted window; re-sign with current time", 401);
  }
}

// -------------------------------------------------------------- validation --
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function orderTypeOf(input) {
  const raw = input.order_type ?? input.orderType ?? input.fulfilment ?? "delivery";
  const type = raw === "pickup" ? "takeaway" : raw;
  if (!["delivery", "takeaway"].includes(type)) {
    throw validationError("order_type must be delivery or takeaway");
  }
  return type;
}

function paLines(input) {
  const lines = input.items ?? input.lines ?? [];
  if (!Array.isArray(lines) || !lines.length || lines.length > 50) {
    throw validationError("items[] needs 1..50 lines");
  }
  return lines.map((line, i) => {
    assertPlainObject(line, `items[${i}]`);
    const itemId = line.item_id ?? line.itemId ?? null;
    const name = line.name ?? line.item_name ?? null;
    if (itemId !== null && typeof itemId !== "string") {
      throw validationError(`items[${i}].item_id must be a string`);
    }
    if (name !== null && typeof name !== "string") {
      throw validationError(`items[${i}].name must be a string`);
    }
    if (!itemId && !(name && name.trim())) {
      throw validationError(`items[${i}] needs item_id or name`);
    }
    const variantId = line.variant_id ?? line.variantId ?? null;
    const variantName = line.variant_name ?? line.variantName ?? null;
    if (variantId !== null && typeof variantId !== "string") {
      throw validationError(`items[${i}].variant_id must be a string`);
    }
    if (variantName !== null && typeof variantName !== "string") {
      throw validationError(`items[${i}].variant_name must be a string`);
    }
    const addonRaw = line.addon_ids ?? line.addonIds ?? [];
    if (!Array.isArray(addonRaw) || addonRaw.length > 20
        || addonRaw.some((a) => typeof a !== "string")) {
      throw validationError(`items[${i}].addon_ids must be an array of strings`);
    }
    const qty = line.qty ?? line.quantity ?? 1;
    if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 100) {
      throw validationError(`items[${i}].qty must be an integer 1..100`);
    }
    return {
      itemId: itemId && UUID_RE.test(itemId) ? itemId : null,
      requestedId: itemId,
      name: name ? name.trim() : null,
      variantId: variantId && UUID_RE.test(variantId) ? variantId : variantId,
      variantName: variantName ? variantName.trim() : null,
      addonIds: addonRaw,
      qty,
      note: optionalString(line.note ?? line.notes, `items[${i}].note`),
    };
  });
}

function assertAddressShape(address) {
  if (address === undefined || address === null) return null;
  assertPlainObject(address, "address");
  for (const field of ["line1", "line2", "area", "city", "landmark"]) {
    optionalString(address[field], `address.${field}`);
  }
  if (address.pincode !== undefined && address.pincode !== null
      && typeof address.pincode !== "string"
      && typeof address.pincode !== "number") {
    throw validationError("address.pincode must be a string");
  }
  return address;
}

// Declared PA capabilities (public modules.pa_connector.capabilities).
// cancel is opt-in (default false, honoured only when declared true);
// scheduled_orders/delivery/takeaway default to the restaurant's modules
// (order_types + scheduled_orders module) and an explicit false in
// capabilities refuses that fulfilment even if PA asks for it.
function capability(app, name, fallback) {
  const caps = isPlainObject(app.capabilities) ? app.capabilities : {};
  return typeof caps[name] === "boolean" ? caps[name] : fallback;
}
function assertCapabilities(app, input, orderType) {
  const orderTypes = Array.isArray(app.order_types) ? app.order_types : null;
  const typeAllowed = capability(app, orderType,
    orderTypes ? orderTypes.includes(orderType) : true);
  if (!typeAllowed) {
    throw new ApiError("PA_CAPABILITY_NOT_SUPPORTED",
      `${orderType} is not enabled for this restaurant's PA connector`, 403);
  }
  const scheduled = (input.slot_id ?? input.slotId
    ?? input.scheduled_for ?? input.scheduledFor ?? null) !== null;
  if (scheduled) {
    const scheduledAllowed = capability(app, "scheduled_orders",
      capability(app, "scheduled", app.scheduled_enabled !== false));
    if (!scheduledAllowed) {
      throw new ApiError("PA_CAPABILITY_NOT_SUPPORTED",
        "scheduled orders are not enabled for this restaurant's PA connector",
        403);
    }
  }
}
function assertActionCapability(app, action) {
  // cancel keeps its specific PA_CANCEL_NOT_SUPPORTED code (cancelOrder).
  if (action === "cancel") return;
  if (!capability(app, action, true)) {
    throw new ApiError("PA_CAPABILITY_NOT_SUPPORTED",
      `${action} is not enabled for this restaurant's PA connector`, 403);
  }
}

// Effective PA service-area pincodes: connector override when the key is
// present (an explicit [] is empty, not a fallback), else the delivery
// config list. Empty + enabled = invalid config (design §12.9.3),
// checked in paInbound after HMAC.
function servicePincodes(app) {
  const raw = app.service_pincodes !== null
    && app.service_pincodes !== undefined
    ? app.service_pincodes : app.delivery_service_pincodes;
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) return null; // malformed config
  return raw.map((v) => String(v).trim()).filter(Boolean);
}

// Service-area pincode gate (PA-level, stricter than the web zone check):
// a delivery pincode must be listed — area text alone is not enough.
function assertServiceArea(app, orderType, address) {
  if (orderType !== "delivery") return;
  const pincodes = servicePincodes(app) ?? [];
  const pincode = String(address?.pincode ?? "").trim();
  if (!pincode || !pincodes.includes(pincode)) {
    throw new ApiError("OUTSIDE_SERVICE_AREA",
      "delivery pincode is outside the restaurant's service area", 400);
  }
}

async function resolveSlotId(q, actor, input) {
  const slotId = input.slot_id ?? input.slotId ?? null;
  if (slotId !== null && slotId !== undefined) {
    if (typeof slotId !== "string" || !UUID_RE.test(slotId)) {
      throw validationError("slot_id must be a uuid");
    }
    return slotId;
  }
  const scheduledFor = input.scheduled_for ?? input.scheduledFor ?? null;
  if (scheduledFor === null || scheduledFor === undefined) return null; // ASAP
  if (typeof scheduledFor !== "string") {
    throw validationError("scheduled_for must be an ISO timestamp");
  }
  const when = new Date(scheduledFor);
  if (Number.isNaN(when.getTime())) {
    throw validationError("scheduled_for must be an ISO timestamp");
  }
  const rows = await q(
    `SELECT id FROM restaurent.slot
      WHERE tenant_id = $1 AND branch_id = $2 AND starts_at = $3 AND status = 'open'
      ORDER BY created_at LIMIT 1`,
    [actor.tenantId, actor.branchId, when.toISOString()],
  );
  if (!rows.length) {
    throw new ApiError("SLOT_NOT_FOUND",
      "no open slot starts at scheduled_for; check availability for slot options", 404);
  }
  return rows[0].id;
}

// ------------------------------------------------------- check_availability --
// Writes no order: resolves each line against menu truth, prices the
// fulfillable subset through the same quote path as order placement
// (GST + delivery). The call itself is audit-logged in paInbound.
async function checkAvailability(db, actor, app, input) {
  const orderType = orderTypeOf(input);
  assertCapabilities(app, input, orderType);
  const address = assertAddressShape(input.address)
    ?? (input.pincode !== undefined ? { pincode: input.pincode } : null);
  assertServiceArea(app, orderType, address);
  const requested = paLines(input);

  return withActor(db, actor, async (q) => {
    const items = await q(
      "SELECT * FROM restaurent.menu_item WHERE tenant_id = $1 AND status = 'active'",
      [actor.tenantId]);
    const byId = new Map(items.map((i) => [i.id, i]));
    const byName = new Map(items.map((i) => [i.name.trim().toLowerCase(), i]));
    const variants = await q(
      "SELECT * FROM restaurent.menu_variant WHERE tenant_id = $1", [actor.tenantId]);
    const addons = await q(
      "SELECT * FROM restaurent.menu_addon WHERE tenant_id = $1", [actor.tenantId]);
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const addonById = new Map(addons.map((a) => [a.id, a]));

    const lines = [];
    const quoteLines = [];
    for (const line of requested) {
      const item = (line.itemId && byId.get(line.itemId))
        ?? (line.name && byName.get(line.name.toLowerCase())) ?? null;
      if (!item || !item.is_available) {
        lines.push({
          item_id: item?.id ?? null, name: item?.name ?? line.name ?? null,
          variant_id: null, qty: line.qty, status: "unavailable",
          rate_paise: item ? num(item.price_paise) : null, amount_paise: 0,
        });
        continue;
      }
      let rate = num(item.price_paise);
      let variantId = null;
      let partial = false;
      const wantedVariant = line.variantId
        ? variantById.get(line.variantId)
        : line.variantName
          ? variants.find((v) => v.menu_item_id === item.id
              && v.name.trim().toLowerCase() === line.variantName.trim().toLowerCase())
          : null;
      if (line.variantId || line.variantName) {
        if (wantedVariant && wantedVariant.menu_item_id === item.id
            && wantedVariant.is_available) {
          variantId = wantedVariant.id;
          rate = num(wantedVariant.price_paise);
        } else {
          partial = true; // item available, requested variant is not
        }
      }
      const addonIds = [];
      for (const addonId of line.addonIds) {
        const addon = addonById.get(addonId);
        if (addon && (!addon.menu_item_id || addon.menu_item_id === item.id)
            && addon.is_available) {
          addonIds.push(addon.id);
          rate += num(addon.price_paise);
        } else {
          partial = true;
        }
      }
      lines.push({
        item_id: item.id, name: item.name, variant_id: variantId,
        qty: line.qty, status: partial ? "partial" : "available",
        rate_paise: rate, amount_paise: rate * line.qty,
      });
      quoteLines.push({
        itemId: item.id, variantId, addonIds, qty: line.qty, note: line.note,
      });
    }

    const config = await loadConfig(q, actor);
    const pricing = pricingConfig(config.public);
    let subtotal = 0;
    let deliveryPaise = 0;
    let taxPaise = 0;
    let total = 0;
    if (quoteLines.length) {
      const { quote } = await priceCart(q, actor, {
        orderType, lines: quoteLines, address: address ?? undefined,
        _minimumOrderPaiseOverride: 0,
      });
      subtotal = quote.merchandise_total_paise;
      deliveryPaise = quote.delivery?.total_paise ?? 0;
      taxPaise = quote.tax_total_paise;
      total = quote.grand_total_paise;
    }

    let slot = null;
    const slotId = await resolveSlotId(q, actor, input);
    if (slotId) {
      const rows = await q(
        "SELECT * FROM restaurent.slot WHERE tenant_id = $1 AND branch_id = $2 AND id = $3",
        [actor.tenantId, actor.branchId, slotId]);
      if (!rows.length) throw new ApiError("SLOT_NOT_FOUND", "slot not found", 404);
      const s = rows[0];
      const cutoffPassed = Date.now()
        > new Date(s.starts_at).getTime() - s.cutoff_minutes * 60_000;
      slot = {
        slot_id: s.id, starts_at: iso(s.starts_at), ends_at: iso(s.ends_at),
        status: s.status !== "open" || cutoffPassed ? "closed"
          : s.booked_count >= s.capacity ? "full" : "available",
      };
    }

    const statuses = lines.map((l) => l.status);
    const availability = statuses.every((s) => s === "available") ? "available"
      : statuses.every((s) => s === "unavailable") ? "unavailable" : "partial";
    return {
      action: "check_availability",
      availability,
      order_type: orderType,
      items: lines,
      subtotal_paise: subtotal,
      delivery_paise: deliveryPaise,
      tax_paise: taxPaise,
      total_paise: total,
      currency: "INR",
      minimum_order_paise: pricing.minimumOrderPaise,
      minimum_order_met: subtotal >= pricing.minimumOrderPaise,
      ...(slot ? { slot } : {}),
    };
  });
}

// -------------------------------------------------------------- place_order --
async function placeOrder(db, actor, app, input) {
  const paRequestId = input.pa_request_id ?? input.paRequestId ?? null;
  if (!paRequestId || typeof paRequestId !== "string" || paRequestId.length > 128) {
    throw validationError(
      "pa_request_id is required (idempotency key for this PA order)");
  }
  const orderType = orderTypeOf(input);
  assertCapabilities(app, input, orderType);
  if (input.customer !== undefined && input.customer !== null) {
    assertPlainObject(input.customer, "customer");
  }
  const customerName = optionalString(
    input.customer?.name ?? input.customer_name, "customer.name");
  if (!customerName) throw validationError("customer.name is required");
  const phoneRaw = input.customer?.phone ?? input.customer_phone ?? null;
  if (typeof phoneRaw !== "string" && typeof phoneRaw !== "number") {
    throw validationError("customer.phone is required");
  }
  const phone = normalizePhone(phoneRaw);
  const address = assertAddressShape(input.address);
  assertServiceArea(app, orderType, address);
  if (orderType === "delivery"
      && !optionalString(address?.line1, "address.line1")) {
    throw validationError("address.line1 is required for delivery");
  }
  const paymentMethod = input.payment_method ?? input.paymentMethod ?? undefined;
  if (paymentMethod !== undefined
      && !["cash_on_delivery", "upi_on_delivery", "pay_at_counter"]
        .includes(paymentMethod)) {
    throw validationError(
      "payment_method must be cash_on_delivery, upi_on_delivery or pay_at_counter (PA never collects)");
  }
  const note = optionalString(input.note ?? input.notes, "note", { max: 1000 });
  const requested = paLines(input);

  // Resolve item names -> ids (PA may know names, not uuids). Unknown or
  // sold-out lines fail the whole order via the shared pipeline's checks;
  // here we only translate identity.
  const resolved = await withActor(db, actor, async (q) => {
    const items = await q(
      "SELECT id, name FROM restaurent.menu_item WHERE tenant_id = $1 AND status = 'active'",
      [actor.tenantId]);
    const byName = new Map(items.map((i) => [i.name.trim().toLowerCase(), i.id]));
    const variants = await q(
      "SELECT id, menu_item_id, name FROM restaurent.menu_variant WHERE tenant_id = $1",
      [actor.tenantId]);
    const slotId = await resolveSlotId(q, actor, input);
    const lines = requested.map((line) => {
      const itemId = line.itemId ?? (line.name && byName.get(line.name.toLowerCase()));
      if (!itemId) {
        throw new ApiError("ITEM_UNAVAILABLE",
          `menu item not available: ${line.name ?? line.requestedId}`, 409);
      }
      let variantId = line.variantId;
      if (!variantId && line.variantName) {
        variantId = variants.find((v) => v.menu_item_id === itemId
          && v.name.trim().toLowerCase() === line.variantName.trim().toLowerCase())?.id ?? null;
        if (!variantId) {
          throw new ApiError("ITEM_UNAVAILABLE",
            `variant not available: ${line.variantName}`, 409);
        }
      }
      return { itemId, variantId, addonIds: line.addonIds, qty: line.qty, note: line.note };
    });
    const customerRows = await q(
      "SELECT restaurent_app.pa_upsert_customer($1, $2) AS customer_id", [phone, customerName]);
    return { lines, slotId, customerId: customerRows[0].customer_id };
  });

  const placed = await orderPlace(db, actor, {
    orderType,
    lines: resolved.lines,
    slotId: resolved.slotId,
    address: orderType === "delivery" ? address : undefined,
    paymentMethod,
    customer: { name: customerName, phone },
    customerName,
    channel: "pa",
    note,
    idempotencyKey: paRequestId,
    _paCustomer: { id: resolved.customerId, name: customerName, phone },
  });

  return {
    action: "place_order",
    app_order_id: placed.orderId,
    order_number: placed.orderNumber,
    pa_request_id: paRequestId,
    status: placed.state,
    status_text: statusText(placed.state),
    order_type: placed.orderType,
    total_paise: placed.totalPaise,
    currency: "INR",
    scheduled_for: placed.scheduledFor ?? null,
    idempotent_replay: placed.idempotentReplay === true,
  };
}

// ------------------------------------------------------------- order_status --
const STATUS_TEXT = {
  placed: "Order placed. Waiting for the restaurant to accept it.",
  scheduled_pending_acceptance:
    "Scheduled order placed. Waiting for the restaurant to accept it.",
  scheduled: "Scheduled order accepted by the restaurant.",
  accepted: "Order accepted by the restaurant.",
  preparing: "Your food is being prepared.",
  ready: "Your food is ready.",
  out_for_delivery: "Your food is out for delivery.",
  delivery_failed: "Delivery could not be completed. The restaurant will retry or contact you.",
  returned: "The order was returned to the restaurant.",
  delivered: "Delivered. Enjoy your meal!",
  picked_up: "Picked up. Enjoy your meal!",
  rejected: "The restaurant could not accept this order.",
  cancelled: "This order was cancelled.",
  void: "This order was voided.",
  no_show: "The order was marked as no-show.",
};
export const statusText = (state) => STATUS_TEXT[state] ?? "Order status updated.";

async function resolvePaOrderId(q, actor, input) {
  const appOrderId = input.app_order_id ?? input.appOrderId ?? input.order_id ?? null;
  if (appOrderId !== null && appOrderId !== undefined) {
    if (typeof appOrderId !== "string" || !UUID_RE.test(appOrderId)) {
      throw validationError("app_order_id must be a uuid");
    }
    return appOrderId;
  }
  const paRequestId = input.pa_request_id ?? input.paRequestId ?? null;
  if (paRequestId !== null && paRequestId !== undefined) {
    if (typeof paRequestId !== "string" || paRequestId.length > 128) {
      throw validationError("pa_request_id must be a string");
    }
    const rows = await q(
      `SELECT order_id FROM restaurent.idempotency_record
        WHERE tenant_id = $1 AND actor_key = $2 AND idempotency_key = $3
          AND order_id IS NOT NULL`,
      [actor.tenantId, actor.actorId, paRequestId]);
    if (rows.length) return rows[0].order_id;
    throw new ApiError("NOT_FOUND", "order not found", 404);
  }
  throw validationError("app_order_id or pa_request_id is required");
}

async function orderStatusPa(db, actor, input) {
  return withActor(db, actor, async (q) => {
    const orderId = await resolvePaOrderId(q, actor, input);
    // RLS (role 'pa') already limits this to channel='pa' rows in the
    // app's tenant+branch; anything else reads as not found.
    const order = await fetchOrder(q, orderId);
    const items = await fetchItems(q, orderId);
    return {
      action: "order_status",
      app_order_id: order.id,
      order_number: num(order.order_number),
      status: order.state,
      status_text: statusText(order.state),
      order_type: order.order_type,
      payment_state: order.payment_state,
      total_paise: num(order.total_paise),
      currency: "INR",
      scheduled_for: iso(order.scheduled_for),
      items: items.map((i) => ({
        name: i.name, variant_name: i.variantName ?? null, qty: i.qty,
        rate_paise: i.unitPricePaise, amount_paise: i.lineTotalPaise,
      })),
    };
  });
}

// ------------------------------------------------------------------- cancel --
async function cancelOrder(db, actor, app, input) {
  if (!app.cancel_enabled) {
    throw new ApiError("PA_CANCEL_NOT_SUPPORTED",
      "cancel is not enabled for this restaurant's PA connector", 403);
  }
  const orderId = await withActor(db, actor, (q) => resolvePaOrderId(q, actor, input));
  const order = await withActor(db, actor, (q) => fetchOrder(q, orderId));
  if (order.state === "cancelled") {
    return {
      action: "cancel", app_order_id: order.id, status: "cancelled",
      status_text: statusText("cancelled"), idempotent_replay: true,
    };
  }
  const windowMinutes = app.cancel_window_minutes ?? 10;
  const now = Date.now();
  const withinWindow = order.scheduled_for
    ? new Date(order.scheduled_for).getTime() - now > windowMinutes * 60_000
    : now - new Date(order.created_at).getTime() <= windowMinutes * 60_000;
  if (!withinWindow) {
    throw new ApiError("PA_CANCEL_WINDOW_CLOSED",
      "cancel window has closed for this order; please contact the restaurant", 409);
  }
  // Same transition path as customer self-cancel (state machine, slot
  // release, status history, audit) — PA acts for the customer.
  const updated = await transitionOrder(db, actor, orderId, "cancelled", {
    reason: optionalString(input.reason, "reason") ?? "cancelled via PA",
    cancelWindowMinutes: windowMinutes,
    stateMachineActor: "customer",
  });
  return {
    action: "cancel",
    app_order_id: updated.orderId,
    order_number: updated.orderNumber,
    status: updated.state,
    status_text: statusText(updated.state),
    total_paise: updated.totalPaise,
    currency: "INR",
  };
}

// ------------------------------------------------------------------ inbound --
// Audit every AUTHENTICATED PA call outcome (accepted/refused + reason
// code; design §12.9.5) — check_availability and order_status included,
// not just place/cancel. Detail carries no secret, no customer name/
// phone/address, no prices/margin. Pre-auth failures are NOT audited:
// the tenant is unproven and attacker rows must not land in audit_log.
// An audit-write failure never masks the call's own outcome.
async function auditPaOutcome(db, actor, action, outcome, detail = {}) {
  try {
    await withActor(db, actor, (q) => audit(
      q, actor, `pa.${action}`, "pa_connector",
      detail.orderId ?? null,
      { source: "pa", outcome, ...detail, orderId: undefined }));
  } catch (err) {
    console.error(JSON.stringify({
      level: "error", service: "core-mcp",
      msg: `PA audit write failed: ${err?.message ?? err}`,
    }));
  }
}

/**
 * Handle one PA inbound request. `headers` is a lower-cased header map,
 * `rawBody` the exact request body text (HMAC input), `input` its parsed
 * JSON. options.nowMs is injectable for tests.
 */
export async function paInbound(db, { headers = {}, rawBody = "", input = {} } = {}, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  assertPlainObject(input, "input");
  const appId = input.app_id ?? input.appId ?? headers["x-pa-app-id"] ?? null;
  const app = await resolveApp(db, appId);
  verifySignature(app, headers, rawBody, nowMs);

  // From here the caller proved the secret: config/switch/capability
  // refusals may name themselves (existence is already known to them),
  // and every outcome is audit-logged under the app's tenant.
  const actor = {
    tenantId: app.tenant_id,
    branchId: app.branch_id ?? null,
    actorId: paActorId(appId),
    userId: null,
    customerId: null,
    role: "pa",
    phone: null,
  };
  const action = typeof input.action === "string" ? input.action : "unknown";
  try {
    assertRateLimit(appId, app.rate_limit_per_minute, nowMs);
    if (!PA_ACTIONS.includes(action)) {
      throw validationError(`action must be one of ${PA_ACTIONS.join(", ")}`);
    }
    if (!app.enabled) {
      throw new ApiError("MODULE_DISABLED",
        "PA connector is not enabled for this restaurant", 403);
    }
    if (Array.isArray(app.plan_addons)
        && !app.plan_addons.includes("pa_connector")) {
      throw new ApiError("PA_PLAN_NOT_INCLUDED",
        "PA connector is not included in this restaurant's plan", 403);
    }
    if (!app.branch_id) {
      // Configured branch_id invalid/inactive/foreign (no silent fallback
      // to another branch), or no active branch at all.
      throw new ApiError("PA_INVALID_CONFIG",
        "PA connector branch configuration is invalid; owner must fix branch_id",
        500);
    }
    const pincodes = servicePincodes(app);
    if (pincodes === null || !pincodes.length) {
      // Empty service area + enabled = invalid config (§12.9.3): PA must
      // never offer this restaurant everywhere by accident.
      throw new ApiError("PA_INVALID_CONFIG",
        "PA connector service area is empty; owner must set service pincodes",
        500);
    }
    assertActionCapability(app, action);
    let result;
    switch (action) {
      case "check_availability":
        result = await checkAvailability(db, actor, app, input); break;
      case "place_order":
        result = await placeOrder(db, actor, app, input); break;
      case "order_status":
        result = await orderStatusPa(db, actor, input); break;
      case "cancel":
        result = await cancelOrder(db, actor, app, input); break;
      default:
        throw validationError(`unknown action: ${action}`);
    }
    await auditPaOutcome(db, actor, action, "accepted", {
      orderId: result.app_order_id ?? null,
      ...(result.order_type ? { order_type: result.order_type } : {}),
      ...(result.status ? { status: result.status } : {}),
      ...(result.idempotent_replay ? { idempotent_replay: true } : {}),
    });
    return result;
  } catch (err) {
    await auditPaOutcome(db, actor, action, "refused", {
      code: err?.code ?? "INTERNAL",
    });
    throw err;
  }
}
