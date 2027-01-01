// Core tools (vertical slice). Every tool runs inside ONE transaction as
// restricted role restaurent_core with app.* claims derived from the verified
// token (or guest/preauth slug resolution) — never from client input.
// RLS (migrations 0001+0002) enforces tenant/branch/role visibility;
// this layer enforces tool-level role gates, state machines, money math
// (packages/contracts quoteCart) and writes audit + status history.
import { loginCodeSender, normalizeEmail, sendLoginCode, showsTestCodes } from "./login-codes.mjs";
import { createHash, randomUUID } from "node:crypto";
import { quoteCart } from "../../../packages/contracts/money.mjs";
import { canTransition } from "../../../packages/contracts/state-machines.mjs";
import {
  ApiError, OTP_MAX_ATTEMPTS, OTP_REQUEST_LIMIT, OTP_REQUEST_WINDOW_MINUTES,
  OTP_TTL_MINUTES, allowDevAuth, codeHmac, codePrefix,
  deviceCredentialHmac, formatCode, generateCode, generateDeviceCredential,
  generateOtp, normalizeCode, normalizePhone, otpHmac, signToken, verifyToken,
} from "./auth.mjs";

import {
  checkChoices, choiceGroups, countingWrongCodes, discountForQuote, happyHour, planDiscount, quoteCustomer, takeDiscount,
  wantsDiscount,
} from "./pricing-addons.mjs";

