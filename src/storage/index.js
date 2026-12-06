'use strict';

/**
 * Repository factory.
 *
 * ## The contract
 *
 * Everything above this layer depends only on the interface below, never on a
 * driver. Two adapters implement it: `json` (default, local development) and
 * `postgres` (production target).
 *
 *   users
 *     create({ username, passwordHash, preferences }) -> record | null
 *       `null` means the username already exists.
 *     findByUsername(username) -> record | null
 *     update(username, mutator) -> record | null
 *       Runs `mutator` against the stored record and writes whatever it returns
 *       as a patch. The read and the write are one operation, so concurrent
 *       requests cannot lose each other's changes. `mutator` may be async.
 *     remove(username) -> boolean
 *
 *   moods
 *     add({ username, value, energy, stress, sleepQuality }) -> entry
 *     list(username) -> entry[]          oldest first
 *     purgeOlderThan(days) -> number     `days <= 0` keeps everything
 *
 *   journals
 *     add({ username, text, prompt, mood }) -> entry
 *     list(username, { limit }) -> entry[]   newest first
 *     remove(username, id) -> boolean        owner-scoped
 *     purgeOlderThan(days) -> number
 *
 *   conversations
 *     ensure({ sessionId, username, metadata }) -> record
 *     appendMessage({ sessionId, username, role, content, riskLevel, pathway }) -> message
 *     get(sessionId) -> record | null
 *     listForUser(username, { limit }) -> record[]
 *     remove(sessionId, username) -> boolean
 *       With `username` supplied this is owner-scoped: an id alone is not
 *       authorisation.
 *     purgeOlderThan(days, { roles }) -> number
 *       `days <= 0` keeps everything. With `roles`, only those messages are
 *       deleted and the conversation record survives.
 *
 *   audit
 *     record({ actor, action, outcome, target, ipMasked }) -> event
 *     list({ limit }) -> event[]
 *     purgeOlderThan(days) -> number
 *
 *   flush() -> Promise     resolves when queued writes are on disk
 *   close() -> Promise     releases the handle (pool.end for postgres)
 *
 * Sessions are deliberately *not* in this interface. They are short-lived
 * credentials, held in memory with a TTL, and lost on restart by design: see
 * `src/services/sessionStore.js`.
 */

const path = require('path');
const config = require('../config');
const logger = require('../observability/logger');
const { createJsonRepository } = require('./jsonRepository');

const DEFAULT_FILE = path.join(config.root, 'data', 'store.json');
const LEGACY_FILE = path.join(config.root, 'data', 'users.json');

/**
 * @param {object} [options]
 * @param {string} [options.driver] 'json' | 'postgres'
 * @param {string} [options.file] JSON document path (json driver only)
 * @returns {object} repository
 */
function createRepository(options = {}) {
  const driver = options.driver || config.db.driver;

  if (driver === 'postgres') {
    // Required lazily: a broken or missing database must not break a JSON boot.
    const { createPostgresRepository } = require('./postgresRepository');
    const repository = createPostgresRepository(options);
    logger.info('storage.driver', { driver: repository.driver });
    return repository;
  }

  if (driver !== 'json') {
    throw new Error(`Unknown DB_DRIVER "${driver}". Expected "json" or "postgres".`);
  }

  const repository = createJsonRepository({
    file: options.file || DEFAULT_FILE,
    legacyFile: options.legacyFile === undefined ? LEGACY_FILE : options.legacyFile
  });
  logger.info('storage.driver', { driver: repository.driver });
  return repository;
}

module.exports = { createRepository, createJsonRepository, DEFAULT_FILE, LEGACY_FILE };