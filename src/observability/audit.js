'use strict';

/**
 * Audit trail.
 *
 * Records *that* a sensitive action happened, never *what* was said. There was no
 * trail at all before, which meant a data export or an account deletion left no
 * trace — the exact events a user or a reviewer would need to be able to confirm.
 *
 * Recorded events:
 *   auth.register / auth.login / auth.login_failed / auth.login_locked / auth.logout
 *   user.data_read / user.data_export / user.account_delete
 *   journal.delete / conversation.delete / conversation.read_denied
 *   safety.crisis_flagged
 *
 * Privacy properties:
 *   * IP addresses are masked to a /24 (or /48) before they are written. Enough to
 *     correlate abuse from one network; not enough to locate a person precisely.
 *   * No message, journal or mood content is ever passed in. Callers pass ids and
 *     enum outcomes only.
 *   * Failures are swallowed. An unavailable audit store must not take down the
 *     request that was legitimately being served — but the failure is logged.
 */

const logger = require('./logger');

const ACTIONS = Object.freeze({
  REGISTER: 'auth.register',
  LOGIN: 'auth.login',
  LOGIN_FAILED: 'auth.login_failed',
  LOGIN_LOCKED: 'auth.login_locked',
  LOGOUT: 'auth.logout',
  DATA_READ: 'user.data_read',
  DATA_EXPORT: 'user.data_export',
  ACCOUNT_DELETE: 'user.account_delete',
  JOURNAL_DELETE: 'journal.delete',
  CONVERSATION_DELETE: 'conversation.delete',
  CONVERSATION_READ_DENIED: 'conversation.read_denied',
  CRISIS_FLAGGED: 'safety.crisis_flagged'
});

/**
 * Masks an address to its network prefix.
 * @param {string} ip
 * @returns {string|null}
 */
function maskIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  // Strip an IPv6-mapped IPv4 prefix so `::ffff:1.2.3.4` and `1.2.3.4` agree.
  const bare = ip.replace(/^::ffff:/i, '');
  if (bare.includes(':')) {
    return `${bare.split(':').slice(0, 3).join(':')}::/48`;
  }
  const parts = bare.split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  return null;
}

function createAudit(repository) {
  if (!repository || !repository.audit) {
    throw new Error('createAudit requires a repository with an audit collection');
  }

  return {
    /**
     * @param {object} event
     * @param {string} event.action one of ACTIONS
     * @param {string} [event.actor] username, when authenticated
     * @param {string} [event.outcome] 'ok' | 'denied' | 'error' | 'failure'
     * @param {string} [event.target] the id the action targeted
     * @param {string} [event.ip] raw address; masked before storage
     */
    async record({ action, actor = null, outcome = 'ok', target = null, ip = null }) {
      try {
        return await repository.audit.record({
          action,
          actor,
          outcome,
          target,
          ipMasked: maskIp(ip)
        });
      } catch (error) {
        logger.error('audit.record_failed', { action, reason: error.message });
        return null;
      }
    },

    list(options) {
      return repository.audit.list(options);
    },

    purgeOlderThan(days) {
      return repository.audit.purgeOlderThan(days);
    },

    maskIp
  };
}

module.exports = { createAudit, ACTIONS, maskIp };