export const STAFF = ["owner", "manager", "cashier", "chef", "delivery"];
export const FRONT = ["owner", "manager", "cashier"]; // see prices + queue

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export function validationError(message) {
  return new ApiError("VALIDATION_ERROR", message, 400);
}
export function assertPlainObject(value, field) {
  if (!isPlainObject(value)) throw validationError(`${field} must be an object`);
  return value;
}
export function assertUuid(value, field) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw validationError(`${field} must be a uuid`);
  }
  return value;
}
export function optionalString(value, field, { max = 500 } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) {
    throw validationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export const iso = (v) => (v == null ? null : new Date(v).toISOString());
export const num = (v) => (v == null ? null : Number(v));

export function requireRole(actor, roles, tool) {
  if (!actor || !roles.includes(actor.role)) {
    throw new ApiError(
      "FORBIDDEN_SCOPE",
      `${tool} requires role ${roles.join("|")}; actor role is ${actor?.role ?? "guest"}`,
      403,
    );
  }
}

function dbError(err) {
  // Map stable DB error prefixes (definer functions) to API errors.
  const msg = String(err?.message ?? err);
  const prefix = msg.split(":")[0].trim();
  const known = {
    SLOT_FULL: 409, SLOT_CLOSED: 409, STATE_CONFLICT: 409,
    NOT_FOUND: 404, FORBIDDEN_SCOPE: 403, VALIDATION_ERROR: 400,
    ACTIVATION_CODE_INVALID: 400, ACTIVATION_CODE_USED: 409,
    ACTIVATION_CODE_EXPIRED: 410, ACTIVATION_CODE_REVOKED: 410,
    REFUND_EXCEEDS_PAID: 409, COUPON_INVALID: 409,
  };
  if (known[prefix]) {
    return new ApiError(prefix, msg.slice(msg.indexOf(":") + 1).trim() || msg, known[prefix]);
  }
  if (err?.code === "23505") return new ApiError("STATE_CONFLICT", "duplicate record", 409);
  if (err?.code === "42501") return new ApiError("FORBIDDEN_SCOPE", msg, 403);
  // Malformed client input reaching Postgres (bad uuid cast, check/FK/
  // not-null violation) is a 400, never a 500. Message stays generic so
  // rejected values never echo back.
  if (["22P02", "22023", "23502", "23503", "23514"].includes(err?.code)) {
    return new ApiError("VALIDATION_ERROR", "invalid input", 400);
  }
  return err;
}

export async function audit(q, actor, action, entityType, entityId, detail = {}) {
  await q(
    `INSERT INTO restaurent.audit_log
       (tenant_id, branch_id, actor_id, actor_role, action, entity_type, entity_id, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [actor.tenantId, actor.branchId ?? null, actor.actorId ?? null, actor.role,
     action, entityType, entityId, JSON.stringify(detail)],
  );
}

// Provenance snapshot (FR-MAN-08): source / entry surface / created_by /
// creator-role / accepted_by ride on the order row, every status-history
// row and the audit detail, so reports can split manual vs customer-placed
// and by creator even after memberships change.
export function provenanceOf(order) {
  return {
    source: order.source ?? order.channel ?? null,
    entrySurface: order.entry_surface ?? null,
    createdBy: order.created_by ?? null,
    creatorRole: order.creator_role ?? null,
    acceptedBy: order.accepted_by ?? null,
  };
}
export function provenanceDetail(order) {
  const p = provenanceOf(order);
  return {
    source: p.source,
    ...(p.entrySurface ? { entry_surface: p.entrySurface } : {}),
    ...(p.createdBy ? { created_by: p.createdBy } : {}),
    ...(p.creatorRole ? { creator_role: p.creatorRole } : {}),
    ...(p.acceptedBy ? { accepted_by: p.acceptedBy } : {}),
  };
}

export async function statusHistory(q, actor, order, state, reason = null) {
  const p = provenanceOf(order);
  await q(
    `INSERT INTO restaurent.order_status_history
       (tenant_id, branch_id, order_id, customer_id, state, actor_role, reason,
        source, entry_surface, created_by, creator_role, accepted_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [order.tenant_id, order.branch_id, order.id, order.customer_id ?? null,
     state, actor.role, reason,
     p.source, p.entrySurface, p.createdBy, p.creatorRole, p.acceptedBy],
  );
}

// Claims for an authenticated actor. Owner branch may be null (all
// branches); tools that need a branch resolve the tenant's first branch.
function claimsOf(actor) {
  return {
    tenantId: actor.tenantId,
    branchId: actor.branchId ?? null,
    actorId: actor.actorId ?? null,
    actorUserId: actor.userId ?? null,
    customerId: actor.customerId ?? null,
    role: actor.role,
  };
}

export function actorFromToken(payload) {
  return {
    tenantId: payload.tenant_id,
    tenantSlug: payload.tenant_slug ?? null,
    branchId: payload.branch_id ?? null,
    actorId: payload.actor_id ?? payload.customer_id ?? null,
    userId: payload.user_id ?? null,
    customerId: payload.customer_id ?? null,
    role: payload.role,
    phone: payload.phone ?? null,
    // Set only in the short-lived token Core makes for one chat message.
    chat: payload.via === "chat" ? {
      conversationId: payload.conversation_id, messageId: payload.message_id,
      channel: payload.channel,
    } : null,
  };
}

async function resolveTenant(db, slug) {
  if (!slug) throw new ApiError("VALIDATION_ERROR", "tenantSlug is required");
  const rows = await db.withClaims({ role: "preauth" }, (q) =>
    q("SELECT * FROM restaurent_app.resolve_tenant_slug($1)", [slug]));
  if (!rows.length) throw new ApiError("NOT_FOUND", `restaurant not found: ${slug}`, 404);
  return { tenantId: rows[0].tenant_id, slug: rows[0].slug, status: rows[0].status };
}

async function firstBranchId(q, tenantId) {
  const rows = await q(
    "SELECT id FROM restaurent.branch WHERE tenant_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1",
    [tenantId],
  );
  return rows[0]?.id ?? null;
}

export async function loadConfig(q, actor) {
  // Audience views: owner sees all sections, staff public+staff, others public.
  const view = actor.role === "owner" ? "config_owner_view"
    : STAFF.includes(actor.role) ? "config_staff_view" : "config_public_view";
  const rows = await q(`SELECT * FROM restaurent.${view} WHERE tenant_id = $1`, [actor.tenantId]);
  if (!rows.length) throw new ApiError("NOT_FOUND", "tenant config not found", 404);
  const row = rows[0];
  return {
    configVersion: row.config_version,
    public: row.public_config ?? {},
    staff: row.staff_config ?? null,
    owner: row.owner_config ?? null,
  };
}

export function pricingConfig(publicConfig) {
  const pub = isPlainObject(publicConfig) ? publicConfig : {};
  const delivery = isPlainObject(pub.delivery) ? pub.delivery : {};
  const stringList = (v) => (Array.isArray(v) ? v : [])
    .map((x) => String(x).trim()).filter(Boolean);
  // Slice delivery pricing (reviewer finding 5): the client-supplied
  // distanceKm is NEVER trusted for money or eligibility. Until a
  // geocoding provider lands, delivery is a server-configured FLAT charge
  // (delivery.flat_charge_paise; legacy configs fall back to their first
  // band) with free-above threshold, and eligibility is a server-side
  // zone check against delivery.service_pincodes / service_areas when
  // configured (see assertDeliveryZone). Distance bands in config are
  // retained for the future geocoded phase but do not price orders now.
  const flatChargePaise = delivery.flat_charge_paise ?? delivery.flatChargePaise
    ?? delivery.bands?.[0]?.charge_paise ?? 0;
  return {
    gst: isPlainObject(pub.gst) ? pub.gst : { enabled: true, prices_include_tax: true, supply_type: "intra_state", delivery_rate_bp: 500 },
    delivery: {
      flatChargePaise,
      freeAbovePaise: delivery.free_above_paise ?? delivery.freeAbovePaise ?? null,
      servicePincodes: stringList(delivery.service_pincodes ?? delivery.servicePincodes),
      serviceAreas: stringList(delivery.service_areas ?? delivery.serviceAreas)
        .map((v) => v.toLowerCase()),
    },
    minimumOrderPaise: pub.minimum_order_paise ?? 0,
    cancelWindowMinutes: pub.cancel_window_minutes ?? 10,
  };
}

// Filled in by payments.mjs, which itself builds on this file.
export const hooks = {
  onlinePayment: () => null,          // null, or { testMode }
  orderClosed: async () => null,      // in the closing transaction; returns a refund id
  sendRefund: async () => {},         // after it is committed
  beforeQueue: async () => {},
  orderRefunds: async () => [],
  tickets: async () => ({ orders: [], cancelled: [] }), // dine-in.mjs: what tables ordered
  ticketStep: async () => null,
  tablePaid: async () => {}, // dine-in.mjs: closes the bill once nothing is left to pay
};

// Module switches (public_config.modules). A switch is a boolean or an
// { enabled } object; absent means on, so older configs keep working.
export function moduleEnabled(publicConfig, name) {
  const value = publicConfig?.modules?.[name];
  if (isPlainObject(value)) return value.enabled !== false;
  return value !== false;
}
// Modules added in Phase 3 are plug-in: on only when the owner switched them on.
export function moduleOn(publicConfig, name) {
  const value = publicConfig?.modules?.[name];
  return value === true || (isPlainObject(value) && value.enabled === true);
}
function assertModule(publicConfig, name) {
  if (!moduleEnabled(publicConfig, name)) {
    throw new ApiError("MODULE_DISABLED",
      `${name.replaceAll("_", " ")} is switched off for this restaurant`, 403);
  }
}

// Restaurant business timezone (config), used for "today" and open hours.
export function businessTimezone(publicConfig) {
  const tz = publicConfig?.timezone;
  try {
    new Intl.DateTimeFormat("en-IN", { timeZone: tz });
    return tz ?? "Asia/Kolkata";
  } catch { return "Asia/Kolkata"; }
}

// Opening hours for customer ASAP orders, on when public_config
// enforce_session_hours is true. The database clock and the restaurant's
// timezone decide, never the customer's device.
export async function assertOpenNow(q, actor, publicConfig, lines) {
  if (publicConfig.enforce_session_hours !== true) return;
  const open = await q(
    `SELECT s.id FROM restaurent.menu_session s,
            LATERAL (SELECT (now() AT TIME ZONE $3)::time AS t) n
      WHERE s.tenant_id = $1 AND s.is_enabled
        AND (s.branch_id IS NULL OR s.branch_id = $2)
        AND CASE WHEN s.starts_at <= s.ends_at
                 THEN n.t >= s.starts_at AND n.t < s.ends_at
                 ELSE n.t >= s.starts_at OR n.t < s.ends_at END`,
    [actor.tenantId, actor.branchId, businessTimezone(publicConfig)]);
  if (!open.length) {
    throw new ApiError("SESSION_CLOSED", "the restaurant is closed right now", 409);
  }
  const openIds = new Set(open.map((s) => s.id));
  const links = await q(
    `SELECT menu_item_id, session_id FROM restaurent.menu_item_session
      WHERE tenant_id = $1 AND menu_item_id = ANY($2::uuid[])`,
    [actor.tenantId, lines.map((l) => l.itemId)]);
  for (const line of lines) {
    const own = links.filter((l) => l.menu_item_id === line.itemId);
    if (own.length && !own.some((l) => openIds.has(l.session_id))) {
      throw new ApiError("SESSION_CLOSED", `${line.name} is not served at this time`, 409);
    }
  }
}

// Server-side delivery-zone eligibility from tenant config (area/pincode),
// never from a client-claimed distance. No zone lists configured = the
// restaurant delivers anywhere it accepts orders (flat charge still
// applies). When lists exist, the address must match pincode OR area/city.
function assertDeliveryZone(pricing, address) {
  const { servicePincodes, serviceAreas } = pricing.delivery;
  if (!servicePincodes.length && !serviceAreas.length) return;
  const pincode = String(address?.pincode ?? "").trim();
  const area = String(address?.area ?? address?.city ?? "").trim().toLowerCase();
  if ((pincode && servicePincodes.includes(pincode))
      || (area && serviceAreas.includes(area))) return;
  throw new ApiError(
    "OUTSIDE_DELIVERY_AREA",
    "delivery address is outside the restaurant's service area (check area/pincode)",
    400,
  );
}

// ------------------------------------------------------------------- auth --
// Pending-activation token (Android flow): redeem_activation_code {code}
// reserves the code and returns this signed, short-lived token plus the
// public config bundle; otp/request + otp/verify then carry it instead of
// a tenantSlug, and verify completes the activation. It grants NO data
// access by itself (no role claim any tool accepts) — membership is minted
// only after the OTP bound to the invited phone verifies.
function pendingFromInput(input) {
  const raw = input?.pending_activation_token ?? input?.pendingActivationToken ?? null;
  if (!raw) return null;
  const payload = verifyToken(raw);
  if (payload.purpose !== "pending_activation" || !payload.tenant_id) {
    throw new ApiError("UNAUTHENTICATED", "invalid pending activation token", 401);
  }
  return payload;
}

async function tenantForAuth(db, input) {
  const slug = input.tenantSlug ?? input.tenant_slug;
  if (slug) return resolveTenant(db, slug);
  const pending = pendingFromInput(input);
  if (pending) {
    return { tenantId: pending.tenant_id, slug: pending.tenant_slug ?? null, pending };
  }
  throw new ApiError("VALIDATION_ERROR", "tenantSlug is required");
}

async function restaurantName(db, tenantId) {
  const guest = { tenantId, branchId: null, role: "guest" };
  const config = await withActor(db, guest, (q) => loadConfig(q, guest));
  return config.public.name;
}

export async function otpRequest(db, input = {}) {
  const { phone, purpose = "login" } = input;
  if (!["login", "activation", "invite"].includes(purpose)) {
    throw new ApiError("VALIDATION_ERROR", "purpose must be login|activation|invite");
  }
  const phoneE164 = normalizePhone(phone);
  const tenant = await tenantForAuth(db, input);
  const sender = loginCodeSender();
  if (!sender && !showsTestCodes()) {
    throw new ApiError("LOGIN_CODES_OFF", "login is not set up yet: no code sender is configured", 503);
  }
  if (sender === "email" && !input.email) {
    throw new ApiError("EMAIL_REQUIRED", "enter your email address to get a login code");
  }
  const email = sender === "email" ? normalizeEmail(input.email) : null;
  const code = generateOtp();
  const claims = { tenantId: tenant.tenantId, role: "preauth", phoneE164 };
  // Rate limit + issue in ONE transaction, serialized per
  // tenant+phone+purpose by an advisory xact lock so concurrent requests
  // cannot both slip under the limit. The outcome is returned (not
  // thrown) from inside the transaction so a refused request still
  // commits nothing it should not — and an issued challenge always
  // commits even though the caller only sees the envelope.
  const outcome = await db.withClaims(claims, async (q) => {
    await q("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`otp:${tenant.tenantId}:${phoneE164}:${purpose}`]);
    const recent = await q(
      `SELECT count(*)::int AS n FROM restaurent.otp_challenge
        WHERE tenant_id = $1 AND phone_e164 = $2 AND purpose = $3
          AND created_at > now() - make_interval(mins => $4)`,
      [tenant.tenantId, phoneE164, purpose, OTP_REQUEST_WINDOW_MINUTES],
    );
    if (recent[0].n >= OTP_REQUEST_LIMIT) return { rateLimited: true };
    let send = true;
    if (email) {
      await q("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`otp-email:${email}`]);
      const [{ n }] = await q("SELECT restaurent_app.recent_codes_to_email($1, $2) AS n",
        [email, OTP_REQUEST_WINDOW_MINUTES]);
      // On a test computer one mailbox stands for the whole demo staff.
      if (n >= (allowDevAuth() ? 60 : OTP_REQUEST_LIMIT)) return { rateLimited: true };
      // An existing account gets codes only at its saved email. The caller
      // is not told, so this cannot be used to look up who has an account.
      // Activation needs the secret invite code as well, and that code can
      // finish only an activation, so it may go to a new address.
      if (purpose === "login") {
        const [account] = await q("SELECT * FROM restaurent_app.login_account()");
        send = !account.has_account || account.email === email;
      }
    }
    // Invalidate earlier unconsumed challenges for this phone+purpose.
    await q(
      `UPDATE restaurent.otp_challenge SET consumed_at = now()
        WHERE tenant_id = $1 AND phone_e164 = $2 AND purpose = $3 AND consumed_at IS NULL`,
      [tenant.tenantId, phoneE164, purpose],
    );
    await q(
      `INSERT INTO restaurent.otp_challenge
         (tenant_id, phone_e164, purpose, code_hmac, max_attempts, expires_at, email)
       VALUES ($1,$2,$3,$4,$5, now() + make_interval(mins => $6), $7)`,
      [tenant.tenantId, phoneE164, purpose, otpHmac(tenant.tenantId, phoneE164, code),
       OTP_MAX_ATTEMPTS, OTP_TTL_MINUTES, email],
    );
    return { rateLimited: false, send };
  });
  if (outcome.rateLimited) {
    throw new ApiError(
      "OTP_RATE_LIMITED",
      `too many OTP requests; wait ${OTP_REQUEST_WINDOW_MINUTES} minutes and try again`,
      429,
    );
  }
  if (email && outcome.send) {
    await sendLoginCode({ email, code, minutes: OTP_TTL_MINUTES,
      restaurant: await restaurantName(db, tenant.tenantId) });
  }
  // The code is NEVER returned, except in local test mode with no sender,
  // as devOtp + dev_otp (web reads devOtp, Android reads dev_otp).
  const result = { sent: true, sentBy: sender ?? "test", phone: phoneE164,
    tenantSlug: tenant.slug, expiresInMinutes: OTP_TTL_MINUTES };
  if (showsTestCodes()) { result.devOtp = code; result.dev_otp = code; }
  return result;
}

// Verify + consume an OTP in its OWN committed transaction (reviewer
// finding 3). The previous shape incremented attempts inside the caller's
// transaction and then threw, so the rollback erased the increment and
// the attempt limit never engaged. Here the outcome is RETURNED from the
// transaction callback — wrong-code increments and successful consumes
// COMMIT — and the ApiError is thrown only after commit. Accepts several
// purposes (activation accepts login|activation challenges) in one pass:
// a matching code consumes its challenge; a non-matching code increments
// every live challenge it was tried against.
async function consumeOtpCommitted(db, tenantId, phoneE164, code, purposes = ["login"]) {
  const claims = { tenantId, role: "preauth", phoneE164 };
  const outcome = await db.withClaims(claims, async (q) => {
    const challenges = [];
    for (const purpose of purposes) {
      const rows = await q(
        `SELECT * FROM restaurent.otp_challenge
          WHERE tenant_id = $1 AND phone_e164 = $2 AND purpose = $3 AND consumed_at IS NULL
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [tenantId, phoneE164, purpose],
      );
      if (rows.length) challenges.push(rows[0]);
    }
    if (!challenges.length) {
      return { ok: false, status: 401, message: "no active OTP for this phone; request a new one" };
    }
    const live = challenges.filter(
      (c) => new Date(c.expires_at).getTime() > Date.now() && c.attempts < c.max_attempts);
    if (!live.length) {
      const exhausted = challenges.some((c) => c.attempts >= c.max_attempts
        && new Date(c.expires_at).getTime() > Date.now());
      return exhausted
        ? { ok: false, status: 429, message: "too many OTP attempts; request a new one" }
        : { ok: false, status: 401, message: "OTP expired; request a new one" };
    }
    const expected = otpHmac(tenantId, phoneE164, String(code ?? ""));
    const match = live.find((c) => c.code_hmac === expected);
    if (!match) {
      for (const c of live) {
        await q("UPDATE restaurent.otp_challenge SET attempts = attempts + 1 WHERE id = $1", [c.id]);
      }
      return { ok: false, status: 401, message: "incorrect OTP" };
    }
    await q("UPDATE restaurent.otp_challenge SET consumed_at = now() WHERE id = $1", [match.id]);
    if (match.purpose === "login" && match.email) {
      // Checked again: the account may have been created since the request.
      const [account] = await q("SELECT * FROM restaurent_app.login_account()");
      if (account.has_account && account.email !== match.email) {
        return { ok: false, status: 401, message: "incorrect OTP" };
      }
    }
    return { ok: true, email: match.email };
  });
  if (!outcome.ok) throw new ApiError("OTP_INVALID", outcome.message, outcome.status);
  return outcome.email ?? null;
}

// Who is this verified phone number at this restaurant? Staff first, then a
// known customer, otherwise a new customer record.
export async function identityByPhone(db, tenantId, phoneE164, { email = null, name = null } = {}) {
  const claims = { tenantId: tenantId, role: "preauth", phoneE164 };
  const known = await db.withClaims(claims, async (q) => {
    const members = await q(
      "SELECT * FROM restaurent_app.resolve_membership_by_phone($1, $2)", [tenantId, phoneE164]);
    if (members.length) {
      const m = members[0];
      return {
        role: m.role, actorId: m.membership_id, branchId: m.branch_id,
        userId: m.user_id, customerId: null,
      };
    }
    const customers = await q(
      "SELECT * FROM restaurent_app.resolve_customer_by_phone($1, $2)", [tenantId, phoneE164]);
    if (customers.length) {
      return {
        role: "customer", actorId: customers[0].customer_id, branchId: null,
        userId: null, customerId: customers[0].customer_id,
        name: customers[0].display_name ?? null,
      };
    }
    return null; // new customer: registered below, outside this txn
  });
  if (known) return known;
  // Customer row id is generated here so the customer-own INSERT policy
  // can bind to it (id = app.customer_id claim).
  const customerId = randomUUID();
  await db.withClaims(
    { tenantId, role: "customer", customerId, actorId: customerId },
    (q) => q(
      `INSERT INTO restaurent.customer (id, tenant_id, phone_e164, language, email, display_name)
       VALUES ($1,$2,$3,'te',$4,$5)`,
      [customerId, tenantId, phoneE164, email, name],
    ),
  );
  return { role: "customer", actorId: customerId, branchId: null, userId: null, customerId };
}

export async function otpVerify(db, input = {}) {
  const phoneE164 = normalizePhone(input.phone);
  // Web sends {phone, otp, tenantSlug}; Android {phone, otp, code,
  // pending_activation_token}; original shape {phone, tenantSlug, code}.
  const code = input.code ?? input.otp;
  const tenant = await tenantForAuth(db, input);
  const pending = tenant.pending ?? pendingFromInput(input);
  if (pending?.code_prefix && pending.code_type !== "restaurant" && pending.code_type !== "demo") {
    // Activation completion: check the invited-phone binding BEFORE
    // consuming the OTP, then consume + redeem + mint membership.
    const binding = await reserveActivation(db, pending.code_prefix, pending.code_hmac,
      pending.device_installation_id);
    if (binding.invited_phone_e164 && binding.invited_phone_e164 !== phoneE164) {
      throw new ApiError("FORBIDDEN_SCOPE", "this code is bound to a different phone number", 403);
    }
    const email = await consumeOtpCommitted(
      db, tenant.tenantId, phoneE164, code, ["login", "activation"]);
    return completeActivation(db, binding, pending.code_prefix, pending.code_hmac,
      pending.device_installation_id, phoneE164, email);
  }
  const email = await consumeOtpCommitted(db, tenant.tenantId, phoneE164, code, ["login"]);
  const identity = await identityByPhone(db, tenant.tenantId, phoneE164, { email });
  const { token, expiresAt } = signToken({
    tenant_id: tenant.tenantId, tenant_slug: tenant.slug,
    branch_id: identity.branchId, actor_id: identity.actorId,
    user_id: identity.userId, customer_id: identity.customerId,
    role: identity.role, phone: phoneE164,
  });
  return {
    token, expiresAt, role: identity.role, tenantSlug: tenant.slug,
    branchId: identity.branchId, actorId: identity.actorId, customerId: identity.customerId,
    customer: { phone: phoneE164, name: identity.name ?? null },
  };
}

async function reserveActivation(db, prefix, hmac, deviceInstallationId) {
  let binding;
  try {
    const rows = await db.withClaims({ role: "preauth", lookupPrefix: prefix }, (q) =>
      q("SELECT * FROM restaurent_app.reserve_activation_code($1, $2, $3)", [prefix, hmac, deviceInstallationId]));
    binding = rows[0];
  } catch (err) { throw dbError(err); }
  if (!binding) throw new ApiError("ACTIVATION_CODE_INVALID", "invalid activation code", 400);
  return binding;
}

// Consume the code exactly once and mint membership + device credential.
async function completeActivation(db, binding, prefix, hmac, deviceInstallationId, phoneE164, email) {
  const tenantId = binding.tenant_id;
  const role = binding.invite_role;
  const branchId = binding.branch_id ?? null;
  const membershipId = randomUUID();
  const userId = randomUUID();
  const credential = generateDeviceCredential();
  try {
    await db.withClaims({ role: "preauth", lookupPrefix: prefix }, (q) =>
      q("SELECT * FROM restaurent_app.redeem_activation_code($1, $2, $3)", [prefix, hmac, deviceInstallationId]));
  } catch (err) { throw dbError(err); }

  const actor = { tenantId, branchId, actorId: membershipId, userId, customerId: null, role: "activation" };
  await db.withClaims(
    { ...claimsOf(actor), inviteRole: role },
    async (q) => {
      await q(
        `INSERT INTO restaurent.membership (id, tenant_id, branch_id, user_id, phone_e164, role, email)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [membershipId, tenantId, branchId, userId, phoneE164, role, email],
      );
      await q(
        `INSERT INTO restaurent.device_credential
           (tenant_id, branch_id, membership_id, device_installation_id, credential_hmac)
         VALUES ($1,$2,$3,$4,$5)`,
        [tenantId, branchId, membershipId, deviceInstallationId, deviceCredentialHmac(credential)],
      );
      await audit(q, actor, "activation.redeem", "membership", membershipId, { role });
    },
  );

  const { token, expiresAt } = signToken({
    tenant_id: tenantId, branch_id: branchId, actor_id: membershipId,
    user_id: userId, customer_id: null, role, phone: phoneE164,
  });
  return {
    token, expiresAt, role, branchId, actorId: membershipId,
    deviceCredential: credential, deviceInstallationId,
  };
}

// Activation / staff-invite redeem, two client shapes:
//  * Android: {code} only -> reserve + public bundle + pending token;
//    OTP verify (with the pending token) completes it. Code alone grants
//    no data access and mints no membership.
//  * Direct: {code, phone, otp, deviceInstallationId} -> OTP-bound redeem
//    in one call. The code is consumed exactly once; reuse returns
//    ACTIVATION_CODE_USED.
export async function redeemActivationCode(db, input = {}) {
  const code = normalizeCode(input.code ?? input.activationCode);
  const prefix = codePrefix(code);
  const hmac = codeHmac(code);
  const deviceInstallationId = input.deviceInstallationId ?? input.device_installation_id
    ?? `device-${randomUUID()}`;
  const binding = await reserveActivation(db, prefix, hmac, deviceInstallationId);

  if (!input.phone) {
    // Code-only step: public bundle from tenant config (guest audience).
    const guest = { tenantId: binding.tenant_id, branchId: binding.branch_id ?? null, role: "guest" };
    const bundle = await withActor(db, guest, async (q) => {
      const config = await loadConfig(q, guest);
      const branches = await q(
        "SELECT id, name FROM restaurent.branch WHERE tenant_id = $1 ORDER BY created_at",
        [binding.tenant_id]);
      const branch = branches.find((b) => b.id === binding.branch_id) ?? branches[0] ?? null;
      return { config, branch };
    });
    const pub = bundle.config.public;
    const { token: pendingToken } = signToken({
      purpose: "pending_activation",
      tenant_id: binding.tenant_id, tenant_slug: pub.slug ?? null,
      branch_id: binding.branch_id ?? null,
      code_prefix: prefix, code_hmac: hmac, code_type: binding.code_type,
      device_installation_id: deviceInstallationId,
    }, 30 * 60);
    return {
      codeType: binding.code_type, code_type: binding.code_type,
      tenantId: binding.tenant_id, branchId: binding.branch_id ?? bundle.branch?.id ?? null,
      pendingActivationToken: pendingToken, pending_activation_token: pendingToken,
      nextStep: "otp_login", next_step: "otp_login",
      staffRolePreview: binding.invite_role ?? null,
      staff_role_preview: binding.invite_role ?? null,
      branchNamePreview: bundle.branch?.name ?? null,
      branch_name_preview: bundle.branch?.name ?? null,
      bundle: {
        tenant_display_name: pub.name ?? null,
        branding: {
          primary_color: pub.branding?.primary_color ?? pub.primary_color ?? null,
          web_slug: pub.slug ?? null,
        },
        modules_enabled: Object.entries(pub.modules ?? {})
          .filter(([, v]) => v).map(([k]) => k),
        demo_mode: binding.code_type === "demo",
      },
    };
  }

  const phoneE164 = normalizePhone(input.phone);
  if (binding.invited_phone_e164 && binding.invited_phone_e164 !== phoneE164) {
    throw new ApiError("FORBIDDEN_SCOPE", "this code is bound to a different phone number", 403);
  }
  if (binding.code_type === "restaurant" || binding.code_type === "demo") {
    // Reusable codes configure the app to the tenant; no membership minted.
    return { codeType: binding.code_type, tenantId: binding.tenant_id, branchId: binding.branch_id };
  }
  const email = await consumeOtpCommitted(db, binding.tenant_id, phoneE164,
    input.otp ?? input.codeOtp, ["login", "activation"]);
  return completeActivation(db, binding, prefix, hmac, deviceInstallationId, phoneE164, email);
}

// ------------------------------------------------------------------ reads --
export async function withActor(db, actor, fn) {
  try {
    return await db.withClaims(claimsOf(actor), fn);
  } catch (err) {
    throw dbError(err);
  }
}

export async function guestActor(db, input) {
  const tenant = await resolveTenant(db, input.tenantSlug ?? input.tenant_slug);
  return { tenantId: tenant.tenantId, tenantSlug: tenant.slug, branchId: null, actorId: null, role: "guest" };
}

export async function getTenantConfig(db, actor, input = {}) {
  const effective = actor ?? (await guestActor(db, input));
  return withActor(db, effective, async (q) => {
    const config = await loadConfig(q, effective);
    const branchId = effective.branchId ?? (await firstBranchId(q, effective.tenantId));
    const branches = await q(
      "SELECT id, name, status FROM restaurent.branch WHERE tenant_id = $1 ORDER BY created_at",
      [effective.tenantId],
    );
    return {
      tenantId: effective.tenantId,
      tenantSlug: effective.tenantSlug ?? config.public.slug ?? null,
      branchId,
      branches: branches.map((b) => ({ id: b.id, name: b.name, status: b.status })),
      configVersion: config.configVersion,
      // Tells the login screen whether to ask for an email address too.
      loginCodeSender: loginCodeSender(),
      // Null while the module is off or no payment company is connected.
      onlinePayment: moduleOn(config.public, "online_payment") ? hooks.onlinePayment() : null,
      // Null, or until when the branch takes no orders for right now.
      pausedUntil: branchId && moduleOn(config.public, "pause_orders") ? await pausedUntil(q, branchId) : null,
      public: config.public,
      ...(config.staff ? { staff: config.staff } : {}),
      ...(config.owner ? { owner: config.owner } : {}),
      role: effective.role,
    };
  });
}

const pausedUntil = async (q, branchId) =>
  iso((await q("SELECT restaurent_app.branch_paused_until($1) AS until", [branchId]))[0].until);

export async function menuBrowse(db, actor, input = {}) {
  const effective = actor ?? (await guestActor(db, input));
  if (effective.role === "chef" || effective.role === "delivery") {
    throw new ApiError("FORBIDDEN_SCOPE", "chef/delivery use price-free views, not menu_browse", 403);
  }
  return withActor(db, effective, async (q) => {
    const sessions = await q(
      `SELECT id, name, starts_at, ends_at, is_enabled FROM restaurent.menu_session
        WHERE tenant_id = $1 ORDER BY sort_order`, [effective.tenantId]);
    const items = await q(
      `SELECT * FROM restaurent.menu_item
        WHERE tenant_id = $1 AND status = 'active' ORDER BY sort_order, name`,
      [effective.tenantId]);
    const variants = await q(
      "SELECT * FROM restaurent.menu_variant WHERE tenant_id = $1 ORDER BY sort_order, name",
      [effective.tenantId]);
    const addons = await q(
      "SELECT * FROM restaurent.menu_addon WHERE tenant_id = $1 ORDER BY sort_order, name", [effective.tenantId]);
    const { public: config } = await loadConfig(q, effective);
    const offers = await happyHour(q, effective, config);
    const groups = await choiceGroups(q, effective, config);
    const links = await q(
      `SELECT mis.menu_item_id, ms.name AS session_name
         FROM restaurent.menu_item_session mis
         JOIN restaurent.menu_session ms ON ms.id = mis.session_id AND ms.tenant_id = mis.tenant_id
        WHERE mis.tenant_id = $1`, [effective.tenantId]);
    const byItem = (rows, key = "menu_item_id") => {
      const map = new Map();
      for (const row of rows) {
        if (!map.has(row[key])) map.set(row[key], []);
        map.get(row[key]).push(row);
      }
      return map;
    };
    const variantsBy = byItem(variants);
    const addonsBy = byItem(addons.filter((a) => a.menu_item_id));
    const sessionsBy = byItem(links);
    const sessionFilter = input.session ?? null;
    // pricePaise is what it costs now; the normal price only where it differs.
    const price = (item, list) => {
      const now = offers.price(item, num(list));
      return { pricePaise: now, ...(now === num(list) ? {} : { listPricePaise: num(list) }) };
    };
    return {
      ...(offers.rules.length ? { offers: offers.rules.map((r) => ({ name: r.name, percentBp: r.percent_bp, until: r.till })) } : {}),
      sessions: sessions.map((s) => ({
        id: s.id, name: s.name, startsAt: s.starts_at, endsAt: s.ends_at, isEnabled: s.is_enabled,
      })),
      items: items
        .map((item) => ({
          id: item.id, name: item.name, description: item.description,
          category: item.category, isVeg: item.is_veg,
          ...price(item, item.price_paise), gstRateBp: item.gst_rate_bp,
          isAvailable: item.is_available,
          sessions: (sessionsBy.get(item.id) ?? []).map((l) => l.session_name),
          variants: (variantsBy.get(item.id) ?? []).map((v) => ({
            id: v.id, name: v.name, ...price(item, v.price_paise), isAvailable: v.is_available,
          })),
          addons: (addonsBy.get(item.id) ?? []).map((a) => ({
            id: a.id, name: a.name, pricePaise: num(a.price_paise), isAvailable: a.is_available,
            ...(groups.get(item.id)?.some((g) => g.id === a.group_id) ? { choiceId: a.group_id } : {}),
          })),
          ...(groups.has(item.id) ? { choices: groups.get(item.id) } : {}),
        }))
        .filter((item) => !sessionFilter || item.sessions.includes(sessionFilter)),
    };
  });
}

export async function getAvailableSlots(db, actor, input = {}) {
  const effective = actor ?? (await guestActor(db, input));
  return withActor(db, effective, async (q) => {
    const branchId = input.branchId ?? effective.branchId ?? (await firstBranchId(q, effective.tenantId));
    const config = await loadConfig(q, effective);
    if (!moduleEnabled(config.public, "scheduled_orders")) return { branchId, slots: [] };
    const rows = await q(
      `SELECT s.*, ms.name AS session_name FROM restaurent.slot s
         LEFT JOIN restaurent.menu_session ms ON ms.id = s.session_id AND ms.tenant_id = s.tenant_id
        WHERE s.tenant_id = $1 AND s.branch_id = $2 AND s.status = 'open'
          AND s.starts_at > now()
        ORDER BY s.starts_at LIMIT 100`,
      [effective.tenantId, branchId],
    );
    const now = Date.now();
    return {
      branchId,
      slots: rows.map((s) => {
        const cutoffAt = new Date(s.starts_at).getTime() - s.cutoff_minutes * 60_000;
        return {
          id: s.id, session: s.session_name, startsAt: iso(s.starts_at), endsAt: iso(s.ends_at),
          capacity: s.capacity, bookedCount: s.booked_count,
          remaining: s.capacity - s.booked_count,
          isBookable: now <= cutoffAt && s.booked_count < s.capacity,
        };
      }),
    };
  });
}

// ------------------------------------------------------------- cart/order --
function normalizeLines(input) {
  assertPlainObject(input, "input");
  const lines = input.lines ?? input.items ?? [];
  if (!Array.isArray(lines) || !lines.length || lines.length > 50) {
    throw validationError("cart needs 1..50 lines (lines[])");
  }
  return lines.map((line, i) => {
    assertPlainObject(line, `lines[${i}]`);
    const itemId = assertUuid(line.itemId ?? line.item_id, `lines[${i}].itemId`);
    const variantRaw = line.variantId ?? line.variant_id ?? null;
    const variantId = variantRaw === null || variantRaw === ""
      ? null : assertUuid(variantRaw, `lines[${i}].variantId`);
    const addonRaw = line.addonIds ?? line.addon_ids ?? [];
    if (!Array.isArray(addonRaw) || addonRaw.length > 20) {
      throw validationError(`lines[${i}].addonIds must be an array`);
    }
    const addonIds = addonRaw.map((a, j) =>
      assertUuid(a, `lines[${i}].addonIds[${j}]`));
    const qty = line.qty ?? line.quantity ?? 1;
    if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 100) {
      throw validationError(`lines[${i}].qty must be an integer 1..100`);
    }
    return {
      itemId,
      variantId,
      addonIds,
      qty,
      note: optionalString(line.note ?? line.notes, `lines[${i}].note`),
    };
  });
}

// Price a cart from DB truth (menu prices, never client prices).
export async function priceCart(q, actor, input) {
  assertPlainObject(input, "input");
  if (input.address !== undefined && input.address !== null
      && !isPlainObject(input.address) && typeof input.address !== "string") {
    throw validationError("address must be an object");
  }
  const config = await loadConfig(q, actor);
  const pricing = pricingConfig(config.public);
  // Set by offline.mjs after the owner or manager looked at an order that was
  // taken without internet: it stands, whatever changed since.
  const approved = input._offline?.approved === true;
  const asTaken = approved ? input._offline.asTaken ?? null : null;
  if (asTaken) {
    pricing.delivery.flatChargePaise = asTaken.deliveryPaise;
    pricing.delivery.freeAbovePaise = null;
  }
  // Web sends fulfilment: delivery|pickup; contracts use
  // orderType/order_type: delivery|takeaway. Normalise pickup->takeaway.
  const rawType = input.orderType ?? input.order_type ?? input.fulfilment
    ?? input.fulfillment ?? "takeaway";
  const orderType = rawType === "pickup" ? "takeaway" : rawType;
  const table = input._table === true; // dine-in.mjs; a client cannot ask for it
  if (table ? orderType !== "dine_in" : !["delivery", "takeaway"].includes(orderType)) {
    throw new ApiError("VALIDATION_ERROR", "orderType/fulfilment must be delivery or takeaway/pickup");
  }
  if (!approved && !table && Array.isArray(config.public.order_types)
      && !config.public.order_types.includes(orderType)) {
    throw new ApiError("MODULE_DISABLED",
      `${orderType} orders are switched off for this restaurant`, 403);
  }
  const requested = normalizeLines(input);
  const itemIds = [...new Set(requested.map((l) => l.itemId))];
  const items = await q(
    "SELECT * FROM restaurent.menu_item WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
    [actor.tenantId, itemIds],
  );
  const itemById = new Map(items.map((i) => [i.id, i]));
  const variants = await q(
    "SELECT * FROM restaurent.menu_variant WHERE tenant_id = $1 AND menu_item_id = ANY($2::uuid[])",
    [actor.tenantId, itemIds],
  );
  const variantById = new Map(variants.map((v) => [v.id, v]));
  const addons = await q(
    "SELECT * FROM restaurent.menu_addon WHERE tenant_id = $1", [actor.tenantId]);
  const addonById = new Map(addons.map((a) => [a.id, a]));

  const offers = await happyHour(q, actor, config.public, input._offline?.capturedAt ?? null);
  const groups = await choiceGroups(q, actor, config.public, itemIds);

  const quoteLines = [];
  const snapshots = [];
  for (const [index, line] of requested.entries()) {
    const item = itemById.get(line.itemId);
    if (!item || (item.status !== "active" && !approved)) {
      throw new ApiError("NOT_FOUND", `menu item not found: ${line.itemId}`, 404);
    }
    if (!item.is_available && !approved) {
      throw new ApiError("OUT_OF_STOCK", `${item.name} is currently unavailable`, 409);
    }
    let unitPrice = num(item.price_paise);
    let variantName = null;
    if (line.variantId) {
      const variant = variantById.get(line.variantId);
      if (!variant || variant.menu_item_id !== item.id) {
        throw new ApiError("VALIDATION_ERROR", `variant ${line.variantId} does not belong to ${item.name}`);
      }
      if (!variant.is_available && !approved) throw new ApiError("OUT_OF_STOCK", `${item.name} (${variant.name}) unavailable`, 409);
      unitPrice = num(variant.price_paise);
      variantName = variant.name;
    }
    unitPrice = offers.price(item, unitPrice);
    const addonSnapshots = [];
    if (!approved && groups.has(item.id)) {
      checkChoices(groups.get(item.id), item, [...new Set(line.addonIds)].map((id) => addonById.get(id)).filter(Boolean));
    }
    for (const addonId of line.addonIds) {
      const addon = addonById.get(addonId);
      if (!addon || (addon.menu_item_id && addon.menu_item_id !== item.id)) {
        throw new ApiError("VALIDATION_ERROR", `addon ${addonId} does not belong to ${item.name}`);
      }
      if (!addon.is_available && !approved) throw new ApiError("OUT_OF_STOCK", `${addon.name} unavailable`, 409);
      unitPrice += num(addon.price_paise);
      addonSnapshots.push({ id: addon.id, name: addon.name, pricePaise: num(addon.price_paise) });
    }
    if (asTaken) unitPrice = asTaken.unitPricesPaise[index];
    // A guest at a table pays the price they saw when they asked.
    if (table && input._unitPricesPaise) unitPrice = input._unitPricesPaise[index];
    quoteLines.push({
      item_id: item.id, name: item.name, qty: line.qty,
      unit_price_paise: unitPrice, gst_rate_bp: item.gst_rate_bp, hsn_sac: item.hsn_sac,
    });
    snapshots.push({
      itemId: item.id, name: item.name, variantId: line.variantId, variantName,
      addons: addonSnapshots, qty: line.qty, note: line.note,
      unitPricePaise: unitPrice, gstRateBp: item.gst_rate_bp,
      hsnSac: item.hsn_sac ?? null,
    });
  }

  // Client distanceKm/distance_km is deliberately IGNORED for pricing and
  // eligibility (finding 5): flat configured charge + free-above only,
  // expressed to quoteCart as a single zero-distance band. Zone
  // eligibility is checked server-side from area/pincode in order_place
  // (and here when an address is supplied with the quote).
  if (!approved && orderType === "delivery" && input.address && typeof input.address === "object") {
    assertDeliveryZone(pricing, input.address);
  }
  const price = (discount, minimumOrderPaise) => quoteCart({
    lines: quoteLines,
    order_type: orderType,
    delivery: orderType === "delivery"
      ? {
        distance_km: 0,
        config: {
          free_above_paise: pricing.delivery.freeAbovePaise,
          bands: [{ max_distance_km: 0, charge_paise: pricing.delivery.flatChargePaise }],
        },
      }
      : undefined,
    gst: pricing.gst,
    discount,
    minimum_order_paise: minimumOrderPaise,
  });
  // Internal override for PA check_availability (read-only quote must
  // still price a below-minimum cart and report minimum_order_met).
  const minimum = approved || table ? 0 : input._minimumOrderPaiseOverride ?? pricing.minimumOrderPaise;
  let quote, plan = null;
  try {
    // What staff, a coupon or points take off depends on the full price.
    const customer = input._pricingCustomer ?? quoteCustomer(actor, input);
    if (wantsDiscount(input) || (customer && moduleOn(config.public, "loyalty"))) {
      plan = await planDiscount(q, actor, config.public, input,
        price(undefined, 0).subtotal_before_discount_paise, customer);
    }
    quote = price(discountForQuote(plan), minimum);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (!err.code || err.name !== "MoneyError") throw dbError(err);
    throw new ApiError(err.code, err.message, 400);
  }
  return { quote, snapshots, orderType, pricing, config, plan };
}

export async function cartQuote(db, actor, input = {}) {
  const effective = actor ?? (await guestActor(db, input));
  if (effective.role === "chef" || effective.role === "delivery") {
    throw new ApiError("FORBIDDEN_SCOPE", "chef/delivery cannot price carts", 403);
  }
  const run = (cart) => withActor(db, effective, async (q) => {
    const { quote, snapshots, orderType, plan } = await priceCart(q, effective, cart);
    return { orderType, quote, lines: snapshots, ...(plan ? {
      ...(plan.loyalty ? { loyalty: plan.loyalty } : {}),
      ...(plan.staff ? { approvalNeeded: plan.staff.needsApproval } : {}) } : {}) };
  });
  try { return await run(input); } catch (err) {
    // The bill is still shown, together with what is wrong with the coupon.
    if (err?.code !== "COUPON_INVALID") throw err;
    return { ...await run({ ...input, couponCode: undefined }), couponError: err.message };
  }
}

export async function ensureBranch(db, actor, input = {}) {
  assertPlainObject(input, "input");
  const requestedRaw = input.branchId ?? input.branch_id ?? null;
  const requested = requestedRaw === null || requestedRaw === ""
    ? null : assertUuid(requestedRaw, "branchId");
  if (actor.branchId) {
    // Manager/cashier/chef/delivery are bound to their assigned branch;
    // only the owner (branchId null) may choose a branch (FR-MAN-01).
    if (requested && requested !== actor.branchId) {
      throw new ApiError("FORBIDDEN_SCOPE", "branchId does not match the actor's branch", 403);
    }
    return actor;
  }
  const branchId = await withActor(db, actor, async (q) => {
    if (requested) {
      const rows = await q(
        "SELECT id FROM restaurent.branch WHERE tenant_id = $1 AND id = $2 AND status = 'active'",
        [actor.tenantId, requested]);
      if (!rows.length) throw new ApiError("NOT_FOUND", "branch not found", 404);
      return rows[0].id;
    }
    return firstBranchId(q, actor.tenantId);
  });
  if (!branchId) throw new ApiError("NOT_FOUND", "branch not found", 404);
  return { ...actor, branchId };
}

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function orderSummary(row, items = undefined) {
  const summary = {
    orderId: row.id,
    orderNumber: num(row.order_number),
    state: row.state,
    paymentState: row.payment_state,
    orderType: row.order_type,
    channel: row.channel,
    source: row.source ?? row.channel,
    entrySurface: row.entry_surface ?? null,
    createdBy: row.created_by ?? null,
    creatorRole: row.creator_role ?? null,
    acceptedBy: row.accepted_by ?? null,
    acceptedAt: iso(row.accepted_at),
    branchId: row.branch_id,
    customerId: row.customer_id,
    customerName: row.customer_name_snapshot,
    customerPhone: row.customer_phone_snapshot,
    deliveryAddress: row.delivery_address,
    addressSnapshot: row.address_snapshot ?? null,
    paymentMethod: row.payment_method,
    totalPaise: num(row.total_paise),
    collectAmountPaise: num(row.collect_amount_paise),
    assignedDeliveryId: row.assigned_delivery_membership_id,
    slotId: row.slot_id ?? null,
    scheduledFor: iso(row.scheduled_for),
    quote: row.quote_snapshot ?? null,
    note: row.notes ?? null,
    stateReason: row.state_reason,
    // Null until acceptance, and always null without a branch tax profile.
    offline: row.offline_synced_at ? { number: row.offline_number, syncedAt: iso(row.offline_synced_at) } : null,
    invoice: row.invoice_number ? {
      number: row.invoice_number, type: row.invoice_type,
      issuedAt: iso(row.invoice_issued_at), seller: row.invoice_seller,
    } : null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
  if (items) summary.items = items;
  return summary;
}

function itemSummary(row) {
  return {
    id: row.id, itemId: row.menu_item_id, name: row.item_name_snapshot,
    variantName: row.variant_name_snapshot, addons: row.addons_snapshot ?? [],
    qty: row.qty, unitPricePaise: num(row.unit_price_paise),
    lineTotalPaise: num(row.line_total_paise), gstRateBp: row.gst_rate_bp,
    hsnSac: row.hsn_sac ?? null, note: row.notes,
  };
}

export async function fetchOrder(q, orderId, { forUpdate = false } = {}) {
  assertUuid(orderId, "orderId");
  const rows = await q(
    `SELECT * FROM restaurent.orders WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [orderId]);
  if (!rows.length) throw new ApiError("NOT_FOUND", "order not found", 404);
  return rows[0];
}

export async function fetchItems(q, orderId) {
  const rows = await q(
    "SELECT * FROM restaurent.order_item WHERE order_id = $1 ORDER BY created_at", [orderId]);
  return rows.map(itemSummary);
}

// Collected-at-entry payment (manual orders): normalised once, carried in
// the idempotency hash, validated against the server total and recorded
// INSIDE the order transaction — order + payment commit or roll back
// together, so a failure leaves no order and the same idempotency key can
// be retried with a corrected amount.
export function normalizePaymentCollected(raw) {
  if (raw === undefined || raw === null) return null;
  assertPlainObject(raw, "paymentCollected");
  const method = raw.method ?? "cash";
  if (!["cash", "upi"].includes(method)) {
    throw validationError("paymentCollected.method must be cash or upi");
  }
  const amountRaw = raw.amountPaise ?? raw.amount_paise ?? null;
  if (amountRaw !== null
      && (!Number.isSafeInteger(amountRaw) || amountRaw <= 0)) {
    throw validationError(
      "paymentCollected.amountPaise must be a positive integer (paise)");
  }
  return {
    method,
    amountPaise: amountRaw, // null = full server total
    reference: optionalString(raw.reference, "paymentCollected.reference"),
  };
}

// Record a collection against an order inside the caller's transaction:
// restaurent_app.record_payment_amount locks the order row, validates amount <=
// collect under the lock and applies collect/payment_state atomically;
// the payment row + audit land in the same transaction.
export async function recordPaymentInTx(q, actor, orderId, { amount, method, reference, at = null }) {
  let applied;
  try {
    const rows = await q(
      "SELECT * FROM restaurent_app.record_payment_amount($1, $2)", [orderId, amount]);
    applied = rows[0];
  } catch (err) { throw dbError(err); }
  const paymentRows = await q(
    `INSERT INTO restaurent.payment
       (tenant_id, branch_id, order_id, customer_id, assigned_actor_id,
        method, state, amount_paise, recorded_by, reference, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11, now())) RETURNING *`,
    [actor.tenantId, applied.branch_id, orderId, applied.customer_id,
     applied.assigned_delivery_membership_id ?? null, method,
     applied.payment_state, amount, actor.actorId, reference ?? null, at],
  );
  await audit(q, actor, "payment.record", "payment", paymentRows[0].id, {
    orderId, method, amountPaise: amount, paymentState: applied.payment_state,
  });
  return {
    paymentId: paymentRows[0].id, orderId, method, amountPaise: amount,
    paymentState: applied.payment_state,
    collectAmountPaise: num(applied.collect_amount_paise),
  };
}

export const orderPlace = (db, actor, input = {}) =>
  countingWrongCodes(actor ?? {}, input, () => placeOrder(db, actor, input));

async function placeOrder(db, actor, input) {
  requireRole(actor, ["customer", ...FRONT, "pa"], "order_place");
  assertPlainObject(input, "input");
  const effective = await ensureBranch(db, actor, input);
  const idempotencyRaw = input.idempotencyKey ?? input.idempotency_key ?? null;
  if (idempotencyRaw !== null
      && (typeof idempotencyRaw !== "string" || !idempotencyRaw.trim()
        || idempotencyRaw.length > 200)) {
    throw validationError("idempotencyKey must be a non-empty string");
  }
  const idempotencyKey = idempotencyRaw ?? randomUUID();
  const actorKey = effective.customerId ?? effective.actorId;
  // Manual provenance + collected payment are internal-only (set by
  // order_manual_create; dispatch strips _-keys from tool clients).
  const manual = isPlainObject(input._manual) && FRONT.includes(effective.role)
    ? input._manual : null;
  const paymentCollected = normalizePaymentCollected(
    input._paymentCollected ?? null);
  const offline = manual && isPlainObject(input._offline) ? input._offline : null;
  // The staff app sends every order with the key it would have on the waiting
  // list, so an order whose answer got lost is recognised when it comes again.
  const offlineKey = offline?.key
    ?? (manual ? /^offline:([0-9a-f-]{36})$/.exec(idempotencyKey)?.[1] ?? null : null);
  // Validate shape BEFORE hashing / opening the transaction: malformed
  // payloads are 400s and never consume the idempotency key.
  const normalizedLines = normalizeLines(input);
  const slotRaw = input.slotId ?? input.slot_id ?? null;
  const slotIdInput = slotRaw === null || slotRaw === ""
    ? null : assertUuid(slotRaw, "slotId");
  const addressIdRaw = input.addressId ?? input.address_id ?? null;
  const addressIdInput = addressIdRaw === null || addressIdRaw === ""
    ? null : assertUuid(addressIdRaw, "addressId");
  const customerIdRaw = input.customerId ?? input.customer_id ?? null;
  if (customerIdRaw !== null && customerIdRaw !== "") {
    assertUuid(customerIdRaw, "customerId");
  }
  if (input.customer !== undefined && input.customer !== null) {
    assertPlainObject(input.customer, "customer");
  }
  if (input.address !== undefined && input.address !== null
      && !isPlainObject(input.address) && typeof input.address !== "string") {
    throw validationError("address must be an object");
  }
  const note = optionalString(input.note ?? input.notes, "note", { max: 1000 });
  const expectedTotal = input.expectedTotalPaise ?? input.expected_total_paise ?? null;
  if (expectedTotal !== null && !Number.isSafeInteger(expectedTotal)) {
    throw validationError("expectedTotalPaise must be an integer (paise)");
  }
  // Finding 7: hash the FULL normalised payload — lines, fulfilment,
  // slot, payment method AND collected payment, address AND distance
  // fields, customer identity, channel/source/entry surface and note —
  // so reusing a key with any of those changed (incl. a different
  // collected amount) is an IDEMPOTENCY_CONFLICT, never a silent replay.
  const requestHash = createHash("sha256").update(stableStringify({
    lines: normalizedLines.map((l) => ({
      itemId: l.itemId, variantId: l.variantId,
      addonIds: [...l.addonIds].sort(), qty: l.qty, note: l.note,
    })),
    orderType: input.orderType ?? input.order_type ?? input.fulfilment ?? input.fulfillment ?? null,
    branchId: effective.branchId,
    slotId: slotIdInput,
    scheduledFor: input.scheduledFor ?? input.scheduled_for ?? null,
    paymentMethod: input.paymentMethod ?? input.payment_method ?? null,
    paymentCollected,
    address: input.address ?? null,
    addressId: addressIdInput,
    distanceKm: input.distanceKm ?? input.distance_km
      ?? (isPlainObject(input.address)
        ? input.address.distanceKm ?? input.address.distance_km ?? null : null),
    customerId: customerIdRaw ?? effective.customerId ?? null,
    customer: input.customer ?? null,
    customerName: input.customerName ?? input.customer_name ?? null,
    channel: manual ? manual.source : input.channel ?? "web",
    entry: input.entry ?? null,
    entrySurface: manual?.entrySurface ?? null,
    note,
    // Left out when absent, so older keys keep their meaning.
    discount: input.discount ?? undefined,
    couponCode: input.couponCode || undefined,
    usePoints: input.usePoints === true || undefined,
  })).digest("hex");

  return withActor(db, effective, async (q) => {
    const inserted = await q(
      `INSERT INTO restaurent.idempotency_record
         (tenant_id, actor_key, idempotency_key, tool, request_hash)
       VALUES ($1,$2,$3,'order_place',$4)
       ON CONFLICT (tenant_id, actor_key, idempotency_key) DO NOTHING
       RETURNING id`,
      [effective.tenantId, actorKey, idempotencyKey, requestHash],
    );
    if (!inserted.length) {
      const existing = await q(
        `SELECT * FROM restaurent.idempotency_record
          WHERE tenant_id = $1 AND actor_key = $2 AND idempotency_key = $3`,
        [effective.tenantId, actorKey, idempotencyKey],
      );
      const record = existing[0];
      if (record && record.request_hash !== requestHash) {
        throw new ApiError("IDEMPOTENCY_CONFLICT", "idempotency key reused with a different order", 409);
      }
      if (record?.response) return { ...record.response, idempotentReplay: true };
      throw new ApiError("IDEMPOTENCY_IN_PROGRESS", "duplicate order is still being placed", 409);
    }

    // Customer identity: own row for customers; staff place for a known id.
    // PA orders carry _paCustomer (id+name+phone resolved server-side via
    // restaurent_app.pa_upsert_customer — role 'pa' has no customer-table SELECT).
    // Manual orders either resolve/create by phone INSIDE this transaction
    // (_resolveStaffCustomer) or are anonymous walk-in takeaway
    // (_anonymousCustomer: customer_id NULL, name/token snapshot only,
    // FR-MAN-02).
    let customerId = effective.customerId ?? customerIdRaw
      ?? input._paCustomer?.id ?? input._manualCustomer?.id ?? null;
    let preResolved = input._paCustomer ?? input._manualCustomer ?? null;
    if (!customerId && isPlainObject(input._resolveStaffCustomer)) {
      const rows = await q(
        "SELECT restaurent_app.staff_upsert_customer($1, $2) AS customer_id",
        [input._resolveStaffCustomer.phone, input._resolveStaffCustomer.name]);
      customerId = rows[0].customer_id;
      preResolved = {
        name: input._resolveStaffCustomer.name,
        phone: input._resolveStaffCustomer.phone,
      };
    }
    const anonymous = input._anonymousCustomer === true && manual !== null;
    if (!customerId && !anonymous) {
      throw validationError("customerId is required for staff-placed orders");
    }
    const customer = preResolved
      ? { display_name: preResolved.name ?? null, phone_e164: preResolved.phone ?? null }
      : customerId
        ? (await q("SELECT * FROM restaurent.customer WHERE id = $1", [customerId]))[0] ?? null
        : null;

    const { quote, snapshots, orderType, config, pricing, plan } = await priceCart(q, effective,
      { ...input, _pricingCustomer: customerId ? { id: customerId } : null });
    if (effective.role === "customer") {
      assertModule(config.public, effective.chat ? "chat_ordering" : "web_ordering");
    }
    if (manual && !offline?.approved) assertModule(config.public, "manual_orders");
    if (slotIdInput && !offline?.approved) assertModule(config.public, "scheduled_orders");
    else if (effective.role === "customer") {
      await assertOpenNow(q, effective, config.public, snapshots);
    }
    // A booked time later today is still fine while the kitchen catches up.
    if (!slotIdInput && ["customer", "pa"].includes(effective.role) && moduleOn(config.public, "pause_orders")) {
      const until = await pausedUntil(q, effective.branchId);
      if (until) {
        throw new ApiError("ORDERS_PAUSED", "the kitchen is very busy, so we take no new orders for a short while", 409,
          { pausedUntil: until });
      }
    }
    // The client may send the total it showed the customer. If the menu or
    // delivery charge has changed since, refuse instead of charging more.
    if (expectedTotal !== null && expectedTotal !== quote.grand_total_paise) {
      throw new ApiError("PRICE_CHANGED",
        "the total has changed; please review the new bill", 409,
        { expectedTotalPaise: expectedTotal, totalPaise: quote.grand_total_paise });
    }
    const rawMethod = input.paymentMethod ?? input.payment_method
      ?? (orderType === "delivery" ? "cash_on_delivery" : "pay_at_counter");
    const paymentMethod = rawMethod === "cash"
      ? (orderType === "delivery" ? "cash_on_delivery" : "pay_at_counter")
      : rawMethod === "upi"
        ? (orderType === "delivery" ? "upi_on_delivery" : "pay_at_counter")
        : rawMethod;
    const allowedMethods = [...(Array.isArray(config.public.payment_methods)
      ? config.public.payment_methods
      : ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"]),
    ...(effective.role === "customer" && moduleOn(config.public, "online_payment")
      && hooks.onlinePayment() ? ["online_now"] : [])];
    if (typeof paymentMethod !== "string"
        || !(allowedMethods.includes(paymentMethod) || (offline?.approved && paymentMethod !== "online_now"))) {
      throw validationError(
        `paymentMethod not enabled; allowed: ${allowedMethods.join(", ")}`);
    }
    // Collected-at-entry amount is validated against the SERVER total
    // inside this transaction, before any row is written: an over-total
    // collection rolls everything back (no order, no idempotency record),
    // so the entry can be retried with the corrected amount.
    const collectedAmount = !paymentCollected ? null
      : offline?.approved ? Math.min(paymentCollected.amountPaise ?? quote.grand_total_paise, quote.grand_total_paise)
        : paymentCollected.amountPaise ?? quote.grand_total_paise;
    if (paymentCollected && collectedAmount > quote.grand_total_paise) {
      throw validationError(
        `paymentCollected.amountPaise ${collectedAmount} exceeds order total ${quote.grand_total_paise} paise`);
    }

    // Address snapshot (delivery only): saved address id or inline address.
    let addressSnapshot = null;
    let deliveryAddress = null;
    if (orderType === "delivery") {
      if (addressIdInput) {
        const rows = await q(
          "SELECT * FROM restaurent.customer_address WHERE id = $1", [addressIdInput]);
        if (!rows.length) throw new ApiError("NOT_FOUND", "saved address not found", 404);
        const a = rows[0];
        addressSnapshot = {
          label: a.label, line1: a.line1, line2: a.line2, city: a.city,
          area: a.city, pincode: a.pincode, landmark: a.landmark,
        };
      } else if (input.address) {
        const a = typeof input.address === "string" ? { line1: input.address } : input.address;
        const line1 = optionalString(a.line1, "address.line1");
        if (!line1) throw validationError("address.line1 is required for delivery");
        addressSnapshot = {
          label: optionalString(a.label, "address.label"),
          line1,
          line2: optionalString(a.line2, "address.line2"),
          city: optionalString(a.city ?? a.area, "address.city"),
          area: optionalString(a.area ?? a.city, "address.area"),
          pincode: optionalString(
            a.pincode === null || a.pincode === undefined
              ? null : String(a.pincode), "address.pincode"),
          landmark: optionalString(a.landmark, "address.landmark"),
        };
      } else {
        throw validationError("delivery order needs address or addressId");
      }
      if (!offline?.approved) assertDeliveryZone(pricing, addressSnapshot);
      deliveryAddress = [addressSnapshot.line1, addressSnapshot.line2, addressSnapshot.area,
        addressSnapshot.city !== addressSnapshot.area ? addressSnapshot.city : null,
        addressSnapshot.pincode].filter(Boolean).join(", ");
      if (input.saveAddress && effective.role === "customer") {
        await q(
          `INSERT INTO restaurent.customer_address
             (tenant_id, customer_id, label, line1, line2, city, pincode, landmark, distance_km)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [effective.tenantId, customerId, addressSnapshot.label, addressSnapshot.line1,
           addressSnapshot.line2, addressSnapshot.city, addressSnapshot.pincode,
           addressSnapshot.landmark, null],
        );
      }
    }

    // Scheduled slot: atomic capacity reservation (SLOT_FULL race guard).
    const slotId = slotIdInput;
    let scheduledFor = null;
    // Acceptance at entry (FR-MAN-07): confirming a manual order IS the
    // staff acceptance — ASAP enters accepted (KOT releases immediately,
    // creator = acceptor), scheduled enters scheduled (accepted in
    // advance, capacity reserved). Customer/PA orders still wait in
    // placed / scheduled_pending_acceptance for cashier accept.
    let state = manual ? "accepted" : "placed";
    if (slotId) {
      const slotRows = await q(
        "SELECT id, branch_id FROM restaurent.slot WHERE tenant_id = $1 AND id = $2",
        [effective.tenantId, slotId]);
      if (!slotRows.length) throw new ApiError("NOT_FOUND", "slot not found", 404);
      if (slotRows[0].branch_id !== effective.branchId) {
        throw validationError("slot belongs to a different branch");
      }
      const reserved = await q("SELECT * FROM restaurent_app.reserve_slot($1)", [slotId]);
      scheduledFor = reserved[0].starts_at;
      state = manual ? "scheduled" : "scheduled_pending_acceptance";
    }

    // Channel/source/entry-surface provenance. 'pa' only for the PA actor,
    // manual_phone/manual_walk_in only via order_manual_create's internal
    // provenance; a token actor can never mint either by asking for it
    // (dispatch strips _-prefixed keys).
    const channel = effective.role === "pa" ? "pa"
      : manual ? manual.source
      : ["web", "whatsapp", "telegram", "counter", "phone", "android_app"]
        .includes(input.channel) ? input.channel : "web";
    const entrySurface = manual ? manual.entrySurface
      : channel === "pa" ? "pa_connector"
      : channel === "web" ? "customer_web"
      : ["whatsapp", "telegram"].includes(channel) ? "chat"
      : channel === "android_app" ? "android_app" : null;
    const customerNameSnapshot = optionalString(
      input.customerName ?? input.customer_name
        ?? (isPlainObject(input.customer) ? input.customer.name : null)
        ?? customer?.display_name, "customerName");
    const customerPhoneSnapshot = customer?.phone_e164
      ?? (anonymous ? null : effective.phone ?? null);

    const orderId = randomUUID();
    const rows = await q(
      `INSERT INTO restaurent.orders
         (id, tenant_id, branch_id, customer_id, order_type, state, payment_state,
          channel, source, entry_surface, created_by, creator_role, accepted_by,
          accepted_at, delivery_address, address_snapshot, customer_name_snapshot,
          customer_phone_snapshot, collect_amount_paise, total_paise,
          payment_method, quote_snapshot, slot_id, scheduled_for, idempotency_key, notes,
          created_at, offline_key, offline_number, offline_synced_at, offline_kot_printed)
       VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $18::bigint = 0 THEN 'paid' ELSE 'unpaid' END,$7,$8,$9,$10,$11,$12,
               CASE WHEN $13 THEN now() ELSE NULL END,
               $14,$15::jsonb,$16,$17,$18,$19,$20,$21::jsonb,$22,$23,$24,$25,
               coalesce($26, now()),$27,$28,CASE WHEN $27::text IS NULL THEN NULL ELSE now() END,$29)
       RETURNING *`,
      [orderId, effective.tenantId, effective.branchId, customerId, orderType, state,
       channel, channel, entrySurface,
       manual ? effective.actorId : null,
       manual ? effective.role : null,
       manual ? effective.actorId : null,
       manual !== null,
       deliveryAddress,
       addressSnapshot ? JSON.stringify(addressSnapshot) : null,
       customerNameSnapshot, customerPhoneSnapshot,
       quote.grand_total_paise, quote.grand_total_paise, paymentMethod,
       JSON.stringify(quote), slotId, scheduledFor, idempotencyKey, note,
       offline?.capturedAt ?? null, offlineKey, offline?.number ?? null,
       offline?.kotPrinted === true],
    );
    const order = rows[0];
    if (plan) {
      await takeDiscount(q, effective, plan,
        { orderId, subtotalPaise: quote.subtotal_before_discount_paise, customerId });
    }
    for (const [i, snap] of snapshots.entries()) {
      const line = quote.lines[i];
      await q(
        `INSERT INTO restaurent.order_item
           (tenant_id, branch_id, order_id, customer_id, menu_item_id,
            item_name_snapshot, variant_id, variant_name_snapshot, addons_snapshot,
            qty, unit_price_paise, gst_rate_bp, line_total_paise, taxable_paise,
            tax_paise, notes, hsn_sac)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [effective.tenantId, effective.branchId, orderId, customerId, snap.itemId,
         snap.name, snap.variantId, snap.variantName, JSON.stringify(snap.addons),
         snap.qty, snap.unitPricePaise, snap.gstRateBp, line.line_total_paise,
         line.taxable_paise, line.tax_paise, snap.note, snap.hsnSac],
      );
    }
    await statusHistory(q, effective, order, state);
    await audit(q, effective, "order.place", "orders", orderId, {
      orderNumber: num(order.order_number), totalPaise: quote.grand_total_paise,
      orderType, scheduled: Boolean(slotId), state,
      channel: order.channel,
      ...(quote.discount.amount_paise > 0 ? { discount: { amountPaise: quote.discount.amount_paise,
        reason: quote.discount.reason, approvedBy: plan?.staff?.approvedBy ?? null } } : {}),
      ...provenanceDetail(order),
      ...(manual ? { entry: manual.entry } : {}),
      ...(isPlainObject(input._auditDetail) ? input._auditDetail : {}),
    });
    // Collected-at-entry payment, same transaction as the order: any
    // failure here rolls back order + items + history + audit +
    // idempotency record together (atomic; retry with same key is safe).
    let payment = null;
    // Manual entry is the acceptance, so its invoice is issued here.
    let finalOrder = manual ? await issueInvoice(q, effective, order) : order;
    if (paymentCollected && collectedAmount > 0) {
      payment = await recordPaymentInTx(q, effective, orderId, {
        amount: collectedAmount,
        method: paymentCollected.method,
        reference: paymentCollected.reference,
        at: offline?.capturedAt ?? null,
      });
      finalOrder = {
        ...finalOrder,
        payment_state: payment.paymentState,
        collect_amount_paise: payment.collectAmountPaise,
      };
    }
    const result = {
      ...orderSummary(finalOrder, snapshots.map((s, i) => ({
        ...s, lineTotalPaise: quote.lines[i].line_total_paise,
      }))),
      idempotencyKey,
      ...(payment ? { payment } : {}),
    };
    await q(
      "UPDATE restaurent.idempotency_record SET response = $1::jsonb, order_id = $2 WHERE id = $3",
      [JSON.stringify(result), orderId, inserted[0].id],
    );
    return result;
  });
}

// Manual order-taking (design L20 / FR-MAN): owner/manager/cashier phone
// and walk-in entry from the Android app or web staff console. Same
// pipeline as customer web + PA — orderPlace does server price/GST truth,
// slot capacity, snapshots, idempotency AND the collected-at-entry payment
// in ONE transaction. Confirming is the acceptance (FR-MAN-07): ASAP ->
// accepted + KOT immediately, scheduled -> scheduled (accepted in
// advance), creator = acceptor. Chef/delivery refused. A discount
// needs the discounts add-on and stays within the person's limit.
export async function orderManualCreate(db, actor, input = {}) {
  requireRole(actor, FRONT, "order_manual_create");
  assertPlainObject(input, "input");
  const entry = input.entry ?? input.sourceEntry ?? "phone";
  if (!["phone", "walk_in"].includes(entry)) {
    throw validationError("entry must be phone or walk_in");
  }
  const source = entry === "phone" ? "manual_phone" : "manual_walk_in";
  const entrySurface = input.entrySurface ?? input.entry_surface ?? null;
  if (!["android_app", "web_console"].includes(entrySurface)) {
    throw validationError(
      "entrySurface must be android_app or web_console");
  }
  const rawType = input.orderType ?? input.order_type ?? input.fulfilment
    ?? input.fulfillment ?? null;
  const orderType = rawType === "pickup" ? "takeaway" : rawType;
  if (!["delivery", "takeaway"].includes(orderType)) {
    throw validationError("orderType must be delivery or takeaway");
  }
  if (input.customer !== undefined && input.customer !== null) {
    assertPlainObject(input.customer, "customer");
  }
  const customerName = optionalString(
    input.customer?.name ?? input.customerName ?? input.customer_name,
    "customer.name");
  const phoneRaw = input.customer?.phone ?? input.customerPhone
    ?? input.customer_phone ?? null;
  if (phoneRaw !== null && typeof phoneRaw !== "string"
      && typeof phoneRaw !== "number") {
    throw validationError("customer.phone must be a string");
  }
  const phoneText = phoneRaw === null ? "" : String(phoneRaw).trim();
  const phone = phoneText ? normalizePhone(phoneText) : null;
  // FR-MAN-02 capture rules: delivery needs name + phone + address;
  // phone takeaway needs name + phone (ready-for-pickup contact);
  // walk-in takeaway name/phone are optional — no phone = anonymous
  // counter order (customer_id NULL, name/token snapshot only).
  const anonymousWalkIn = entry === "walk_in" && orderType === "takeaway";
  if (!anonymousWalkIn && !customerName) {
    throw validationError("customer name is required for this manual order");
  }
  if (!anonymousWalkIn && !phone) {
    throw validationError("customer phone is required for this manual order");
  }
  if (orderType === "delivery") {
    if (!isPlainObject(input.address)
        || !optionalString(input.address.line1, "address.line1")) {
      throw validationError("address.line1 is required for delivery");
    }
  } else if (input.address !== undefined && input.address !== null
      && !isPlainObject(input.address)) {
    throw validationError("address must be an object");
  }
  const paymentCollected = normalizePaymentCollected(
    input.paymentCollected ?? input.payment_collected ?? null);
  // Owner may choose any branch; manager/cashier are bound to their
  // assigned branch (ensureBranch refuses a mismatch).
  const effective = await ensureBranch(db, actor, input);
  const placed = await orderPlace(db, effective, {
    lines: input.lines ?? input.items,
    orderType,
    paymentMethod: input.paymentMethod ?? input.payment_method,
    address: orderType === "delivery" ? input.address : undefined,
    slotId: input.slotId ?? input.slot_id ?? undefined,
    note: input.note ?? input.notes ?? undefined,
    idempotencyKey: input.idempotencyKey ?? input.idempotency_key,
    branchId: effective.branchId,
    entry,
    customer: { name: customerName, phone },
    customerName,
    channel: source,
    _manual: { source, entry, entrySurface },
    ...(phone
      ? { _resolveStaffCustomer: { phone, name: customerName } }
      : {
        _anonymousCustomer: true,
        _manualCustomer: { id: null, name: customerName, phone: null },
      }),
    _paymentCollected: paymentCollected,
    discount: input.discount ?? undefined,
    couponCode: input.couponCode ?? undefined,
    usePoints: input.usePoints ?? undefined,
    ...(input._offline ? { _offline: input._offline, expectedTotalPaise: input.expectedTotalPaise } : {}),
  });
  return {
    ...placed,
    source,
    entry,
    entrySurface,
    createdBy: effective.actorId,
    creatorRole: effective.role,
    acceptedBy: effective.actorId,
  };
}

export async function orderStatus(db, actor, input = {}) {
  requireRole(actor, ["customer", ...STAFF], "order_status");
  const orderId = input.orderId ?? input.order_id;
  return withActor(db, actor, async (q) => {
    if (actor.role === "delivery") {
      const rows = await q(
        "SELECT * FROM restaurent.delivery_assigned_view WHERE order_id = $1", [orderId]);
      if (!rows.length) throw new ApiError("NOT_FOUND", "order not found", 404);
      const r = rows[0];
      return {
        orderId: r.order_id, orderNumber: num(r.order_number), state: r.state,
        paymentState: r.payment_state, collectAmountPaise: num(r.collect_amount_paise),
        scheduledFor: iso(r.scheduled_for),
      };
    }
    if (actor.role === "chef") {
      const rows = await q("SELECT * FROM restaurent.chef_kot_view WHERE order_id = $1 LIMIT 1", [orderId]);
      if (!rows.length) throw new ApiError("NOT_FOUND", "order not found", 404);
      return { orderId, orderNumber: num(rows[0].order_number), state: rows[0].state };
    }
    const order = await fetchOrder(q, orderId);
    const items = await fetchItems(q, orderId);
    const history = await q(
      `SELECT state, actor_role, reason, created_at, source, entry_surface,
              created_by, creator_role, accepted_by
         FROM restaurent.order_status_history
        WHERE order_id = $1 ORDER BY created_at`, [orderId]);
    const payments = await q(
      `SELECT id, method, state, amount_paise, reference, created_at FROM restaurent.payment
        WHERE order_id = $1 ORDER BY created_at`, [orderId]);
    return {
      ...orderSummary(order, items),
      statusHistory: history.map((h) => ({
        state: h.state, actorRole: h.actor_role, reason: h.reason, at: iso(h.created_at),
        source: h.source ?? null, entrySurface: h.entry_surface ?? null,
        createdBy: h.created_by ?? null, creatorRole: h.creator_role ?? null,
        acceptedBy: h.accepted_by ?? null,
      })),
      payments: payments.map((p) => ({
        id: p.id, method: p.method, state: p.state,
        amountPaise: num(p.amount_paise), reference: p.reference, at: iso(p.created_at),
      })),
      refunds: await hooks.orderRefunds(q, orderId),
    };
  });
}

export async function orderQueue(db, actor, input = {}) {
  requireRole(actor, FRONT, "order_queue");
  // One order by its number, also a finished one (for a refund).
  const byNumber = input.orderNumber !== undefined;
  if (byNumber && !Number.isSafeInteger(input.orderNumber)) throw validationError("orderNumber must be a whole number");
  await hooks.beforeQueue(db, actor);
  return withActor(db, actor, async (q) => {
    await releaseDueScheduled(q, actor);
    const states = input.states ?? ["placed", "scheduled_pending_acceptance", "scheduled",
      "accepted", "preparing", "ready", "out_for_delivery", "delivery_failed"];
    const rows = await q(
      `SELECT * FROM restaurent.orders
        WHERE tenant_id = $1 AND ${byNumber ? "order_number = $2" : "state = ANY($2::text[]) AND order_type <> 'dine_in'"}
        ORDER BY created_at LIMIT 100`,
      [actor.tenantId, byNumber ? input.orderNumber : states],
    );
    const orders = [];
    for (const row of rows) orders.push(orderSummary(row, await fetchItems(q, row.id)));
    return { orders };
  });
}

export async function transitionOrder(db, actor, orderId, to, { reason = null, cancelWindowMinutes = 10,
  stateMachineActor = null, collectLater = false, table = false } = {}) {
  let refundId = null;
  const result = await withActor(db, actor, async (q) => {
    // Finding 6: lock the row, then conditional-update on the state we
    // validated — concurrent transitions serialise, loser re-reads the
    // new state and fails the state-machine check instead of overwriting.
    const order = await fetchOrder(q, orderId, { forUpdate: true });
    if (order.order_type === "dine_in" && !table) {
      throw new ApiError("STATE_CONFLICT", "this is the bill of a table; open it under Tables", 409);
    }
    const now = Date.now();
    const withinCancelWindow = order.scheduled_for
      ? new Date(order.scheduled_for).getTime() - now > cancelWindowMinutes * 60_000
      : now - new Date(order.created_at).getTime() <= cancelWindowMinutes * 60_000;
    const check = canTransition("order", order.state, to, {
      actor: stateMachineActor ?? actor.role, order_type: order.order_type, reason,
      within_cancel_window: withinCancelWindow,
      kitchen_started: ["preparing", "ready"].includes(order.state),
      assigned_delivery_id: order.assigned_delivery_membership_id ?? undefined,
      actor_id: actor.actorId ?? undefined,
    });
    if (!check.ok) {
      throw new ApiError(check.code, check.message,
        check.code === "FORBIDDEN_SCOPE" ? 403 : 409, { current_state: order.state });
    }
    if (check.idempotent_repeat) return orderSummary(order, await fetchItems(q, orderId));
    // The kitchen does not start on an order that was to be paid online and
    // is not, unless staff agree to take the money later.
    if (["accepted", "scheduled"].includes(to) && order.payment_method === "online_now"
        && order.state !== "scheduled" && num(order.collect_amount_paise) > 0) {
      if (!collectLater) {
        throw new ApiError("PAYMENT_PENDING", "the online payment has not arrived yet", 409,
          { collectAmountPaise: num(order.collect_amount_paise) });
      }
      await q("UPDATE restaurent.orders SET payment_method = $2 WHERE id = $1",
        [orderId, order.order_type === "delivery" ? "cash_on_delivery" : "pay_at_counter"]);
    }
    const rows = await q(
      `UPDATE restaurent.orders SET
         state = $2,
         state_reason = coalesce($3, state_reason),
         cancel_reason = CASE WHEN $2 = 'cancelled' THEN $3 ELSE cancel_reason END,
         accepted_at = CASE WHEN $2 IN ('accepted','scheduled')
                            THEN coalesce(accepted_at, now()) ELSE accepted_at END,
         accepted_by = CASE WHEN $2 IN ('accepted','scheduled')
                            THEN coalesce(accepted_by, $5) ELSE accepted_by END,
         delivered_at = CASE WHEN $2 IN ('delivered','picked_up') THEN now() ELSE delivered_at END,
         payment_state = CASE WHEN $2 IN ('cancelled','rejected')
                                   AND payment_state IN ('unpaid','payment_pending')
                              THEN 'void' ELSE payment_state END,
         collect_amount_paise = CASE WHEN $2 IN ('cancelled','rejected') THEN 0
                                     ELSE collect_amount_paise END,
         updated_at = now()
       WHERE id = $1 AND state = $4 RETURNING *`,
      [orderId, to, reason, order.state, actor.actorId ?? null],
    );
    if (!rows.length) {
      throw new ApiError("STATE_CONFLICT", "order state changed concurrently; retry", 409,
        { current_state: order.state });
    }
    let updated = rows[0];
    if (["cancelled", "rejected"].includes(to) && order.slot_id
        && ["scheduled_pending_acceptance", "scheduled"].includes(order.state)) {
      await q("SELECT * FROM restaurent_app.release_slot($1)", [order.slot_id]);
    }
    await statusHistory(q, actor, updated, to, reason);
    await audit(q, actor, `order.${to}`, "orders", orderId, {
      from: order.state, reason, ...provenanceDetail(updated),
    });
    if (["accepted", "scheduled"].includes(to)) updated = await issueInvoice(q, actor, updated);
    if (["cancelled", "rejected"].includes(to)) {
      refundId = await hooks.orderClosed(q, actor, updated, order.state);
      if (refundId) updated = await fetchOrder(q, orderId);
    }
    return orderSummary(updated, await fetchItems(q, orderId));
  });
  if (refundId) await hooks.sendRefund(db, actor, refundId);
  return result;
}

// Issue the GST invoice in the acceptance transaction. Returns the order
// row, with invoice columns when the branch has a tax profile.
export async function issueInvoice(q, actor, order) {
  const [{ number }] = await q("SELECT restaurent_app.issue_order_invoice($1) AS number", [order.id]);
  if (!number || order.invoice_number === number) return order;
  await audit(q, actor, "invoice.issue", "orders", order.id, { invoiceNumber: number });
  return fetchOrder(q, order.id);
}

// Accepted-in-advance orders whose slot is near enter the kitchen queue.
export async function releaseDueScheduled(q, actor) {
  const config = await loadConfig(q, actor);
  const lead = config.public.scheduled_release_lead_minutes;
  const rows = await q("SELECT * FROM restaurent_app.release_due_scheduled($1)",
    [Number.isInteger(lead) && lead >= 0 && lead <= 1440 ? lead : 30]);
  for (const order of rows) {
    await statusHistory(q, actor, order, "accepted", "scheduled release");
    await audit(q, actor, "order.release", "orders", order.id,
      { from: "scheduled", automatic: true, scheduledFor: iso(order.scheduled_for) });
  }
}

export async function orderAccept(db, actor, input = {}) {
  requireRole(actor, FRONT, "order_accept");
  const orderId = input.orderId ?? input.order_id;
  // placed -> accepted; scheduled_pending_acceptance -> scheduled.
  const current = await withActor(db, actor, (q) => fetchOrder(q, orderId));
  const to = current.state === "scheduled_pending_acceptance" ? "scheduled" : "accepted";
  return transitionOrder(db, actor, orderId, to, { collectLater: input.collectLater === true });
}

export async function orderReject(db, actor, input = {}) {
  requireRole(actor, FRONT, "order_reject");
  if (!input.reason) throw new ApiError("VALIDATION_ERROR", "reason is mandatory for order_reject");
  return transitionOrder(db, actor, input.orderId ?? input.order_id, "rejected", { reason: input.reason });
}

export async function orderCancelRequest(db, actor, input = {}) {
  requireRole(actor, ["customer", ...FRONT], "order_cancel_request");
  const effective = actor.role === "customer" ? await ensureBranch(db, actor) : actor;
  if (actor.role === "customer") {
    // The database lets a customer change an order only before cooking starts;
    // say so instead of "not found".
    const { state } = await withActor(db, effective,
      (q) => fetchOrder(q, input.orderId ?? input.order_id));
    if (!["placed", "scheduled_pending_acceptance", "scheduled", "accepted"].includes(state)) {
      throw new ApiError("STATE_CONFLICT",
        "this order can no longer be cancelled online; please call the restaurant", 409,
        { current_state: state });
    }
  }
  const config = await withActor(db, effective, (q) => loadConfig(q, effective));
  return transitionOrder(db, effective, input.orderId ?? input.order_id, "cancelled", {
    reason: input.reason ?? "cancelled by request",
    cancelWindowMinutes: pricingConfig(config.public).cancelWindowMinutes,
  });
}

export async function kotList(db, actor) {
  requireRole(actor, ["chef", ...FRONT], "kot_list");
  return withActor(db, actor, async (q) => {
    await releaseDueScheduled(q, actor);
    const rows = await q(
      "SELECT * FROM restaurent.chef_kot_view ORDER BY created_at, order_item_id");
    const byOrder = new Map();
    for (const r of rows) {
      if (!byOrder.has(r.order_id)) {
        byOrder.set(r.order_id, {
          orderId: r.order_id, orderNumber: num(r.order_number),
          orderType: r.order_type, state: r.state,
          scheduledFor: iso(r.scheduled_for), createdAt: iso(r.created_at),
          note: r.order_notes ?? null, kitchenAt: iso(r.kitchen_at),
          offlineNumber: r.offline_number ?? null, alreadyPrinted: r.offline_kot_printed === true, items: [],
        });
      }
      byOrder.get(r.order_id).items.push({
        name: r.item_name_snapshot, variantName: r.variant_name_snapshot,
        // Addon names only — snapshot prices must not reach the kitchen.
        addons: (r.addons_snapshot ?? []).map((a) => ({ name: a.name })),
        qty: r.qty, note: r.notes,
      });
    }
    // What tables ordered, round by round. Here orderId is the id of the
    // ticket, so printing and the kitchen buttons work the same for both.
    const tables = await hooks.tickets(q, actor);
    const orders = [...byOrder.values(), ...tables.orders]
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { orders, cancelled: tables.cancelled, now: new Date().toISOString() };
  });
}

export async function orderKitchenUpdate(db, actor, input = {}) {
  requireRole(actor, ["chef", ...FRONT], "order_kitchen_update");
  const orderId = input.orderId ?? input.order_id;
  const to = input.state ?? input.toState ?? input.to_state;
  if (!["preparing", "ready"].includes(to)) {
    throw new ApiError("VALIDATION_ERROR", "kitchen update state must be preparing or ready");
  }
  const ticket = await withActor(db, actor, (q) => hooks.ticketStep(q, actor, orderId, to));
  if (ticket) return ticket;
  if (actor.role === "chef") {
    return withActor(db, actor, async (q) => {
      const rows = await q("SELECT * FROM restaurent_app.chef_update_order_state($1, $2)", [orderId, to]);
      const stub = { id: orderId, tenant_id: actor.tenantId, branch_id: actor.branchId, customer_id: null };
      await statusHistory(q, actor, stub, to);
      await audit(q, actor, `order.${to}`, "orders", orderId, {});
      return { orderId, state: rows[0].state };
    });
  }
  return transitionOrder(db, actor, orderId, to);
}

export async function orderAssignDelivery(db, actor, input = {}) {
  requireRole(actor, FRONT, "order_assign_delivery");
  const orderId = input.orderId ?? input.order_id;
  const deliveryId = input.deliveryMembershipId ?? input.delivery_membership_id ?? input.deliveryId;
  if (!deliveryId) throw new ApiError("VALIDATION_ERROR", "deliveryMembershipId is required");
  return withActor(db, actor, async (q) => {
    const order = await fetchOrder(q, orderId, { forUpdate: true });
    if (order.order_type !== "delivery") {
      throw new ApiError("VALIDATION_ERROR", "takeaway orders have no delivery assignment");
    }
    // Finding 10: assignment (incl. reassignment after a failed attempt)
    // only while the order is live and not yet out with a rider.
    const ASSIGNABLE = ["accepted", "preparing", "ready", "delivery_failed"];
    if (!ASSIGNABLE.includes(order.state)) {
      throw new ApiError("STATE_CONFLICT",
        `cannot assign delivery while order is ${order.state}`, 409,
        { current_state: order.state });
    }
    const valid = await q("SELECT restaurent_app.validate_delivery_member($1) AS ok", [deliveryId]);
    if (!valid[0].ok) {
      throw new ApiError("VALIDATION_ERROR", "deliveryMembershipId is not an active delivery member of this branch");
    }
    const rows = await q(
      `UPDATE restaurent.orders SET assigned_delivery_membership_id = $2, updated_at = now()
        WHERE id = $1 AND state = $3 RETURNING *`, [orderId, deliveryId, order.state]);
    if (!rows.length) {
      throw new ApiError("STATE_CONFLICT", "order state changed concurrently; retry", 409);
    }
    await audit(q, actor, "order.assign_delivery", "orders", orderId, { deliveryMembershipId: deliveryId });
    return orderSummary(rows[0], await fetchItems(q, orderId));
  });
}

export async function deliveryAssignedList(db, actor) {
  requireRole(actor, ["delivery"], "delivery_assigned_list");
  return withActor(db, actor, async (q) => {
    const rows = await q(
      "SELECT * FROM restaurent.delivery_assigned_view ORDER BY created_at");
    return {
      orders: rows.map((r) => ({
        orderId: r.order_id, orderNumber: num(r.order_number), state: r.state,
        deliveryAddress: r.delivery_address, phoneToCall: r.phone_to_call,
        collectAmountPaise: num(r.collect_amount_paise),
        itemsCount: num(r.items_count), paymentState: r.payment_state,
        scheduledFor: iso(r.scheduled_for), createdAt: iso(r.created_at),
      })),
    };
  });
}

export async function orderDeliveryUpdate(db, actor, input = {}) {
  requireRole(actor, ["delivery", ...FRONT], "order_delivery_update");
  const orderId = input.orderId ?? input.order_id;
  const to = input.state ?? input.toState ?? input.to_state;
  if (!["out_for_delivery", "delivered", "delivery_failed", "returned", "picked_up"].includes(to)) {
    throw new ApiError("VALIDATION_ERROR",
      "delivery update state must be out_for_delivery|delivered|delivery_failed|returned|picked_up");
  }
  if (actor.role === "delivery") {
    if (to === "picked_up") throw new ApiError("FORBIDDEN_SCOPE", "delivery cannot mark picked_up", 403);
    return withActor(db, actor, async (q) => {
      const rows = await q(
        "SELECT * FROM restaurent_app.delivery_update_order_state($1, $2, $3)",
        [orderId, to, input.reason ?? null]);
      const stub = { id: orderId, tenant_id: actor.tenantId, branch_id: actor.branchId, customer_id: null };
      await statusHistory(q, actor, stub, to, input.reason ?? null);
      await audit(q, actor, `order.${to}`, "orders", orderId, { reason: input.reason ?? null });
      return { orderId, state: rows[0].state };
    });
  }
  return transitionOrder(db, actor, orderId, to, { reason: input.reason ?? null });
}

export async function paymentRecord(db, actor, input = {}) {
  requireRole(actor, [...FRONT, "delivery"], "payment_record");
  assertPlainObject(input, "input");
  const orderId = assertUuid(input.orderId ?? input.order_id, "orderId");
  const amount = input.amountPaise ?? input.amount_paise;
  const method = input.method ?? "cash";
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw validationError("amountPaise must be a positive integer (paise)");
  }
  if (!["cash", "upi"].includes(method)) {
    throw validationError(
      "method must be cash or upi (online payment is a later gated phase)");
  }
  const reference = optionalString(input.reference, "reference");
  // Finding 6: recordPaymentInTx locks the order row FOR UPDATE via
  // restaurent_app.record_payment_amount, validates amount <= collect under the lock
  // and applies collect/payment_state + payment row + audit atomically.
  return withActor(db, actor, async (q) => {
    if (actor.role !== "delivery") {
      const order = await fetchOrder(q, orderId);
      if (order.order_type === "dine_in" && !order.billed_at) {
        throw new ApiError("STATE_CONFLICT", "make the bill of this table first", 409);
      }
    }
    const paid = await recordPaymentInTx(q, actor, orderId, { amount, method, reference });
    if (actor.role !== "delivery") await hooks.tablePaid(q, actor, orderId);
    return paid;
  });
}

// -------------------------------------------------------------- menu admin --
// Finding 8: the contract schemas for menu_item_create/update carry NO
// bought-price field (selling price only; bought price lives in the
// owner-only item_cost table via its own path). Accepting it here silently
// diverged from the contract, so it is now REJECTED, not stored/ignored.
function rejectBoughtPrice(input, tool) {
  if (input.boughtPricePaise !== undefined || input.bought_price_paise !== undefined
      || input.boughtPrice !== undefined || input.itemCostPaise !== undefined) {
    throw new ApiError("VALIDATION_ERROR",
      `${tool} does not accept a bought-price field (contract: selling price only)`);
  }
}

export async function menuItemCreate(db, actor, input = {}) {
  requireRole(actor, ["owner"], "menu_item_create");
  rejectBoughtPrice(input, "menu_item_create");
  if (!input.name || !Number.isSafeInteger(input.pricePaise ?? input.price_paise)) {
    throw new ApiError("VALIDATION_ERROR", "name and integer pricePaise are required");
  }
  return withActor(db, actor, async (q) => {
    const id = randomUUID();
    await q(
      `INSERT INTO restaurent.menu_item
         (id, tenant_id, name, description, category, is_veg, price_paise,
          gst_rate_bp, hsn_sac, is_available, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, actor.tenantId, input.name, input.description ?? null, input.category ?? null,
       input.isVeg ?? input.is_veg ?? null, input.pricePaise ?? input.price_paise,
       input.gstRateBp ?? input.gst_rate_bp ?? 500, input.hsnSac ?? input.hsn_sac ?? null,
       input.isAvailable ?? true, input.sortOrder ?? 0],
    );
    for (const sessionName of input.sessions ?? []) {
      const sessions = await q(
        "SELECT id FROM restaurent.menu_session WHERE tenant_id = $1 AND name = $2",
        [actor.tenantId, sessionName]);
      if (sessions.length) {
        await q(
          "INSERT INTO restaurent.menu_item_session (tenant_id, menu_item_id, session_id) VALUES ($1,$2,$3)",
          [actor.tenantId, id, sessions[0].id]);
      }
    }
    for (const variant of input.variants ?? []) {
      await q(
        "INSERT INTO restaurent.menu_variant (tenant_id, menu_item_id, name, price_paise) VALUES ($1,$2,$3,$4)",
        [actor.tenantId, id, variant.name, variant.pricePaise ?? variant.price_paise]);
    }
    for (const addon of input.addons ?? []) {
      await q(
        "INSERT INTO restaurent.menu_addon (tenant_id, menu_item_id, name, price_paise) VALUES ($1,$2,$3,$4)",
        [actor.tenantId, id, addon.name, addon.pricePaise ?? addon.price_paise]);
    }
    await audit(q, actor, "menu_item.create", "menu_item", id, { name: input.name });
    return { itemId: id, name: input.name, pricePaise: input.pricePaise ?? input.price_paise };
  });
}

export async function menuItemUpdate(db, actor, input = {}) {
  requireRole(actor, ["owner"], "menu_item_update");
  rejectBoughtPrice(input, "menu_item_update");
  const itemId = input.itemId ?? input.item_id;
  if (!itemId) throw new ApiError("VALIDATION_ERROR", "itemId is required");
  const variantId = input.variantId ?? input.variant_id ?? null;
  const fields = {
    name: input.name, description: input.description, category: input.category,
    is_veg: input.isVeg ?? input.is_veg, price_paise: input.pricePaise ?? input.price_paise,
    gst_rate_bp: input.gstRateBp ?? input.gst_rate_bp,
    is_available: input.isAvailable ?? input.is_available,
    status: input.status,
  };
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) throw new ApiError("VALIDATION_ERROR", "no updatable fields supplied");
  return withActor(db, actor, async (q) => {
    if (fields.price_paise !== undefined) {
      const sizes = await q(
        "SELECT id FROM restaurent.menu_variant WHERE tenant_id = $1 AND menu_item_id = $2",
        [actor.tenantId, assertUuid(itemId, "itemId")]);
      if (sizes.length) {
        // Customers pay the price of the size, so the item price alone would
        // change nothing. The item shows its lowest size price ("from").
        if (!sizes.some((s) => s.id === variantId)) {
          throw new ApiError("VALIDATION_ERROR",
            "this item has sizes; give the variantId of the size to change");
        }
        await q("UPDATE restaurent.menu_variant SET price_paise = $2 WHERE id = $1",
          [variantId, fields.price_paise]);
        const [{ lowest }] = await q(
          "SELECT min(price_paise) AS lowest FROM restaurent.menu_variant WHERE tenant_id = $1 AND menu_item_id = $2",
          [actor.tenantId, itemId]);
        entries.find(([col]) => col === "price_paise")[1] = num(lowest);
      } else if (variantId !== null) {
        throw new ApiError("VALIDATION_ERROR", "variantId does not belong to this item");
      }
    }
    const sets = entries.map(([col], i) => `${col} = $${i + 2}`).join(", ");
    const rows = await q(
      `UPDATE restaurent.menu_item SET ${sets} WHERE id = $1 AND tenant_id = $${entries.length + 2}
       RETURNING *`,
      [itemId, ...entries.map(([, v]) => v), actor.tenantId],
    );
    if (!rows.length) throw new ApiError("NOT_FOUND", "menu item not found", 404);
    await audit(q, actor, "menu_item.update", "menu_item", itemId,
      { fields: entries.map(([col]) => col), ...(variantId && { variantId }) });
    const item = rows[0];
    return {
      itemId: item.id, name: item.name, pricePaise: num(item.price_paise),
      isAvailable: item.is_available, status: item.status,
    };
  });
}

