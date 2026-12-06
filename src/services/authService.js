'use strict';

/**
 * Account, session and user-data service.
 *
 * Replaces `src/auth.js`, which mixed five concerns in one file and stored
 * everything in a single plaintext JSON blob rewritten on every write. The
 * behaviour the HTTP layer needs is unchanged — the response shapes the frontend
 * reads are the same — but the storage, the credential handling and the failure
 * modes are different:
 *
 *   * passwords hashed with `config.security.bcryptRounds` (12) and transparently
 *     rehashed on login when the stored cost is lower;
 *   * a constant-time comparison path so a missing user is indistinguishable from
 *     a wrong password by response time;
 *   * progressive lockout after `config.security.maxFailedLogins` failures, which
 *     is what makes unlimited password guessing impractical;
 *   * storage through the repository interface, so the driver is a deployment
 *     decision rather than a code change;
 *   * every sensitive action written to the audit trail.
 *
 * Nothing here returns a password hash. `publicUser` is the only shape that leaves
 * this module for a client.
 */

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../observability/logger');
const { ACTIONS } = require('../observability/audit');

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;

/**
 * A deliberately short list. It exists to make the *most* obvious choices
 * impossible, not to be a strength estimator — bcrypt plus a 10-character floor
 * does the real work.
 */
const OBVIOUS_PASSWORDS = new Set([
  'password12',
  'password123',
  '1234567890',
  'qwertyuiop',
  'letmein123',
  'iloveyou12',
  'mindora123',
  'welcome123'
]);

let dummyHash = null;

/** A real hash of a random value, compared against to equalise login timing. */
function getDummyHash(rounds) {
  if (!dummyHash) {
    dummyHash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), rounds);
  }
  return dummyHash;
}

function normaliseUsername(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function validateCredentials(username, password) {
  if (!USERNAME_PATTERN.test(username)) {
    return {
      ok: false,
      message: 'Username must be 3-32 characters: letters, numbers, dot, dash or underscore.'
    };
  }
  if (typeof password !== 'string' || password.length < config.limits.passwordMin) {
    return {
      ok: false,
      message: `Password must be at least ${config.limits.passwordMin} characters.`
    };
  }
  if (password.length > config.limits.passwordMax) {
    return { ok: false, message: `Password must be at most ${config.limits.passwordMax} characters.` };
  }
  if (OBVIOUS_PASSWORDS.has(password.toLowerCase())) {
    return { ok: false, message: 'That password is too easy to guess. Choose something less common.' };
  }
  if (password.toLowerCase() === username) {
    return { ok: false, message: 'Your password cannot be your username.' };
  }
  return { ok: true };
}

/** The only user shape allowed to reach a client. */
function publicUser(record) {
  if (!record) return null;
  return {
    username: record.username,
    preferences: record.preferences || {},
    createdAt: record.createdAt
  };
}

const PREFERENCE_SCHEMA = {
  name: { type: 'string', max: 60 },
  theme: { type: 'enum', values: ['light', 'dark', 'system'] },
  reducedMotion: { type: 'boolean' },
  crisisRegion: { type: 'region' }
};

function validatePreferences(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'preferences must be an object' };
  }
  const keys = Object.keys(input);
  const unknown = keys.filter((k) => !PREFERENCE_SCHEMA[k]);
  if (unknown.length) {
    return { ok: false, message: `Unknown preference(s): ${unknown.slice(0, 3).join(', ')}` };
  }
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    const rule = PREFERENCE_SCHEMA[key];
    if (rule.type === 'string') {
      if (typeof value !== 'string' || value.length > rule.max) {
        return { ok: false, message: `${key} must be a string of at most ${rule.max} characters` };
      }
      clean[key] = value.trim();
    } else if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, message: `${key} must be true or false` };
      clean[key] = value;
    } else if (rule.type === 'enum') {
      if (!rule.values.includes(value)) {
        return { ok: false, message: `${key} must be one of: ${rule.values.join(', ')}` };
      }
      clean[key] = value;
    } else if (rule.type === 'region') {
      if (typeof value !== 'string' || !/^[A-Za-z]{2}$/.test(value)) {
        return { ok: false, message: 'crisisRegion must be a two-letter country code' };
      }
      clean[key] = value.toUpperCase();
    }
  }
  return { ok: true, value: clean };
}

function validateUsernameOnly(username) {
  return USERNAME_PATTERN.test(username);
}

