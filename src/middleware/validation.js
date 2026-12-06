'use strict';

/**
 * Request body validation.
 *
 * Every value that reaches a handler has been through one of these. The rules are
 * deliberately boring: length bounds, type checks, and an enum where the set of
 * values is fixed. No coercion of shapes the client did not send — a field that is
 * present but the wrong type is an error, not something to parse loosely.
 *
 * Validation runs *before* any handler, so an oversized or malformed payload never
 * reaches the safety pipeline, the repository or the disk.
 */

const config = require('../config');

function ok(value) {
  return { ok: true, value };
}

function fail(message) {
  return { ok: false, message };
}

/**
 * @param {unknown} value
 * @param {object} [rules] { min, max, trim, required, pattern, label }
 */
function string(value, rules = {}) {
  const label = rules.label || 'field';
  if (value === undefined || value === null) {
    return rules.required ? fail(`${label} is required`) : ok(undefined);
  }
  if (typeof value !== 'string') return fail(`${label} must be a string`);
  const trimmed = rules.trim === false ? value : value.trim();
  const min = Number.isFinite(rules.min) ? rules.min : 1;
  if (trimmed.length < min) {
    return fail(min === 1 ? `${label} is required` : `${label} must be at least ${min} characters`);
  }
  if (Number.isFinite(rules.max) && trimmed.length > rules.max) {
    return fail(`${label} must be at most ${rules.max} characters`);
  }
  if (rules.pattern && !rules.pattern.test(trimmed)) {
    return fail(rules.message || `${label} is not in the expected format`);
  }
  return ok(trimmed);
}

function integer(value, rules = {}) {
  const label = rules.label || 'field';
  if (value === undefined || value === null) {
    return rules.required ? fail(`${label} is required`) : ok(undefined);
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fail(`${label} must be a whole number`);
  if (Number.isFinite(rules.min) && n < rules.min) return fail(`${label} must be at least ${rules.min}`);
  if (Number.isFinite(rules.max) && n > rules.max) return fail(`${label} must be at most ${rules.max}`);
  return ok(n);
}

function enumeration(value, values, { label = 'field', required = false } = {}) {
  if (value === undefined || value === null) {
    return required ? fail(`${label} is required`) : ok(undefined);
  }
  if (!values.includes(value)) return fail(`${label} must be one of: ${values.join(', ')}`);
  return ok(value);
}

/** Rejects an object the handler did not expect, rather than ignoring it. */
function plainObject(value, { label = 'body', required = false } = {}) {
  if (value === undefined || value === null) {
    return required ? fail(`${label} is required`) : ok({});
  }
  if (typeof value !== 'object' || Array.isArray(value)) return fail(`${label} must be an object`);
  return ok(value);
}

/** Chat messages get the pipeline's own bounds, so the limits live in one place. */
function chatMessage(value) {
  return string(value, {
    label: 'message',
    min: config.limits.messageMinChars,
    max: config.limits.messageMaxChars
  });
}

/**
 * A conversation id from a client is untrusted input: it becomes a storage key.
 *
 * Only the exact format `src/routes/chat.js` issues is accepted. A permissive
 * character-class check is not enough: the legacy `session_<millis>_<chars>`
 * form also satisfies one, so a caller could supply a guessable id and have it
 * used as a lookup key. Requiring the `conv_` prefix plus 32 base64url characters
 * (192 bits of `crypto.randomBytes`) means an id that is not one this server
 * minted is discarded rather than trusted.
 */
const SESSION_ID_PATTERN = /^conv_[A-Za-z0-9_-]{32}$/;

function conversationId(value, { label = 'sessionId' } = {}) {
  if (value === undefined || value === null || value === '') return ok(undefined);
  if (typeof value !== 'string') return fail(`${label} must be a string`);
  if (!SESSION_ID_PATTERN.test(value)) return fail(`${label} is not a valid identifier`);
  return ok(value);
}

/**
 * Combines field validators.
 * @param {object} body
 * @param {Record<string, (value: unknown) => {ok: boolean, value?: any, message?: string}>} schema
 * @returns {{ok: boolean, value?: object, message?: string}}
 */
function validate(body, schema) {
  const result = {};
  for (const [field, validator] of Object.entries(schema)) {
    const outcome = validator(body ? body[field] : undefined);
    if (!outcome.ok) return outcome;
    if (outcome.value !== undefined) result[field] = outcome.value;
  }
  return ok(result);
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Guards parsed JSON request bodies against excessive nesting (DoS) and
 * prototype-pollution keys before any route handler inspects them.
 */
function inspectJsonStructure(value, maxDepth = 6, depth = 0) {
  if (value === null || typeof value !== 'object') return { ok: true };
  if (depth > maxDepth) {
    return {
      ok: false,
      code: 'json_depth_exceeded',
      message: `Request body exceeds maximum nesting depth (${maxDepth})`
    };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const check = inspectJsonStructure(item, maxDepth, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return {
        ok: false,
        code: 'forbidden_key',
        message: 'Invalid property name in request body'
      };
    }
    const check = inspectJsonStructure(value[key], maxDepth, depth + 1);
    if (!check.ok) return check;
  }
  return { ok: true };
}

module.exports = {
  string,
  integer,
  enumeration,
  plainObject,
  chatMessage,
  conversationId,
  validate,
  inspectJsonStructure,
  ok,
  fail,
  SESSION_ID_PATTERN
};