export async function menuItemAvailabilitySet(db, actor, input = {}) {
  requireRole(actor, ["owner", "chef"], "menu_item_availability_set");
  const itemId = input.itemId ?? input.item_id;
  const isAvailable = input.isAvailable ?? input.is_available ?? input.available;
  if (!itemId || typeof isAvailable !== "boolean") {
    throw new ApiError("VALIDATION_ERROR", "itemId and boolean isAvailable are required");
  }
  return withActor(db, actor, async (q) => {
    if (actor.role === "chef") {
      await q("SELECT * FROM restaurent_app.chef_set_item_availability($1, $2)", [itemId, isAvailable]);
    } else {
      const rows = await q(
        "UPDATE restaurent.menu_item SET is_available = $2 WHERE id = $1 RETURNING id",
        [itemId, isAvailable]);
      if (!rows.length) throw new ApiError("NOT_FOUND", "menu item not found", 404);
    }
    await audit(q, actor, "menu_item.availability", "menu_item", itemId, { isAvailable });
    return { itemId, isAvailable };
  });
}

// ----------------------------------------------------------------- reports --
export async function dailySales(db, actor, input = {}) {
  // Owner only: sales totals are Class A. Staff are refused before any read.
  requireRole(actor, ["owner"], "daily_sales");
  const date = input.date ?? input.business_date ?? input.businessDate ?? null;
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    throw new ApiError("VALIDATION_ERROR", "date must be YYYY-MM-DD");
  }
  return withActor(db, actor, async (q) => {
    // The business day is midnight to midnight in the restaurant's timezone.
    const tz = businessTimezone((await loadConfig(q, actor)).public);
    const [{ day }] = await q(
      "SELECT coalesce($1::date, (now() AT TIME ZONE $2)::date)::text AS day", [date, tz]);
    const orders = await q(
      `SELECT state, count(*)::int AS orders, coalesce(sum(total_paise),0) AS gross_paise
         FROM restaurent.orders
        WHERE tenant_id = $1 AND created_at >= ($2::date::timestamp AT TIME ZONE $3)
          AND created_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
        GROUP BY state ORDER BY state`,
      [actor.tenantId, day, tz],
    );
    const payments = await q(
      `SELECT method, count(*)::int AS payments, coalesce(sum(amount_paise),0) AS collected_paise
         FROM restaurent.payment
        WHERE tenant_id = $1 AND created_at >= ($2::date::timestamp AT TIME ZONE $3)
          AND created_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
          AND state IN ('paid','partially_paid')
        GROUP BY method ORDER BY method`,
      [actor.tenantId, day, tz],
    );
    const items = await q(
      `SELECT i.item_name_snapshot AS name, sum(i.qty)::int AS qty
         FROM restaurent.order_item i JOIN restaurent.orders o ON o.id = i.order_id
        WHERE o.tenant_id = $1 AND o.created_at >= ($2::date::timestamp AT TIME ZONE $3)
          AND o.created_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
          AND o.state NOT IN ('cancelled','rejected','void')
        GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5`,
      [actor.tenantId, day, tz]);
    // Refunds count on the day the money went back.
    const [{ refunded }] = await q(
      `SELECT coalesce(sum(p.amount_paise),0) AS refunded FROM restaurent.refund_part p
         JOIN restaurent.refund r ON r.id = p.refund_id
        WHERE r.tenant_id = $1 AND p.state = 'done'
          AND p.settled_at >= ($2::date::timestamp AT TIME ZONE $3)
          AND p.settled_at < (($2::date + 1)::timestamp AT TIME ZONE $3)`, [actor.tenantId, day, tz]);
    const live = orders.filter((o) => !["cancelled", "rejected", "void"].includes(o.state));
    return {
      date: day,
      orderCount: live.reduce((a, o) => a + o.orders, 0),
      grossPaise: live.reduce((a, o) => a + num(o.gross_paise), 0),
      byState: orders.map((o) => ({ state: o.state, orders: o.orders, grossPaise: num(o.gross_paise) })),
      collectedPaise: payments.reduce((a, p) => a + num(p.collected_paise), 0),
      refundedPaise: num(refunded),
      byMethod: payments.map((p) => ({
        method: p.method, payments: p.payments, collectedPaise: num(p.collected_paise),
      })),
      topItems: items,
    };
  });
}

