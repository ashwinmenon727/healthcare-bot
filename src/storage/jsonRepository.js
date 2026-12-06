'use strict';

/**
 * Repository adapter over the JSON document store (local development).
 *
 * Implements the contract documented in `index.js`. Every method is async so the
 * PostgreSQL adapter can be swapped in without touching a single caller.
 *
 * Document layout — one file, three top-level maps keyed by id, so it mirrors the
 * tables in `db/schema.sql` rather than nesting everything under the user:
 *
 *   { version, users: {name: record}, moods: {id}, journals: {id},
 *     conversations: {id}, auditEvents: [] }
 *
 * Differences from the PostgreSQL adapter, all confined to this file: the whole
 * document is rewritten per mutation, and there is no transactional isolation
 * across processes. Both are development-only limitations.
 */

const crypto = require('crypto');
const config = require('../config');
const { createJsonStore } = require('./jsonStore');

/** Reads return copies: handing out the live object would allow an unpersisted write. */
function copy(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return crypto.randomBytes(12).toString('hex');
}

function byNewest(a, b) {
  return String(b.createdAt).localeCompare(String(a.createdAt));
}

function pruneMessages(messages) {
  const cap = config.limits.storedMessageCap;
  if (!Array.isArray(messages) || messages.length <= cap) return messages || [];
  return messages.slice(-cap);
}

/**
 * Moves a legacy `users.json` record into the versioned layout. Called on first
 * boot only, and only when the new document does not exist, so it can never
 * overwrite anything written by the current build.
 */
function importLegacyUsers(doc, legacyFile) {
  let legacy;
  try {
    // eslint-disable-next-line global-require
    const fs = require('fs');
    if (!fs.existsSync(legacyFile)) return false;
    legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  } catch (_) {
    return false;
  }
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return false;

  let imported = 0;
  for (const [username, record] of Object.entries(legacy)) {
    if (!record || typeof record !== 'object') continue;
    doc.users[username] = {
      username,
      passwordHash: record.passwordHash || null,
      createdAt: record.createdAt || nowIso(),
      preferences: record.preferences || { name: username, theme: 'light' },
      failedLogins: 0,
      lockedUntil: null,
      lastLoginAt: null
    };
    for (const mood of record.moodHistory || []) {
      const id = newId();
      doc.moods[id] = Object.assign({ id, username }, mood, {
        createdAt: mood.timestamp || mood.createdAt || nowIso()
      });
    }
    for (const entry of record.journalEntries || []) {
      const id = entry.id || newId();
      doc.journals[id] = Object.assign({}, entry, { id, username });
    }
    imported += 1;
  }
  return imported > 0;
}

