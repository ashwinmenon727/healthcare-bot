'use strict';

/**
 * Retention sweep.
 *
 * The application states retention ceilings in `config.privacy.retention` but
 * nothing enforced them, which meant "30 days" was a claim rather than a
 * behaviour. Each value is a **ceiling**, not a target: a ceiling of 0 means the
 * data is kept until the user deletes it (journals, by default).
 *
 * The sweep is safe to run concurrently with request handling and safe to run
 * twice: every operation is a delete of rows that are already past the cutoff.
 */

const config = require('../config');
const logger = require('../observability/logger');

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // six hours

function createRetentionJob({ repository, sessionStore, intervalMs = SWEEP_INTERVAL_MS } = {}) {
  if (!repository) throw new Error('createRetentionJob requires a repository');
  let timer = null;

  async function runOnce() {
    const retention = config.privacy.retention;
    const removed = {};

    // Each sweep is independent: one failing collection must not stop the others,
    // because the remaining ones are what actually delete user data.
    const sweeps = [
      ['conversations', () => repository.conversations.purgeOlderThan(retention.sessionsDays)],
      ['moods', () => repository.moods.purgeOlderThan(retention.moodDays)],
      ['journals', () => repository.journals.purgeOlderThan(retention.journalDays)],
      ['auditEvents', () => repository.audit.purgeOlderThan(retention.safetyEventsDays)]
    ];

    for (const [name, sweep] of sweeps) {
      try {
        const count = await sweep();
        if (count) removed[name] = count;
      } catch (error) {
        logger.error('retention.sweep_failed', { collection: name, reason: error.message });
      }
    }

    if (sessionStore) {
      try {
        const expired = sessionStore.prune();
        if (expired) removed.sessions = expired;
      } catch (error) {
        logger.error('retention.session_prune_failed', { reason: error.message });
      }
    }

    if (Object.keys(removed).length) {
      // Counts only. The logger redacts content anyway, but there is no reason
      // to hand it any.
      logger.info('retention.swept', removed);
    }
    return removed;
  }

  return {
    runOnce,

    /**
     * The timer is unref'd so a pending sweep never keeps the process alive
     * during shutdown.
     */
    start() {
      if (timer) return;
      timer = setInterval(() => {
        runOnce().catch((error) => logger.error('retention.sweep_crashed', { reason: error.message }));
      }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      logger.info('retention.scheduled', { intervalMs });
    },

    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    }
  };
}

module.exports = { createRetentionJob, SWEEP_INTERVAL_MS };