// Retry code generation on lookup_prefix collision. `insert(code)` must
// use ON CONFLICT (lookup_prefix) DO NOTHING and return inserted rows
// (empty = collision). Exported for the collision regression test.
export async function withCodePrefixRetry(insert, attempts = 10) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const code = generateCode();
    const rows = await insert(code);
    if (rows.length) return { code, rows };
  }
  throw new ApiError("STATE_CONFLICT", "could not allocate a unique code; retry", 409);
}

export async function createStaffInvite(db, actor, input = {}) {
  requireRole(actor, ["owner", "manager"], "create_staff_invite");
  const role = input.role;
  if (!["manager", "cashier", "chef", "delivery"].includes(role)) {
    throw new ApiError("VALIDATION_ERROR", "invite role must be manager|cashier|chef|delivery (never owner)");
  }
  const phoneE164 = normalizePhone(input.phone);
  const effective = await ensureBranch(db, actor);
  return withActor(db, effective, async (q) => {
    // Finding 9: lookup_prefix is globally UNIQUE (4 chars of a 30-symbol
    // alphabet); a generated prefix can collide with an existing code.
    // ON CONFLICT DO NOTHING + regenerate retries inside the same
    // transaction (a raised unique-violation would abort it).
    const { code, rows } = await withCodePrefixRetry(async (candidate) => q(
      `INSERT INTO restaurent.activation_code
           (tenant_id, branch_id, code_type, lookup_prefix, code_hmac, invite_role,
            invited_phone_e164, expires_at, issued_by)
         VALUES ($1,$2,'staff_invite',$3,$4,$5,$6, now() + interval '7 days', $7)
         ON CONFLICT (lookup_prefix) DO NOTHING
         RETURNING id, expires_at`,
        [effective.tenantId, effective.branchId, codePrefix(candidate), codeHmac(candidate),
         role, phoneE164, effective.actorId],
      ));
    await audit(q, effective, "staff_invite.create", "activation_code", rows[0].id,
      { role, phone: phoneE164 });
    // Plaintext code returned exactly once, to the inviting owner/manager.
    return {
      inviteId: rows[0].id, code: formatCode(code), role, phone: phoneE164,
      branchId: effective.branchId, expiresAt: iso(rows[0].expires_at),
    };
  });
}