function createAuthService({ repository, sessionStore, audit, bcryptRounds } = {}) {
  if (!repository || !sessionStore || !audit) {
    throw new Error('createAuthService requires repository, sessionStore and audit');
  }
  const rounds = Number.isFinite(bcryptRounds) ? bcryptRounds : config.security.bcryptRounds;

  async function register({ username: rawUsername, password, ip = null, userAgent = null } = {}) {
    const username = normaliseUsername(rawUsername);
    const validation = validateCredentials(username, password);
    if (!validation.ok) {
      return { ok: false, status: 400, body: { success: false, message: validation.message } };
    }

    const passwordHash = await bcrypt.hash(password, rounds);
    let record = null;
    try {
      record = await repository.users.create({
        username,
        passwordHash,
        preferences: { name: username, theme: 'light' }
      });
    } catch (error) {
      logger.error('auth.create_failed', { reason: error.message });
      return {
        ok: false,
        status: 500,
        body: { success: false, message: 'Could not create that account right now.' }
      };
    }

    if (!record) {
      await audit.record({ action: ACTIONS.REGISTER, outcome: 'denied', target: username, ip });
      return {
        ok: false,
        status: 409,
        body: { success: false, message: 'That username is already taken.' }
      };
    }

    await audit.record({ action: ACTIONS.REGISTER, actor: username, ip });
    return { ok: true, status: 201, body: { success: true, message: 'Account created.', user: publicUser(record) } };
  }

  async function login({ username: rawUsername, password, ip = null, userAgent = null } = {}) {
    const username = normaliseUsername(rawUsername);
    const generic = { success: false, message: 'Invalid username or password.' };
    const record = validateUsernameOnly(username)
      ? await repository.users.findByUsername(username)
      : null;

    const isLocked = Boolean(
      record && record.lockedUntil && new Date(record.lockedUntil).getTime() > Date.now()
    );

    const hash = record ? record.passwordHash : getDummyHash(rounds);
    // Always run the comparison, including for an unknown user: skipping it is
    // what makes an enumeration attack cheap.
    const valid = await bcrypt.compare(typeof password === 'string' ? password : '', hash);

    if (isLocked) {
      await audit.record({ action: ACTIONS.LOGIN_LOCKED, actor: username, outcome: 'denied', ip });
      return {
        ok: false,
        status: 429,
        body: {
          success: false,
          message: 'Too many failed attempts. Try again later.',
          retryAfter: config.security.lockoutMs
        }
      };
    }

    if (!record || !valid) {
      if (record) {
        await repository.users.update(username, (current) => {
          const failedLogins = (current.failedLogins || 0) + 1;
          const patch = { failedLogins };
          if (failedLogins >= config.security.maxFailedLogins) {
            patch.lockedUntil = new Date(Date.now() + config.security.lockoutMs).toISOString();
            patch.failedLogins = 0;
          }
          return patch;
        });
      }
      await audit.record({
        action: ACTIONS.LOGIN_FAILED,
        actor: record ? username : null,
        target: username,
        outcome: 'failure',
        ip
      });
      return { ok: false, status: 401, body: generic };
    }

    // Opportunistic upgrade: a hash written at a lower cost is re-hashed now that
    // the plaintext is available, which is the only moment it can be.
    if (bcrypt.getRounds(hash) < rounds) {
      const rehashed = await bcrypt.hash(password, rounds);
      await repository.users.update(username, () => ({ passwordHash: rehashed }));
    }
    await repository.users.update(username, () => ({
      failedLogins: 0,
      lockedUntil: null,
      lastLoginAt: new Date().toISOString()
    }));

    const session = sessionStore.create(username, { userAgent, ipMasked: audit.maskIp(ip) });
    await audit.record({ action: ACTIONS.LOGIN, actor: username, ip });

    return {
      ok: true,
      status: 200,
      token: session.token,
      body: {
        success: true,
        message: 'Welcome back.',
        token: session.token,
        expiresAt: session.expiresAt,
        user: publicUser(record)
      }
    };
  }

  function logout({ token } = {}) {
    if (token) sessionStore.destroy(token);
  }

  /** @returns {{username: string, session: object}|null} */
  function resolveSession(token) {
    if (!token) return null;
    const session = sessionStore.resolve(token);
    if (!session) return null;
    return { username: session.username, session };
  }

  async function currentUser(username) {
    const record = await repository.users.findByUsername(username);
    return publicUser(record);
  }

  async function updatePreferences(username, input) {
    const clean = validatePreferences(input);
    if (!clean.ok) {
      return { ok: false, status: 400, body: { success: false, message: clean.message } };
    }
    const record = await repository.users.update(username, (current) => ({
      preferences: { ...(current.preferences || {}), ...clean.value }
    }));
    if (!record) {
      return { ok: false, status: 404, body: { success: false, message: 'User not found.' } };
    }
    return { ok: true, status: 200, body: { success: true, preferences: record.preferences } };
  }

  function optionalRating(value, max) {
    if (value === undefined || value === null) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1 || n > max) return undefined;
    return Math.round(n);
  }

  async function saveMood(username, { value, energy, stress, sleepQuality } = {}) {
    const rating = optionalRating(value, 10);
    if (rating === undefined) {
      return { ok: false, status: 400, body: { success: false, message: 'Mood value must be 1-10' } };
    }
    const extras = {
      energy: optionalRating(energy, 10),
      stress: optionalRating(stress, 10),
      sleepQuality: optionalRating(sleepQuality, 10)
    };
    for (const key of Object.keys(extras)) {
      if (extras[key] === undefined) {
        return { ok: false, status: 400, body: { success: false, message: `${key} must be 1-10` } };
      }
    }

    const user = await repository.users.findByUsername(username);
    if (!user) return { ok: false, status: 404, body: { success: false, message: 'User not found.' } };

    await repository.moods.add({ username, value: rating, ...extras });
    const moodHistory = await repository.moods.list(username);
    return { ok: true, status: 200, body: { success: true, moodHistory } };
  }

  async function saveJournal(username, { text, prompt, mood } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, status: 400, body: { success: false, message: 'Journal text is required' } };
    }
    if (text.length > config.limits.journalMaxChars) {
      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          message: `Journal entries are limited to ${config.limits.journalMaxChars} characters`
        }
      };
    }
    const user = await repository.users.findByUsername(username);
    if (!user) return { ok: false, status: 404, body: { success: false, message: 'User not found.' } };

    await repository.journals.add({ username, text: text.trim(), prompt, mood });
    const journalEntries = await repository.journals.list(username);
    return { ok: true, status: 200, body: { success: true, journalEntries } };
  }

  async function deleteJournal(username, id, meta = {}) {
    const removed = await repository.journals.remove(username, id);
    if (!removed) {
      return { ok: false, status: 404, body: { success: false, message: 'Entry not found.' } };
    }
    await audit.record({ action: ACTIONS.JOURNAL_DELETE, actor: username, target: id, ip: meta.ip });
    const journalEntries = await repository.journals.list(username);
    return { ok: true, status: 200, body: { success: true, journalEntries } };
  }

  /** Everything the dashboard needs, assembled from the per-collection lists. */
  async function getUserData(username, { conversations = true } = {}) {
    const record = await repository.users.findByUsername(username);
    if (!record) return null;
    const [moodHistory, journalEntries, sessionList] = await Promise.all([
      repository.moods.list(username),
      repository.journals.list(username),
      conversations ? repository.conversations.listForUser(username) : Promise.resolve([])
    ]);
    return {
      username: record.username,
      preferences: record.preferences || {},
      createdAt: record.createdAt,
      moodHistory,
      journalEntries,
      // The dashboard renders `conversations` as a list; the repository returns
      // full records, so they are reduced to summaries here.
      conversations: sessionList.map((c) => ({
        id: c.id,
        title: c.metadata && c.metadata.title ? c.metadata.title : 'Conversation',
        createdAt: c.createdAt,
        lastSeenAt: c.lastSeenAt,
        messageCount: c.messages ? c.messages.length : 0
      }))
    };
  }

  async function exportUserData(username, meta = {}) {
    const data = await getUserData(username);
    if (!data) return null;
    // The export is the one action that hands over the whole record, so it is
    // logged every time it happens.
    await audit.record({ action: ACTIONS.DATA_EXPORT, actor: username, ip: meta.ip });
    return data;
  }

  async function deleteAccount(username, meta = {}) {
    const removed = await repository.users.remove(username);
    const sessions = sessionStore.destroyForUser(username);
    await audit.record({ action: ACTIONS.ACCOUNT_DELETE, actor: username, ip: meta.ip });
    return { removed, sessions };
  }

  return {
    register,
    login,
    logout,
    resolveSession,
    currentUser,
    updatePreferences,
    saveMood,
    saveJournal,
    deleteJournal,
    getUserData,
    exportUserData,
    deleteAccount,
    publicUser,
    bcryptRounds: rounds
  };
}

module.exports = {
  createAuthService,
  publicUser,
  maskUsername: normaliseUsername,
  USERNAME_PATTERN
};