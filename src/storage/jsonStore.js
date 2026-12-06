'use strict';

/**
 * Durable JSON document store (development adapter).
 *
 * The previous implementation rewrote the whole user table on every mutation with
 * no synchronisation, which lost writes whenever two requests overlapped. This
 * store fixes the three defects that actually mattered:
 *
 *   1. **Serialised mutations.** Every read-modify-write runs through one promise
 *      chain, so two concurrent writes cannot interleave and clobber each other.
 *   2. **Atomic persistence.** Writes go to a temporary file, are flushed, and are
 *      then renamed over the target. A crash mid-write leaves the previous
 *      document intact instead of a truncated one.
 *   3. **A versioned document.** Unknown or missing sections are defaulted, so an
 *      older or partially written file cannot crash a boot.
 *
 * It is still a single-file store: O(document) per write, no indexing, no
 * concurrency across processes. That is acceptable for local development and is
 * exactly the limitation the PostgreSQL adapter in `postgresRepository.js` removes.
 * Nothing above this module knows which adapter it is talking to.
 */

const fs = require('fs');
const path = require('path');

const DOC_VERSION = 1;

function emptyDocument() {
  return {
    version: DOC_VERSION,
    users: {},
    moods: {},
    journals: {},
    conversations: {},
    auditEvents: []
  };
}

/** Fills in anything a document written by an older build is missing. */
function normalise(doc) {
  const base = emptyDocument();
  const out = Object.assign(base, doc || {});
  out.version = DOC_VERSION;
  for (const section of ['users', 'moods', 'journals', 'conversations']) {
    out[section] = doc && typeof doc[section] === 'object' && doc[section] ? doc[section] : {};
  }
  out.auditEvents = Array.isArray(doc && doc.auditEvents) ? doc.auditEvents : [];
  return out;
}

/**
 * Imports the legacy `data/users.json` table into the versioned document.
 * Only runs when the new document does not exist yet, so it can never overwrite
 * data written by the current build.
 */
function migrateLegacyUsers(legacyFile) {
  try {
    if (!fs.existsSync(legacyFile)) return null;
    const users = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    if (!users || typeof users !== 'object' || Array.isArray(users)) return null;
    return users;
  } catch (error) {
    return null;
  }
}

function persist(file, doc) {
  const tmp = `${file}.${process.pid}.tmp`;
  const handle = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(handle, JSON.stringify(doc, null, 2), 'utf8');
    // Durability matters more than speed for a file holding this category of data.
    try {
      fs.fsyncSync(handle);
    } catch (_) {
      /* not supported on every platform/filesystem */
    }
  } finally {
    fs.closeSync(handle);
  }
  // Rename is atomic on POSIX and replaces the destination on Windows, so a
  // reader never observes a half-written document.
  fs.renameSync(tmp, file);
}

/**
 * @param {object} options
 * @param {string} options.file path to the JSON document
 * @param {string} [options.legacyFile] older store to import on first boot
 * @param {(doc: object) => void} [options.onCreate] called once, with a fresh
 *   document, when no document exists yet. Used for the legacy import.
 */
function createJsonStore({ file, legacyFile, onCreate } = {}) {
  if (!file) throw new Error('createJsonStore requires a file path');

  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let doc;
  let created = false;
  if (fs.existsSync(file)) {
    try {
      doc = normalise(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (error) {
      /**
       * A corrupt document must not take the process down, and it must not be
       * silently replaced either: the unreadable file is moved aside so a human
       * can inspect it, and the service continues with an empty store.
       */
      const quarantined = `${file}.corrupt`;
      try {
        fs.renameSync(file, quarantined);
      } catch (_) {
        /* best effort */
      }
      doc = emptyDocument();
      created = true;
    }
  } else {
    doc = emptyDocument();
    created = true;
  }

  if (created && typeof onCreate === 'function') {
    onCreate(doc);
    // Persist immediately so a migration is durable before any request runs.
    persist(file, doc);
  } else if (created && legacyFile) {
    // No `onCreate` supplied but a legacy store exists: import it verbatim.
    const legacy = migrateLegacyUsers(legacyFile);
    if (legacy) {
      doc.users = Object.assign({}, legacy);
      persist(file, doc);
    }
  }

  // One chain for the lifetime of the process: `tail` is always the most recent
  // queued unit of work, and every mutation waits for its predecessor to finish.
  let tail = Promise.resolve();

  function enqueue(unit) {
    const next = tail.then(unit, unit);
    // Keep the chain alive even if a unit throws, otherwise one failed write
    // would reject every mutation that follows it.
    tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  return {
    /**
     * Synchronous read of the live document. Callers must treat the result as
     * read-only; mutating it outside `mutate` bypasses persistence.
     */
    read() {
      return doc;
    },

    /**
     * Runs `fn(doc)` with exclusive access, then persists. The returned promise
     * resolves after the write completes, so callers can rely on durability.
     * @template T
     * @param {(doc: object) => T | Promise<T>} fn
     * @returns {Promise<T>}
     */
    mutate(fn) {
      return enqueue(async () => {
        const result = await fn(doc);
        persist(file, doc);
        return result;
      });
    },

    /** Waits for every queued write to reach disk. */
    flush() {
      return tail;
    },

    file
  };
}

module.exports = { createJsonStore, emptyDocument, DOC_VERSION };