// ------------------------------------------------- owner settings + staff --
const paiseField = (key) => ({ key, ok: (v) => Number.isSafeInteger(v) && v >= 0 });
const minutesField = (key, max) => ({ key, ok: (v) => Number.isInteger(v) && v >= 0 && v <= max });
const boolField = (key) => ({ key, ok: (v) => typeof v === "boolean" });
const listField = (key, itemOk, { min = 0, max = 200 } = {}) => ({
  key,
  ok: (v) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(itemOk),
});
// null removes the setting.
const orNull = (key, ok) => ({ key, ok: (v) => v === null || (typeof v === "string" && ok(v)) });
const textField = (key, max) => orNull(key, (v) => v.trim() !== "" && v.length <= max);
const isWebUrl = (v) => v.length <= 500 && URL.canParse(v) && new URL(v).protocol === "https:";
// Everything the owner can change here, and where it lives in
// public_config. Anything else is refused, so a typo cannot be saved.
const CONFIG_FIELDS = {
  orderTypes: listField("order_types", (v) => ["delivery", "takeaway"].includes(v), { min: 1 }),
  paymentMethods: listField("payment_methods",
    (v) => ["cash_on_delivery", "upi_on_delivery", "pay_at_counter"].includes(v), { min: 1 }),
  minimumOrderPaise: paiseField("minimum_order_paise"),
  cancelWindowMinutes: minutesField("cancel_window_minutes", 1440),
  prepMinutes: minutesField("prep_minutes", 1440),
  scheduledReleaseLeadMinutes: minutesField("scheduled_release_lead_minutes", 1440),
  enforceSessionHours: boolField("enforce_session_hours"),
  phone: orNull("phone", (v) => /^\+[1-9][0-9]{7,14}$/.test(v)),
};
// Words and pictures of the public website (apps/web/site.mjs). A picture is
// an https address or a file served by the web shop itself.
const isPhone = (v) => /^\+[1-9][0-9]{7,14}$/.test(v);
const isPhoto = (v) => isWebUrl(v) || /^\/photos\/[\w.-]+$/.test(v);
const isDish = (d) => isPlainObject(d) && typeof d.name === "string" && d.name.trim() !== ""
  && Object.entries(d).every(([k, v]) => typeof v === "string" && v.length <= (k === "photo_url" ? 500 : 80)
    && (k === "photo_url" ? isPhoto(v) : ["name", "name_te"].includes(k)));
