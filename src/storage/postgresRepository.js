'use strict';

/**
 * Repository adapter over PostgreSQL (production target).
 *
 * Mirrors the contract in `index.js`, implemented against `db/schema.sql`. The
 * `pg` driver is an **optional** dependency: it is required lazily so that the
 * JSON driver keeps working on a machine that has never installed it, and so the
 * project does not carry a database client it does not use in development.
 *
 * Two properties this adapter has and the JSON one cannot provide:
 *   * `UPDATE ... RETURNING` performs the read-modify-write inside one statement,
 *     so two concurrent requests cannot lose each other's changes.
 *   * Every value is a bound parameter. No string is concatenated into SQL.
 */

const config = require('../config');
const crypto = require('crypto');
const logger = require('../observability/logger');

let Pool = null;

function loadDriver() {
  if (Pool) return Pool;
  try {
    // eslint-disable-next-line global-require
    ({ Pool } = require('pg'));
  } catch (error) {
    throw new Error(
      'DB_DRIVER=postgres requires the optional "pg" package. Install it with `npm install pg` ' +
        'or run with DB_DRIVER=json.'
    );
  }
  return Pool;
}

function createPostgresRepository({ url, poolMax, idleTimeoutMs, connectTimeoutMs, ssl } = {}) {
  const Driver = loadDriver();
  const useSsl = ssl !== undefined ? ssl : config.db.ssl;
  const pool = new Driver({
    connectionString: url || config.db.url,
    max: poolMax || config.db.poolMax,
    idleTimeoutMillis: idleTimeoutMs || config.db.idleTimeoutMs,
    connectionTimeoutMillis: connectTimeoutMs || config.db.connectTimeoutMs,
    ...(useSsl ? { ssl: typeof useSsl === 'object' ? useSsl : { rejectUnauthorized: true } } : {})
  });

  // A pool-level error (server restart, idle client killed) must not crash the
  // process: the next checkout replaces the client.
  pool.on('error', (error) => logger.error('db.pool.error', { message: error.message }));

  async function query(text, params) {
    return pool.query(text, params);
  }

  /**
   * Rows arrive as `created_at` Date objects and `preferences` as parsed JSON.
   * Callers expect the same shape from both adapters, so normalise here.
   */
  function toUser(row) {
    if (!row) return null;
    return {
      username: row.username,
      passwordHash: row.password_hash,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      preferences: row.preferences || {},
      failedLogins: row.failed_logins,
      lockedUntil:
        row.locked_until instanceof Date ? row.locked_until.toISOString() : row.locked_until,
      lastLoginAt:
        row.last_login_at instanceof Date ? row.last_login_at.toISOString() : row.last_login_at
    };
  }

  function toConversation(row, messages) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username || null,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      lastSeenAt:
        row.last_seen_at instanceof Date ? row.last_seen_at.toISOString() : row.last_seen_at,
      metadata: row.metadata || {},
      messages: messages || []
    };
  }

  function toMessage(row) {
    return {
      id: String(row.id),
      role: row.role,
      content: row.content,
      riskLevel: row.risk_level,
      pathway: row.pathway,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
    };
  }

  function toMood(row) {
    return {
      id: row.id,
      value: row.value,
      energy: row.energy,
      stress: row.stress,
      sleepQuality: row.sleep_quality,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
    };
  }

  function toJournal(row) {
    return {
      id: row.id,
      text: row.body,
      prompt: row.prompt,
      mood: row.mood,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
    };
  }

  /**
   * `exec` is injectable so a read inside `users.update` can run on the same
   * transaction (and therefore see the same snapshot) as the write that follows.
   */
