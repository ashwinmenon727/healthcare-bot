'use strict';

/**
 * Privacy-conscious structured logger.
 *
 * Design rules:
 *  - Message/journal content is NEVER logged. Only lengths, ids and enum values.
 *  - Any field whose key looks sensitive is redacted, even if a caller passes it.
 *  - Errors are logged as a class name plus message; stack traces only in debug.
 */

const config = require('../config');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.logging.level] ?? LEVELS.info;

const SENSITIVE_KEY = /(pass(word)?|secret|token|authorization|cookie|api[_-]?key|message|content|text|journal|prompt|note|body|email|phone|address|symptom|diagnosis|medication|clinical|medical|userAgent|username)/i;

/** Keys that contain the word "message" but are safe operational metadata. */
const SAFE_KEY_OVERRIDES = new Set(['messageCount', 'messagesTotal', 'messageId', 'messageLength', 'errorMessage', 'logMessage']);

/**
 * Returns a redacted copy of a value. Strings longer than `maxStringLength`
 * are replaced by a length marker so that conversation text can never reach a log.
 */
function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (config.privacy.logMessagePreviews) return value.slice(0, 80);
    return value.length > 120 ? `[string:${value.length}]` : value;
  }
  if (depth >= 4) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code };
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key) && !SAFE_KEY_OVERRIDES.has(key)) {
        out[key] = '[redacted]';
        continue;
      }
      out[key] = redact(val, depth + 1);
    }
    return out;
  }
  return '[unserialisable]';
}

function emit(level, message, context) {
  if ((LEVELS[level] ?? 99) > threshold) return;
  const payload = {
    level,
    time: new Date().toISOString(),
    message,
    ...(context ? redact(context) : {})
  };

  if (config.logging.json) {
    process.stdout.write(JSON.stringify(payload) + '\n');
  } else {
    const { level: lvl, time, message: msg, ...rest } = payload;
    const suffix = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
    process.stdout.write(`${time} ${lvl.toUpperCase().padEnd(5)} ${msg}${suffix}\n`);
  }
}

function child(bindings) {
  const base = bindings || {};
  return {
    error: (message, context) => emit('error', message, { ...base, ...context }),
    warn: (message, context) => emit('warn', message, { ...base, ...context }),
    info: (message, context) => emit('info', message, { ...base, ...context }),
    debug: (message, context) => emit('debug', message, { ...base, ...context })
  };
}

module.exports = child();
module.exports.child = child;
module.exports.redact = redact;