const WEBSITE_FIELDS = {
  nameTe: textField("name_te", 120),
  morePhones: listField("more_phones", (v) => typeof v === "string" && isPhone(v), { max: 5 }),
  dishes: listField("dishes", isDish, { max: 40 }),
  tagline: textField("tagline", 120), taglineTe: textField("tagline_te", 120),
  story: textField("story", 3000), storyTe: textField("story_te", 3000),
  address: textField("address", 300), addressTe: textField("address_te", 300),
  mapUrl: orNull("map_url", (v) => isWebUrl(v)),
  heroPhotoUrl: orNull("hero_photo_url", (v) => isPhoto(v)),
  storyPhotoUrl: orNull("story_photo_url", (v) => isPhoto(v)),
};
const DELIVERY_FIELDS = {
  flatChargePaise: paiseField("flat_charge_paise"),
  freeAbovePaise: { key: "free_above_paise", ok: (v) => v === null || paiseField("").ok(v) },
  servicePincodes: listField("service_pincodes", (v) => /^[1-9][0-9]{5}$/.test(v)),
  serviceAreas: listField("service_areas",
    (v) => typeof v === "string" && v.trim() !== "" && v.length <= 80),
};
const GST_FIELDS = { enabled: boolField("enabled") };
// Modules that exist today. PA Connector is plan-gated and set up by us.
const MODULE_FIELDS = Object.fromEntries(
  ["web_ordering", "manual_orders", "scheduled_orders", "chat_ordering", "voice_ordering", "website",
    // Phase 3, off until switched on.
    "inventory", "employee", "table_reservations", "online_payment", "offline_orders",
    // Add-ons (docs/add-ons.md), off until switched on.
    "dine_in", "discounts", "upi_qr", "day_close", "kitchen_display", "pause_orders",
    "menu_import", "menu_choices", "price_rules", "coupons", "loyalty",
  ].map((m) => [m, boolField(m)]));
