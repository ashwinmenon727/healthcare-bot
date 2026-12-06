'use strict';

/**
 * Session store: in-memory bearer credentials with an absolute TTL.
 *
 * The previous implementation was an unbounded `Map` that never expired. That is
 * two problems at once — a memory leak, and a store of unencrypted sensitive
 * data that survives until the process dies.
 *
 * Decisions:
 *   * **In memory, not in the repository.** A restart logs everyone out. That is
 *     the correct trade for a short-lived credential: persisting sessions means
 *     writing revocable tokens to disk, which buys nothing when the token already
 *     carries no authority beyond "this account, for the next few hours".
 *   * **Absolute TTL, not sliding.** An idle window would let a session live
 *     forever as long as it stayed busy, which is not a session any more.
 *   * **Hard cap.** The oldest session is evicted when the cap is reached, so
 *     memory use is bounded even under a flood of logins.
 *   * **256-bit tokens.** The old format was `session_<millis>_<6 chars>`, which is
 *     guessable from a timestamp; guessing a session id was how conversation
 *     history leaked (see `src/routes/session.js`).
 */

const crypto = require('crypto');
const config = require('../config');
const logger = require('../observability/logger');

const DEFAULT_MAX_SESSIONS = 50_000;

function createSessionStore({ ttlMs, maxSessions, now = () => Date.now() } = {}) {
  const ttl = Number.isFinite(ttlMs) ? ttlMs : config.security.sessionTtlMs;
  const max = Number.isFinite(maxSessions) ? maxSessions : DEFAULT_MAX_SESSIONS;

  // token -> { username, createdAt, expiresAt }
  const sessions = new Map();

  function evictExpired() {
    const at = now();
    for (const [token, record] of sessions) {
      if (record.expiresAt <= at) sessions.delete(token);
    }
  }

  /**
   * Called *after* insertion. Evicts down to `max`, so the store holds exactly
   * the cap rather than one below it.
   */
  function enforceCap() {
    if (sessions.size <= max) return;
    // Map preserves insertion order, so the first key is the oldest session.
    const overflow = sessions.size - max;
    let removed = 0;
    for (const token of sessions.keys()) {
      sessions.delete(token);
      removed += 1;
      if (removed >= overflow) break;
    }
    logger.warn('session.cap_evicted', { count: overflow, cap: max });
  }

  return {
    /** @returns {{ token: string, expiresAt: string }} */
    create(username, meta = {}) {
      evictExpired();
      const token = crypto.randomBytes(32).toString('base64url');
      const createdAt = now();
      sessions.set(token, {
        username,
        createdAt,
        expiresAt: createdAt + ttl,
        // Retained for audit only: it is never used to authorise anything.
        userAgent: typeof meta.userAgent === 'string' ? meta.userAgent.slice(0, 200) : null,
        ipMasked: meta.ipMasked || null
      });
      enforceCap();
      return { token, expiresAt: new Date(createdAt + ttl).toISOString() };
    },

    /** @returns {object|null} the session record, or null if unknown or expired. */
    resolve(token) {
      if (!token || typeof token !== 'string') return null;
      const record = sessions.get(token);
      if (!record) return null;
      if (record.expiresAt <= now()) {
        sessions.delete(token);
        return null;
      }
      return { ...record };
    },

    destroy(token) {
      return sessions.delete(token);
    },

    /** Used on logout and on account deletion. */
    destroyForUser(username) {
      let removed = 0;
      for (const [token, record] of sessions) {
        if (record.username === username) {
          sessions.delete(token);
          removed += 1;
        }
      }
      return removed;
    },

    /** @returns {number} sessions removed because they had expired. */
    prune() {
      const before = sessions.size;
      evictExpired();
      return before - sessions.size;
    },

    size() {
      return sessions.size;
    },

    ttlMs: ttl
  };
}

module.exports = { createSessionStore, DEFAULT_MAX_SESSIONS };