async function findUserRow(username, exec) {
    const run = exec || query;
    const result = await run('SELECT * FROM users WHERE username = $1', [username]);
    const row = result.rows[0];
    if (!row) return null;
    return toUser(row);
  }

  const users = {
    async create({ username, passwordHash, preferences } = {}) {
      const result = await query(
        'INSERT INTO users (username, password_hash, preferences) VALUES ($1, $2, $3) ' +
          'ON CONFLICT (username) DO NOTHING RETURNING username',
        [username, passwordHash, JSON.stringify(preferences || { name: username, theme: 'light' })]
      );
      if (result.rowCount === 0) return null;
      return findUserRow(username);
    },

    async findByUsername(username) {
      return findUserRow(username);
    },

    /**
     * The mutator receives the row and returns the columns to write. It runs
     * inside a transaction so a thrown error cannot leave a half-applied change.
     */
    async update(username, mutator) {
      const client = await pool.connect();
      const onClient = client.query.bind(client);
      try {
        await client.query('BEGIN');
        const current = await findUserRow(username, onClient);
        if (!current) {
          await client.query('ROLLBACK');
          return null;
        }
        const patch = (await mutator(current)) || {};
        const result = await client.query(
          'UPDATE users SET preferences = $2, failed_logins = $3, locked_until = $4, ' +
            'last_login_at = $5, password_hash = $6 WHERE username = $1 RETURNING username',
          [
            username,
            JSON.stringify(patch.preferences === undefined ? current.preferences : patch.preferences),
            patch.failedLogins === undefined ? current.failedLogins : patch.failedLogins,
            patch.lockedUntil === undefined ? current.lockedUntil : patch.lockedUntil,
            patch.lastLoginAt === undefined ? current.lastLoginAt : patch.lastLoginAt,
            patch.passwordHash === undefined ? current.passwordHash : patch.passwordHash
          ]
        );
        await client.query('COMMIT');
        return result.rowCount === 0 ? null : findUserRow(username);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async remove(username) {
      // mood_entries, journal_entries, owned conversations and their messages all
      // cascade; audit_events deliberately survives, it references no foreign key.
      const result = await query('DELETE FROM users WHERE username = $1', [username]);
      return result.rowCount > 0;
    }
  };

  const moods = {
    async add({ username, value, energy, stress, sleepQuality } = {}) {
      const result = await query(
        'INSERT INTO mood_entries (id, username, value, energy, stress, sleep_quality) ' +
          'VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [
          crypto.randomUUID(),
          username,
          value,
          energy === undefined ? null : energy,
          stress === undefined ? null : stress,
          sleepQuality === undefined ? null : sleepQuality
        ]
      );
      return toMood(result.rows[0]);
    },

    async list(username) {
      const result = await query(
        'SELECT * FROM mood_entries WHERE username = $1 ORDER BY created_at ASC',
        [username]
      );
      return result.rows.map(toMood);
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const result = await query(
        'DELETE FROM mood_entries WHERE created_at < now() - make_interval(days => $1)',
        [Math.floor(days)]
      );
      return result.rowCount || 0;
    }
  };

  const journals = {
    async add({ username, text, prompt, mood } = {}) {
      const result = await query(
        'INSERT INTO journal_entries (id, username, body, prompt, mood) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [crypto.randomUUID(), username, text, prompt === undefined ? null : prompt, mood === undefined ? null : mood]
      );
      return toJournal(result.rows[0]);
    },

    async list(username, { limit } = {}) {
      const result = limit
        ? await query(
            'SELECT * FROM journal_entries WHERE username = $1 ORDER BY created_at DESC LIMIT $2',
            [username, limit]
          )
        : await query(
            'SELECT * FROM journal_entries WHERE username = $1 ORDER BY created_at DESC',
            [username]
          );
      return result.rows.map(toJournal);
    },

    async remove(username, id) {
      const result = await query('DELETE FROM journal_entries WHERE id = $1 AND username = $2', [
        id,
        username
      ]);
      return result.rowCount > 0;
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const result = await query(
        'DELETE FROM journal_entries WHERE created_at < now() - make_interval(days => $1)',
        [Math.floor(days)]
      );
      return result.rowCount || 0;
    }
  };

  const conversations = {
    async ensure({ sessionId, username = null, metadata = {} } = {}) {
      const result = await query(
        'INSERT INTO conversations (id, username, metadata) VALUES ($1, $2, $3) ' +
          'ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), ' +
          'username = COALESCE(conversations.username, EXCLUDED.username) RETURNING *',
        [sessionId, username, JSON.stringify(metadata || {})]
      );
      return toConversation(result.rows[0]);
    },

    async appendMessage({ sessionId, username = null, role, content, riskLevel, pathway } = {}) {
      await conversations.ensure({ sessionId, username });
      const stored = config.privacy.storeMessageText ? content : null;
      const result = await query(
        'INSERT INTO conversation_messages (conversation_id, username, role, content, risk_level, pathway) ' +
          'VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [sessionId, username, role, stored, riskLevel || 'unknown', pathway || null]
      );
      return toMessage(result.rows[0]);
    },

    async get(sessionId) {
      const result = await query('SELECT * FROM conversations WHERE id = $1', [sessionId]);
      const messages = await query(
        'SELECT * FROM conversation_messages WHERE conversation_id = $1 ORDER BY id ASC',
        [sessionId]
      );
      return toConversation(result.rows[0], messages.rows.map(toMessage));
    },

    async listForUser(username, { limit = 50 } = {}) {
      const result = await query(
        'SELECT * FROM conversations WHERE username = $1 ORDER BY last_seen_at DESC LIMIT $2',
        [username, limit]
      );
      return result.rows.map((row) => toConversation(row));
    },

    async remove(sessionId, username) {
      const result =
        username === undefined
          ? await query('DELETE FROM conversations WHERE id = $1', [sessionId])
          : await query('DELETE FROM conversations WHERE id = $1 AND username = $2', [
              sessionId,
              username
            ]);
      return result.rowCount > 0;
    },

    async purgeOlderThan(days, { roles } = {}) {
      if (!days || days <= 0) return 0;
      const wholeDays = Math.floor(days);
      if (!roles) {
        const result = await query(
          'DELETE FROM conversations WHERE last_seen_at < now() - make_interval(days => $1)',
          [wholeDays]
        );
        return result.rowCount || 0;
      }
      const result = await query(
        'DELETE FROM conversation_messages WHERE created_at < now() - make_interval(days => $1) ' +
          'AND role = ANY($2::text[])',
        [wholeDays, roles]
      );
      return result.rowCount || 0;
    }
  };

  const audit = {
    async record(entry = {}) {
      const result = await query(
        'INSERT INTO audit_events (actor, action, outcome, target, ip_masked) ' +
          'VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [entry.actor || null, entry.action, entry.outcome || 'ok', entry.target || null, entry.ipMasked || null]
      );
      const row = result.rows[0];
      return {
        id: String(row.id),
        actor: row.actor,
        action: row.action,
        outcome: row.outcome,
        target: row.target,
        ipMasked: row.ip_masked,
        createdAt: row.created_at.toISOString()
      };
    },

    async list({ limit = 100 } = {}) {
      const result = await query(
        'SELECT * FROM audit_events ORDER BY created_at DESC LIMIT $1',
        [limit]
      );
      return result.rows.map((r) => ({
        id: String(r.id),
        actor: r.actor,
        action: r.action,
        outcome: r.outcome,
        target: r.target,
        ipMasked: r.ip_masked,
        createdAt: r.created_at.toISOString()
      }));
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const result = await query(
        'DELETE FROM audit_events WHERE created_at < now() - make_interval(days => $1)',
        [Math.floor(days)]
      );
      return result.rowCount || 0;
    }
  };

  return {
    driver: 'postgres',
    users,
    moods,
    journals,
    conversations,
    audit,
    flush: () => Promise.resolve(),
    close: () => pool.end(),
    pool
  };
}

module.exports = { createPostgresRepository };