'use strict';

/**
 * Rate limiting.
 *
 * There was no rate limit anywhere in the application, which made two specific
 * attacks practical: unlimited password guessing, and using the crisis-detection
 * endpoint as free compute. Limits are applied per route class, keyed by client
 * address and, when authenticated, by account.
 *
 * Implementation notes:
 *   * a fixed window per key, which is enough to blunt guessing and cheap enough
 *     to run in-process. A shared store is required if this is ever scaled
 *     horizontally — with one process per key, N processes allow N times the
 *     limit. That trade is documented rather than hidden.
 *   * counters are swept on an unref'd timer so the map cannot grow without bound.
 *   * a blocked request answers 429 with `Retry-After`, and never with a body that
 *     says whether the account exists.
 */

const logger = require('../observability/logger');

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

function clientKey(req) {
  const account = req.user && req.user.username ? req.user.username : null;
  const address = (req.ip || req.socket && req.socket.remoteAddress) || 'unknown';
  return account ? `user:${account}|${address}` : `ip:${address}`;
}

function createRateLimiter({
  enabled = true,
  limit = 60,
  windowMs = 60_000,
  name = 'default',
  keyFn = clientKey,
  message = 'Too many requests. Please slow down.'
} = {}) {
  // key -> { count, resetAt }
  const hits = new Map();

  function sweep() {
    const at = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= at) hits.delete(key);
    }
  }

  const timer = setInterval(sweep, SWEEP_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  function middleware(req, res, next) {
    if (!enabled) return next();

    const at = Date.now();
    const key = `${name}:${keyFn(req)}`;
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= at) {
      entry = { count: 0, resetAt: at + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    const remaining = Math.max(0, limit - entry.count);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil((entry.resetAt - at) / 1000)));

    if (entry.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - at) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      logger.warn('ratelimit.blocked', { limiter: name });
      res.status(429).json({ success: false, message, error: message, retryAfter });
      return;
    }

    next();
  }

  middleware.limiter = { name, limit, windowMs };
  middleware.reset = () => hits.clear();
  middleware.stop = () => clearInterval(timer);
  return middleware;
}

/**
 * Builds the limiter set described by `config.rateLimits`.
 * Disabled entirely when `RATE_LIMIT_ENABLED=false`, which `config` already
 * defaults to for the test environment.
 */
function createLimiters(rateLimitConfig) {
  const settings = rateLimitConfig;
  const enabled = settings.enabled;
  return {
    auth: createRateLimiter({
      enabled,
      name: 'auth',
      limit: settings.auth.limit,
      windowMs: settings.auth.windowMs,
      message: 'Too many sign-in attempts. Please wait before trying again.'
    }),
    register: createRateLimiter({
      enabled,
      name: 'register',
      limit: settings.register.limit,
      windowMs: settings.register.windowMs,
      message: 'Too many accounts created from this network. Please try again later.'
    }),
    chat: createRateLimiter({
      enabled,
      name: 'chat',
      limit: settings.chat.limit,
      windowMs: settings.chat.windowMs
    }),
    analysis: createRateLimiter({
      enabled,
      name: 'analysis',
      limit: settings.analysis.limit,
      windowMs: settings.analysis.windowMs
    }),
    sensitive: createRateLimiter({
      enabled,
      name: 'sensitive',
      limit: settings.sensitive.limit,
      windowMs: settings.sensitive.windowMs,
      message: 'Too many requests for that action. Please try again later.'
    }),
    stopAll() {
      for (const limiter of Object.values(this)) {
        if (limiter && typeof limiter.stop === 'function') limiter.stop();
      }
    }
  };
}

module.exports = { createRateLimiter, createLimiters, clientKey };