const wholeField = (key, min, max) => ({ key, ok: (v) => Number.isInteger(v) && v >= min && v <= max });
// Read by bookingRules() in reservations.mjs.
const RESERVATION_FIELDS = {
  durationMinutes: wholeField("duration_minutes", 15, 600), maxParty: wholeField("max_party", 1, 100),
  daysAhead: wholeField("days_ahead", 1, 90), leadMinutes: wholeField("lead_minutes", 0, 2880),
  graceMinutes: wholeField("grace_minutes", 0, 240), autoConfirm: boolField("auto_confirm"),
};

// Settings of the add-ons. Read by discountLimit() and loyaltyRules() in
// pricing-addons.mjs, by dine-in.mjs, and by the staff app.
const ADDON_FIELDS = {
  discounts: { managerMaxPercent: wholeField("manager_max_percent", 0, 100),
    cashierMaxPercent: wholeField("cashier_max_percent", 0, 100) },
  loyalty: { pointsPer100: wholeField("points_per_100", 0, 1000), pointPaise: wholeField("point_paise", 1, 10000),
    minPoints: wholeField("min_points", 1, 100000), maxPercent: wholeField("max_percent", 1, 100) },
  upi: { id: orNull("id", (v) => /^[\w.-]{2,100}@[A-Za-z][A-Za-z0-9.-]{1,63}$/.test(v)), payeeName: textField("payee_name", 60) },
  kitchen: { warnMinutes: wholeField("warn_minutes", 1, 240), lateMinutes: wholeField("late_minutes", 1, 240),
    sound: boolField("sound") },
  dineIn: { guestOrders: boolField("guest_orders"),
    // Plain http only for a test on the restaurant's own network.
    shopUrl: orNull("shop_url", (v) => isWebUrl(v)
      || /^http:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})(:\d{1,5})?\/?$/.test(v)) },
};