function createJsonRepository({ file, legacyFile } = {}) {
  const store = createJsonStore({
    file,
    legacyFile,
    onCreate: legacyFile
      ? (doc) => {
          if (importLegacyUsers(doc, legacyFile)) {
            require('../observability/logger').info('storage.migrated', { from: legacyFile });
          }
        }
      : undefined
  });

  const users = {
    async create({ username, passwordHash, preferences } = {}) {
      return store.mutate((doc) => {
        if (doc.users[username]) return null;
        const record = {
          username,
          passwordHash,
          createdAt: nowIso(),
          preferences: preferences || { name: username, theme: 'light' },
          failedLogins: 0,
          lockedUntil: null,
          lastLoginAt: null
        };
        doc.users[username] = record;
        return copy(record);
      });
    },

    async findByUsername(username) {
      const record = store.read().users[username];
      return record ? copy(record) : null;
    },

    /**
     * Atomic read-modify-write on one user record. `mutator` returns a patch; when
     * it returns nothing the record is written back unchanged.
     */
    async update(username, mutator) {
      // `mutate` awaits the unit it is given, so this callback is async: the
      // contract allows `mutator` to be async (see src/storage/index.js).
      return store.mutate(async (doc) => {
        const record = doc.users[username];
        if (!record) return null;
        const patch = (await mutator(copy(record))) || {};
        Object.assign(record, patch, { username: record.username });
        return copy(record);
      });
    },

    async remove(username) {
      return store.mutate((doc) => {
        const existed = Boolean(doc.users[username]);
        delete doc.users[username];
        /**
         * The JSON format cannot express a foreign-key cascade, so every owned
         * record is removed explicitly. Anonymous conversations belong to no
         * account and are left to the retention schedule.
         */
        for (const collection of [doc.moods, doc.journals]) {
          for (const [id, item] of Object.entries(collection)) {
            if (item.username === username) delete collection[id];
          }
        }
        for (const [id, conversation] of Object.entries(doc.conversations)) {
          if (conversation.username === username) delete doc.conversations[id];
        }
        return existed;
      });
    }
  };

  const moods = {
    async add({ username, value, energy, stress, sleepQuality } = {}) {
      return store.mutate((doc) => {
        const id = newId();
        const entry = {
          id,
          username,
          value,
          energy: energy === undefined ? null : energy,
          stress: stress === undefined ? null : stress,
          sleepQuality: sleepQuality === undefined ? null : sleepQuality,
          createdAt: nowIso()
        };
        doc.moods[id] = entry;
        return copy(entry);
      });
    },

    async list(username) {
      return copy(
        Object.values(store.read().moods)
          .filter((m) => m.username === username)
          .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      );
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      return store.mutate((doc) => {
        let removed = 0;
        for (const [id, entry] of Object.entries(doc.moods)) {
          if (new Date(entry.createdAt).getTime() >= cutoff) continue;
          delete doc.moods[id];
          removed += 1;
        }
        return removed;
      });
    }
  };

  const journals = {
    async add({ username, text, prompt, mood } = {}) {
      return store.mutate((doc) => {
        const id = newId();
        const entry = {
          id,
          username,
          text,
          prompt: prompt === undefined ? null : prompt,
          mood: mood === undefined ? null : mood,
          createdAt: nowIso()
        };
        doc.journals[id] = entry;
        return copy(entry);
      });
    },

    /** Newest first, which is the order the dashboard renders. */
    async list(username, { limit } = {}) {
      const all = Object.values(store.read().journals)
        .filter((j) => j.username === username)
        .sort(byNewest);
      return copy(limit ? all.slice(0, limit) : all);
    },

    async remove(username, id) {
      return store.mutate((doc) => {
        const entry = doc.journals[id];
        if (!entry || entry.username !== username) return false;
        delete doc.journals[id];
        return true;
      });
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      return store.mutate((doc) => {
        let removed = 0;
        for (const [id, entry] of Object.entries(doc.journals)) {
          if (new Date(entry.createdAt).getTime() >= cutoff) continue;
          delete doc.journals[id];
          removed += 1;
        }
        return removed;
      });
    }
  };

  const conversations = {
    async ensure({ sessionId, username = null, metadata = {} } = {}) {
      return store.mutate((doc) => {
        const existing = doc.conversations[sessionId];
        if (existing) {
          existing.lastSeenAt = nowIso();
          if (username && !existing.username) existing.username = username;
          return copy(existing);
        }
        const record = {
          id: sessionId,
          username: username || null,
          createdAt: nowIso(),
          lastSeenAt: nowIso(),
          metadata: metadata || {},
          messages: []
        };
        doc.conversations[sessionId] = record;
        return copy(record);
      });
    },

    async appendMessage({ sessionId, username = null, role, content, riskLevel, pathway } = {}) {
      return store.mutate((doc) => {
        let conversation = doc.conversations[sessionId];
        if (!conversation) {
          conversation = {
            id: sessionId,
            username: username || null,
            createdAt: nowIso(),
            lastSeenAt: nowIso(),
            metadata: {},
            messages: []
          };
          doc.conversations[sessionId] = conversation;
        }
        if (username && !conversation.username) conversation.username = username;
        conversation.lastSeenAt = nowIso();
        /**
         * `storeMessageText=false` keeps the derived record (role, risk level,
         * pathway, timestamps) and drops the content. That is the difference
         * between a record that a conversation happened and a record of what was
         * said in it.
         */
        const stored = config.privacy.storeMessageText ? content : null;
        const message = {
          id: newId(),
          role,
          content: stored === null ? null : String(stored).slice(0, config.limits.messageMaxChars * 2),
          riskLevel: riskLevel || 'unknown',
          pathway: pathway || null,
          createdAt: nowIso()
        };
        conversation.messages = pruneMessages([...conversation.messages, message]);
        return copy(message);
      });
    },

    async get(sessionId) {
      const conversation = store.read().conversations[sessionId];
      return conversation ? copy(conversation) : null;
    },

    async listForUser(username, { limit = 50 } = {}) {
      const all = Object.values(store.read().conversations)
        .filter((c) => c.username === username)
        .sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
      return copy(all.slice(0, limit));
    },

    async remove(sessionId, username) {
      return store.mutate((doc) => {
        const conversation = doc.conversations[sessionId];
        if (!conversation) return false;
        // Owner-scoped: knowing the id is not authorisation.
        if (username !== undefined && conversation.username !== username) return false;
        delete doc.conversations[sessionId];
        return true;
      });
    },

    /** Retention sweep. `days <= 0` keeps everything. */
    async purgeOlderThan(days, { roles } = {}) {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      return store.mutate((doc) => {
        let removed = 0;
        for (const [id, conversation] of Object.entries(doc.conversations)) {
          if (new Date(conversation.lastSeenAt).getTime() >= cutoff) continue;
          if (!roles) {
            delete doc.conversations[id];
            removed += 1;
            continue;
          }
          // Partial purge: keep the derived record, drop the requested content.
          const before = conversation.messages.length;
          conversation.messages = conversation.messages.filter((m) => !roles.includes(m.role));
          removed += before - conversation.messages.length;
        }
        return removed;
      });
    }
  };

  const audit = {
    async record(entry = {}) {
      return store.mutate((doc) => {
        const event = {
          id: newId(),
          actor: entry.actor || null,
          action: entry.action,
          outcome: entry.outcome || 'ok',
          target: entry.target || null,
          ipMasked: entry.ipMasked || null,
          createdAt: nowIso()
        };
        doc.auditEvents.push(event);
        const days = config.privacy.retention.safetyEventsDays;
        if (days > 0) {
          const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
          const kept = doc.auditEvents.filter((e) => new Date(e.createdAt).getTime() >= cutoff);
          if (kept.length !== doc.auditEvents.length) doc.auditEvents = kept;
        }
        return copy(event);
      });
    },

    async list({ limit = 100 } = {}) {
      return copy(store.read().auditEvents.slice(-limit).reverse());
    },

    async purgeOlderThan(days) {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      return store.mutate((doc) => {
        const before = doc.auditEvents.length;
        doc.auditEvents = doc.auditEvents.filter((e) => new Date(e.createdAt).getTime() >= cutoff);
        return before - doc.auditEvents.length;
      });
    }
  };

  return {
    driver: 'json',
    users,
    moods,
    journals,
    conversations,
    audit,
    flush: () => store.flush(),
    async close() {
      await store.flush();
    },
    store
  };
}

module.exports = { createJsonRepository };