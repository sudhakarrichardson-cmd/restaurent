// Auth primitives for core-mcp: signed bearer tokens (HMAC), OTP codes,
// 16-char activation/invite codes, device credentials.
//
// Secrets come from env. Dev defaults (and every other dev-auth
// affordance: devOtp, demo seed, wildcard CORS) are available ONLY on
// explicit opt-in ALLOW_DEV_AUTH=1 — never merely because NODE_ENV is
// unset/not-production (fail-closed: a misconfigured deploy that forgets
// NODE_ENV must not silently accept dev secrets). Local demo scripts
// (npm run dev:core / demo:seed / test) set ALLOW_DEV_AUTH=1 explicitly.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export class ApiError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const isProduction = () => process.env.NODE_ENV === "production";

/** Explicit dev-auth opt-in. The ONLY gate for dev defaults/devOtp/seed/CORS. */
export const allowDevAuth = () => process.env.ALLOW_DEV_AUTH === "1";

function secret(envName, devDefault) {
  const value = process.env[envName];
  if (value) return value;
  if (allowDevAuth()) return devDefault;
  throw new ApiError(
    "INTERNAL",
    `${envName} must be set (dev default requires explicit ALLOW_DEV_AUTH=1, local demo only)`,
    500,
  );
}

export const tokenSecret = () => secret("CORE_TOKEN_SECRET", "dev-only-token-secret-change-me");
export const codePepper = () => secret("ACTIVATION_CODE_PEPPER", "dev-only-code-pepper-change-me");

export function hmacHex(key, message) {
  return createHmac("sha256", key).update(String(message)).digest("hex");
}

export function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// ------------------------------------------------------------------ phone --
// Accept +91XXXXXXXXXX, 91XXXXXXXXXX, or bare 10-digit Indian mobile.
// Stored/compared only as E.164.
export function normalizePhone(input) {
  const raw = String(input ?? "").replace(/[\s()-]/g, "");
  let digits = raw.startsWith("+") ? raw.slice(1) : raw;
  if (!/^\d+$/.test(digits)) {
    throw new ApiError("VALIDATION_ERROR", `invalid phone number: ${input}`);
  }
  if (digits.length === 10) digits = `91${digits}`;
  const e164 = `+${digits}`;
  if (!/^\+[1-9][0-9]{7,14}$/.test(e164)) {
    throw new ApiError("VALIDATION_ERROR", `invalid phone number: ${input}`);
  }
  return e164;
}

// ------------------------------------------------------------------ token --
// Compact signed token: base64url(payload).base64url(HMAC). Payload carries
// tenant/branch/actor/role resolved server-side at OTP verify / activation
// redeem — clients can never assert their own tenant or role.
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

export function signToken(claims, ttlSeconds = TOKEN_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { ...claims, iat: now, exp: now + ttlSeconds };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", tokenSecret()).update(body).digest("base64url");
  return { token: `${body}.${sig}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

export function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) {
    throw new ApiError("UNAUTHENTICATED", "missing or malformed bearer token", 401);
  }
  const [body, sig] = token.split(".");
  const expected = createHmac("sha256", tokenSecret()).update(body).digest("base64url");
  const a = Buffer.from(sig ?? "");
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ApiError("UNAUTHENTICATED", "invalid bearer token", 401);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new ApiError("UNAUTHENTICATED", "invalid bearer token payload", 401);
  }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
    throw new ApiError("UNAUTHENTICATED", "bearer token expired", 401);
  }
  return payload;
}

// -------------------------------------------------------------------- OTP --
export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
// otp/request rate limit: max challenges issued per tenant+phone+purpose
// in the window (counted from otp_challenge rows, incl. consumed ones).
export const OTP_REQUEST_LIMIT = 5;
export const OTP_REQUEST_WINDOW_MINUTES = 15;

export function generateOtp() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function otpHmac(tenantId, phoneE164, code) {
  return hmacHex(codePepper(), `otp:${tenantId}:${phoneE164}:${code}`);
}

// ------------------------------------------------------- activation codes --
// 16 characters, 30-symbol no-lookalike alphabet (excludes 0/O, 1/I/L, U —
// matches the lookup_prefix CHECK in migration 0001). First 4 chars are the
// plaintext lookup prefix; the full code is stored only as HMAC(pepper).
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 16;

export function generateCode() {
  const bytes = randomBytes(CODE_LENGTH);
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

export function normalizeCode(input) {
  const code = String(input ?? "").toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== CODE_LENGTH || ![...code].every((c) => CODE_ALPHABET.includes(c))) {
    throw new ApiError("ACTIVATION_CODE_INVALID", "activation code must be 16 characters", 400);
  }
  return code;
}

export const codePrefix = (code) => code.slice(0, 4);
export const codeHmac = (code) => hmacHex(codePepper(), `code:${code}`);
export const formatCode = (code) => code.replace(/(.{4})(?=.)/g, "$1-");

// -------------------------------------------------------- device credential --
export function generateDeviceCredential() {
  return randomBytes(32).toString("base64url");
}

export const deviceCredentialHmac = (credential) =>
  hmacHex(codePepper(), `device:${credential}`);
