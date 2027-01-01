// What the Phase 3 modules (stock, staff, tables, payments, offline, reports)
// share.
import { randomUUID } from "node:crypto";
import { ApiError } from "./auth.mjs";
import {
  assertPlainObject, assertUuid, businessTimezone, ensureBranch, loadConfig, moduleOn,
  optionalString, requireRole, validationError, withActor,
} from "./tools.mjs";

/** A list of names: any of them will do. */
export function requireModule(publicConfig, name) {
  const names = [name].flat();
  if (!names.some((n) => moduleOn(publicConfig, n))) {
    throw new ApiError("MODULE_DISABLED",
      `${names[0].replaceAll("_", " ")} is switched off for this restaurant`, 403);
  }
}

/** Role check, branch, module switch, then one transaction. */
export async function inModule(db, actor, { roles, tool, module, input = {} }, fn) {
  requireRole(actor, roles, tool);
  assertPlainObject(input, "input");
  const effective = await ensureBranch(db, actor, input);
  return withActor(db, effective, async (q) => {
    const { public: config } = await loadConfig(q, effective);
    requireModule(config, module);
    return fn(q, effective, config);
  });
}

/** A stock quantity: more than 0 (or 0 where allowed), at most 3 decimals. */
export function quantity(value, field, { zero = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000
      || (value === 0 && !zero) || Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-6) {
    throw validationError(`${field} must be a number ${zero ? "from 0" : "above 0"}, with at most 3 decimals`);
  }
  return Math.round(value * 1000) / 1000;
}

export function paise(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw validationError(`${field} must be a whole number of paise`);
  }
  return value;
}

export function requiredText(value, field, max) {
  const out = optionalString(value, field, { max });
  if (!out) throw validationError(`${field} is required`);
  return out;
}

export const optionalUuid = (value, field) =>
  (value === undefined || value === null || value === "" ? null : assertUuid(value, field));

/** The caller's key for "the same tap again", or a new one. */
export function idempotencyKey(input) {
  const key = input.idempotencyKey ?? null;
  if (key === null) return randomUUID();
  if (typeof key !== "string" || !/^[\w:.-]{8,100}$/.test(key)) {
    throw validationError("idempotencyKey must be 8..100 letters, digits, - or _");
  }
  return key;
}

export function timestamp(value, field) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(ms) || !/T.*(Z|[+-]\d\d:?\d\d)$/.test(value)) {
    throw validationError(`${field} must be a date and time with its time zone`);
  }
  return new Date(ms);
}

export function day(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw validationError(`${field} must be a date like 2027-01-31`);
  }
  return value;
}

/**
 * A range of business days in the restaurant's own time zone. Default: today.
 * Use as: col >= ($n::date::timestamp AT TIME ZONE tz) AND col < (($m::date + 1)::timestamp AT TIME ZONE tz)
 */
export async function dayRange(q, config, input, { maxDays = 92 } = {}) {
  const tz = businessTimezone(config);
  const [{ today }] = await q("SELECT (now() AT TIME ZONE $1)::date::text AS today", [tz]);
  const from = input.from ? day(input.from, "from") : input.to ? day(input.to, "to") : today;
  const to = input.to ? day(input.to, "to") : input.from && input.from > today ? input.from : today;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  if (days < 1) throw validationError("from must not be after to");
  if (days > maxDays) throw validationError(`choose at most ${maxDays} days`);
  return { tz, today, from, to };
}