// The 9 chat agents. The orchestrator is the router and has no switch.
const AGENT_FIELDS = Object.fromEntries(
  ["order", "support", "owner", "kitchen", "delivery", "reports", "inventory", "employee"]
    .map((a) => [a, boolField(a)]));

function pickConfig(fields, input, label) {
  const out = {};
  for (const [name, value] of Object.entries(assertPlainObject(input, label))) {
    const field = Object.hasOwn(fields, name) ? fields[name] : null;
    if (!field) throw validationError(`${label}.${name} cannot be changed here`);
    if (!field.ok(value)) throw validationError(`${label}.${name} is not valid`);
    out[field.key] = value;
  }
  return out;
}

async function compositionBranch(q, actor) {
  const rows = await q(
    `SELECT branch_id FROM restaurent.branch_tax_profile
      WHERE tenant_id = $1 AND scheme = 'composition' LIMIT 1`, [actor.tenantId]);
  return rows.length > 0;
}

export async function configUpdate(db, actor, input = {}) {
  requireRole(actor, ["owner"], "config_update");
  const { modules, agents, delivery, gst, website, reservations, ...others } = assertPlainObject(input.changes, "changes");
  const rest = Object.fromEntries(Object.entries(others).filter(([k]) => !Object.hasOwn(ADDON_FIELDS, k)));
  const addOns = Object.fromEntries(Object.entries(ADDON_FIELDS).filter(([k]) => others[k] !== undefined)
    .map(([k, fields]) => [k === "dineIn" ? "dine_in" : k, pickConfig(fields, others[k], k)]));
  const patch = pickConfig(CONFIG_FIELDS, rest, "changes");
  const nested = {
    ...(modules === undefined ? {} : { modules: pickConfig(MODULE_FIELDS, modules, "modules") }),
    ...(agents === undefined ? {} : { agents: pickConfig(AGENT_FIELDS, agents, "agents") }),
    ...(delivery === undefined ? {} : { delivery: pickConfig(DELIVERY_FIELDS, delivery, "delivery") }),
    ...(gst === undefined ? {} : { gst: pickConfig(GST_FIELDS, gst, "gst") }),
    ...(reservations === undefined ? {}
      : { reservations: pickConfig(RESERVATION_FIELDS, reservations, "reservations") }),
    ...(website === undefined ? {} : { website: pickConfig(WEBSITE_FIELDS, website, "website") }),
    ...addOns,
  };
  if (!Object.keys(patch).length && !Object.values(nested).some((v) => Object.keys(v).length)) {
    throw validationError("changes is empty");
  }
  if (!Number.isInteger(input.expectedVersion)) {
    throw validationError("expectedVersion is required (configVersion from get_tenant_config)");
  }
  return withActor(db, actor, async (q) => {
    const [row] = await q(
      "SELECT config_version, public_config FROM restaurent.tenant_config WHERE tenant_id = $1 FOR UPDATE",
      [actor.tenantId]);
    if (!row) throw new ApiError("NOT_FOUND", "tenant config not found", 404);
    if (row.config_version !== input.expectedVersion) {
      throw new ApiError("STATE_CONFLICT",
        "settings were changed on another device; reload and try again", 409);
    }
    const before = row.public_config;
    const next = { ...before, ...patch };
    for (const [key, value] of Object.entries(nested)) {
      next[key] = { ...(isPlainObject(before[key]) ? before[key] : {}), ...value };
      // A switch stored as { enabled, ... } keeps its other settings.
      if (key === "modules") {
        for (const [m, on] of Object.entries(value)) {
          if (isPlainObject(before.modules?.[m])) next.modules[m] = { ...before.modules[m], enabled: on };
        }
      }
    }
    if (nested.gst?.enabled === true && await compositionBranch(q, actor)) {
      throw validationError("a composition-scheme branch cannot charge GST");
    }
    // Else a bill that is still open could no longer be made or paid.
    if (nested.modules?.dine_in === false && moduleOn(before, "dine_in")
        && (await q("SELECT 1 FROM restaurent.orders WHERE tenant_id = $1 AND order_type = 'dine_in' AND state = 'accepted' LIMIT 1",
          [actor.tenantId])).length) {
      throw new ApiError("STATE_CONFLICT", "finish the open bills of all tables first", 409);
    }
    const [saved] = await q(
      `UPDATE restaurent.tenant_config
          SET public_config = $2::jsonb, config_version = config_version + 1, updated_at = now()
        WHERE tenant_id = $1 RETURNING config_version, public_config`,
      [actor.tenantId, JSON.stringify(next)]);
    const changedKeys = [...Object.keys(patch), ...Object.keys(nested)];
    const only = (config) => Object.fromEntries(changedKeys.map((k) => [k, config[k] ?? null]));
    await audit(q, actor, "config.update", "tenant_config", actor.tenantId,
      { before: only(before), after: only(next) });
    return { configVersion: saved.config_version, public: saved.public_config };
  });
}

const taxProfile = (r) => ({
  branchId: r.branch_id, branchName: r.branch_name, legalName: r.legal_name ?? null,
  address: r.address ?? null, gstin: r.gstin ?? null, scheme: r.scheme ?? null,
  invoicePrefix: r.invoice_prefix ?? null,
});

export async function branchTaxList(db, actor) {
  requireRole(actor, ["owner"], "branch_tax_list");
  return withActor(db, actor, async (q) => ({
    branches: (await q(
      `SELECT b.id AS branch_id, b.name AS branch_name, p.legal_name, p.address,
              p.gstin, p.scheme, p.invoice_prefix
         FROM restaurent.branch b
         LEFT JOIN restaurent.branch_tax_profile p
           ON p.tenant_id = b.tenant_id AND p.branch_id = b.id
        WHERE b.tenant_id = $1 ORDER BY b.created_at`, [actor.tenantId])).map(taxProfile),
  }));
}

export async function branchTaxSet(db, actor, input = {}) {
  requireRole(actor, ["owner"], "branch_tax_set");
  const branchId = assertUuid(input.branchId, "branchId");
  const legalName = optionalString(input.legalName, "legalName", { max: 200 });
  const address = optionalString(input.address, "address");
  if (!legalName || !address) throw validationError("legalName and address are required");
  const gstin = String(input.gstin ?? "").trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
    throw validationError("gstin must be a 15-character GSTIN");
  }
  const scheme = input.scheme ?? "regular";
  if (!["regular", "composition"].includes(scheme)) {
    throw validationError("scheme must be regular or composition");
  }
  const invoicePrefix = String(input.invoicePrefix ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{1,3}$/.test(invoicePrefix)) {
    throw validationError("invoicePrefix must be 1 to 3 letters or digits");
  }
  return withActor(db, actor, async (q) => {
    const [branch] = await q(
      "SELECT name FROM restaurent.branch WHERE tenant_id = $1 AND id = $2", [actor.tenantId, branchId]);
    if (!branch) throw new ApiError("NOT_FOUND", "branch not found", 404);
    const config = await loadConfig(q, actor);
    if (scheme === "composition" && config.public.gst?.enabled !== false) {
      throw validationError("switch GST off before choosing the composition scheme");
    }
    const taken = await q(
      `SELECT 1 FROM restaurent.branch_tax_profile
        WHERE tenant_id = $1 AND invoice_prefix = $2 AND branch_id <> $3`,
      [actor.tenantId, invoicePrefix, branchId]);
    if (taken.length) throw validationError("another branch already uses this invoice prefix");
    const [row] = await q(
      `INSERT INTO restaurent.branch_tax_profile
         (tenant_id, branch_id, legal_name, address, gstin, scheme, invoice_prefix)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, branch_id) DO UPDATE SET
         legal_name = EXCLUDED.legal_name, address = EXCLUDED.address,
         gstin = EXCLUDED.gstin, scheme = EXCLUDED.scheme,
         invoice_prefix = EXCLUDED.invoice_prefix, updated_at = now()
       RETURNING *`,
      [actor.tenantId, branchId, legalName, address, gstin, scheme, invoicePrefix]);
    await audit(q, actor, "branch_tax.set", "branch", branchId, { gstin, scheme, invoicePrefix });
    return taxProfile({ ...row, branch_name: branch.name });
  });
}

const staffRow = (r) => ({
  membershipId: r.id, displayName: r.display_name, phone: r.phone_e164,
  role: r.role, status: r.status, branchId: r.branch_id, email: r.email ?? null,
});

export async function staffList(db, actor) {
  requireRole(actor, ["owner", "manager"], "staff_list");
  return withActor(db, actor, async (q) => ({
    staff: (await q(
      `SELECT * FROM restaurent.membership
        WHERE tenant_id = $1 AND ($2::uuid IS NULL OR branch_id = $2)
        ORDER BY role, display_name NULLS LAST, created_at`,
      [actor.tenantId, actor.branchId])).map(staffRow),
  }));
}

export async function staffUpdate(db, actor, input = {}) {
  requireRole(actor, ["owner"], "staff_update");
  const id = assertUuid(input.membershipId, "membershipId");
  const status = input.status ?? null;
  if (status !== null && !["active", "suspended"].includes(status)) {
    throw validationError("status must be active or suspended");
  }
  const displayName = optionalString(input.displayName, "displayName", { max: 80 });
  const email = input.email == null ? null : normalizeEmail(input.email);
  if (status === null && displayName === null && email === null) throw validationError("nothing to change");
  return withActor(db, actor, async (q) => {
    const [current] = await q(
      "SELECT * FROM restaurent.membership WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [actor.tenantId, id]);
    if (!current) throw new ApiError("NOT_FOUND", "staff member not found", 404);
    if (status !== null && current.role === "owner") {
      throw new ApiError("FORBIDDEN_SCOPE", "an owner cannot be suspended here", 403);
    }
    if (status !== null && !["active", "suspended"].includes(current.status)) {
      throw new ApiError("STATE_CONFLICT", `staff member is ${current.status}`, 409);
    }
    const [row] = await q(
      `UPDATE restaurent.membership SET status = coalesce($3, status),
              display_name = coalesce($4, display_name), email = coalesce($5, email)
        WHERE tenant_id = $1 AND id = $2 RETURNING *`,
      [actor.tenantId, id, status, displayName, email]);
    await audit(q, actor, "staff.update", "membership", id,
      { from: current.status, to: row.status, renamed: displayName !== null,
        emailChanged: email !== null && email !== current.email });
    return staffRow(row);
  });
}

export async function deliveryStaffList(db, actor) {
  requireRole(actor, FRONT, "delivery_staff_list");
  return withActor(db, actor, async (q) => ({
    staff: (await q("SELECT * FROM restaurent_app.list_delivery_members()")).map((r) => ({
      membershipId: r.membership_id, branchId: r.branch_id,
      displayName: r.display_name, phoneLast4: r.phone_last4,
    })),
  }));
}

export async function auditList(db, actor, input = {}) {
  requireRole(actor, ["owner"], "audit_list");
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw validationError("limit must be 1..100");
  }
  const entityId = input.entityId ? assertUuid(input.entityId, "entityId") : null;
  const action = optionalString(input.action, "action", { max: 60 });
  // Cursor = "<created_at>|<id>" of the last row already shown.
  const [beforeAt, beforeId] = String(input.cursor ?? "|").split("|");
  if (input.cursor && (Number.isNaN(Date.parse(beforeAt)) || !UUID_RE.test(beforeId ?? ""))) {
    throw validationError("cursor is not valid");
  }
  return withActor(db, actor, async (q) => {
    const rows = await q(
      `SELECT a.*, a.created_at::text AS cursor_at, m.display_name, m.phone_e164
         FROM restaurent.audit_log a
         LEFT JOIN restaurent.membership m ON m.id = a.actor_id AND m.tenant_id = a.tenant_id
        WHERE a.tenant_id = $1
          AND ($2::uuid IS NULL OR a.entity_id = $2)
          AND ($3::text IS NULL OR a.action = $3)
          AND ($4::timestamptz IS NULL OR (a.created_at, a.id) < ($4::timestamptz, $5::uuid))
        ORDER BY a.created_at DESC, a.id DESC LIMIT $6`,
      [actor.tenantId, entityId, action, beforeAt || null, beforeId || null, limit + 1]);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      entries: page.map((a) => ({
        id: a.id, at: iso(a.created_at), action: a.action,
        entityType: a.entity_type, entityId: a.entity_id,
        actorRole: a.actor_role, actorName: a.display_name ?? a.phone_e164 ?? null,
        branchId: a.branch_id, detail: a.detail,
      })),
      nextCursor: rows.length > limit ? `${last.cursor_at}|${last.id}` : null,
    };
  });
}

// ---------------------------------------------------------------- dispatch --
const GUEST_TOOLS = new Set([
  "get_tenant_config", "menu_browse", "cart_quote", "get_available_slots",
  "redeem_activation_code",
]);

export const TOOLS = {
  get_tenant_config: getTenantConfig,
  get_tenant_config_owner: getTenantConfig,
  menu_browse: menuBrowse,
  cart_quote: cartQuote,
  get_available_slots: getAvailableSlots,
  order_place: orderPlace,
  order_manual_create: orderManualCreate,
  order_status: orderStatus,
  order_queue: orderQueue,
  order_accept: orderAccept,
  order_reject: orderReject,
  kot_list: kotList,
  order_kitchen_update: orderKitchenUpdate,
  order_assign_delivery: orderAssignDelivery,
  delivery_assigned_list: deliveryAssignedList,
  order_delivery_update: orderDeliveryUpdate,
  payment_record: paymentRecord,
  order_cancel_request: orderCancelRequest,
  menu_item_create: menuItemCreate,
  menu_item_update: menuItemUpdate,
  menu_item_availability_set: menuItemAvailabilitySet,
  daily_sales: dailySales,
  create_staff_invite: createStaffInvite,
  staff_list: staffList,
  staff_update: staffUpdate,
  delivery_staff_list: deliveryStaffList,
  config_update: configUpdate,
  branch_tax_list: branchTaxList,
  branch_tax_set: branchTaxSet,
  audit_list: auditList,
  redeem_activation_code: (db, _actor, input) => redeemActivationCode(db, input),
};

// Chat tools register themselves here (chat.mjs), which keeps this file free
// of an import cycle. The gate decides what a chat may do and holds back every
// change until the person has agreed to it.
let chatGate = null;
export function registerChat(tools, gate) {
  Object.assign(TOOLS, tools);
  chatGate = gate;
}
// The Phase 3 modules (inventory.mjs and the others) do the same.
export function registerTools(tools, { guest = [] } = {}) {
  Object.assign(TOOLS, tools);
  for (const name of guest) GUEST_TOOLS.add(name);
}

export async function dispatchTool(db, actor, toolName, input = {}) {
  const fn = TOOLS[toolName];
  if (!fn) throw new ApiError("NOT_FOUND", `unknown tool: ${toolName}`, 404);
  if (!actor && !GUEST_TOOLS.has(toolName)) {
    throw new ApiError("UNAUTHENTICATED", `${toolName} requires a bearer token`, 401);
  }
  if (input === undefined || input === null) input = {};
  assertPlainObject(input, "input");
  // A token lives 12 hours; a suspended staff member loses access now.
  if (actor && STAFF.includes(actor.role)) {
    const [{ active }] = await withActor(db, actor,
      (q) => q("SELECT restaurent_app.actor_is_active() AS active"));
    if (!active) {
      throw new ApiError("UNAUTHENTICATED", "your staff access has been switched off", 401);
    }
  }
  // Internal-only fields (_paCustomer, _manual, _paymentCollected,
  // _minimumOrderPaiseOverride, ...) are set by server-side callers
  // (PA connector, manual wrapper), never by tool clients.
  const clean = Object.fromEntries(
    Object.entries(input).filter(([k]) => !k.startsWith("_")));
  if (actor?.chat) return chatGate(db, actor, toolName, clean);
  return fn(db, actor, clean);
}
