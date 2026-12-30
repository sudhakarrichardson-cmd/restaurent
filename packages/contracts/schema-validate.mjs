// Minimal JSON Schema (draft 2020-12 subset) validator — Phase 0, no deps.
// Purpose: contract tests in this package without adding ajv. It is NOT a
// full JSON Schema implementation and must not be the production validator.
//
// Supported: $ref (sibling file + #/$defs/... pointer, and internal
// pointers), type (incl. integer), const, enum, required, properties,
// additionalProperties (false or schema), items, minItems/maxItems,
// minLength/maxLength, pattern, minimum/maximum, exclusiveMinimum/
// exclusiveMaximum (numeric form), anyOf, oneOf, allOf, format: date-time
// (shape check only).
// NOT supported: if/then/else, dependencies, contains, propertyNames,
// patternProperties, unevaluatedProperties, $dynamicRef, format assertions
// beyond date-time shape, default application (defaults are documentation).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), 'schemas');
const cache = new Map();

export function loadSchema(fileName) {
  if (!cache.has(fileName)) {
    cache.set(fileName, JSON.parse(readFileSync(join(SCHEMA_DIR, fileName), 'utf8')));
  }
  return cache.get(fileName);
}

function resolveRef(ref, currentFile) {
  const [filePart, pointerPart] = ref.split('#');
  const file = filePart === '' ? currentFile : filePart;
  let node = loadSchema(file);
  if (pointerPart) {
    for (const raw of pointerPart.split('/').filter(Boolean)) {
      const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      node = node?.[key];
      if (node === undefined) throw new Error(`unresolvable $ref ${ref}`);
    }
  }
  return { schema: node, file };
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function check(schema, value, path, file, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) { errors.push(`${path}: not allowed`); return; }
  if (schema.$ref) {
    const target = resolveRef(schema.$ref, file);
    check(target.schema, value, path, target.file, errors);
    // Sibling keywords next to $ref still apply (2020-12).
    const { $ref: _ref, ...siblings } = schema;
    if (Object.keys(siblings).length) check(siblings, value, path, file, errors);
    return;
  }
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
  }
  if (schema.type) {
    const actual = typeOf(value);
    const ok = schema.type === 'integer'
      ? actual === 'number' && Number.isInteger(value)
      : schema.type === 'number'
        ? actual === 'number' && Number.isFinite(value)
        : actual === schema.type;
    if (!ok) { errors.push(`${path}: expected ${schema.type}, got ${actual}`); return; }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${path}: ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: ${JSON.stringify(value)} does not match pattern ${schema.pattern}`);
    if (schema.format === 'date-time' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
      errors.push(`${path}: not an ISO-8601 date-time`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: fewer than minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: more than maxItems ${schema.maxItems}`);
    if (schema.items) value.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, file, errors));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}: missing required property ${key}`);
    }
    const properties = schema.properties ?? {};
    for (const [key, val] of Object.entries(value)) {
      if (key in properties) {
        check(properties[key], val, `${path}.${key}`, file, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: additional property ${key} not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        check(schema.additionalProperties, val, `${path}.${key}`, file, errors);
      }
    }
  }
  for (const [keyword, mode] of [['anyOf', 'any'], ['oneOf', 'one'], ['allOf', 'all']]) {
    if (!schema[keyword]) continue;
    const results = schema[keyword].map((sub) => {
      const subErrors = [];
      check(sub, value, path, file, subErrors);
      return subErrors;
    });
    const passes = results.filter((e) => e.length === 0).length;
    if (mode === 'any' && passes === 0) errors.push(`${path}: matches none of anyOf (${results.map((e) => e[0]).join(' | ')})`);
    if (mode === 'one' && passes !== 1) errors.push(`${path}: matches ${passes} of oneOf, expected exactly 1`);
    if (mode === 'all') for (const e of results) errors.push(...e);
  }
}

/**
 * Validate value against schemas/<fileName>. Returns array of error
 * strings; empty array means valid.
 */
export function validateAgainst(fileName, value) {
  const errors = [];
  check(loadSchema(fileName), value, '$', fileName, errors);
  return errors;
}

export function isValid(fileName, value) {
  return validateAgainst(fileName, value).length === 0;
}
