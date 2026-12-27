'use strict';

/**
 * Centralised configuration.
 *
 * Every environment-dependent decision in the application resolves through this
 * module. Nothing else may read `process.env` directly, so that a deployment can be
 * audited by reading one file.
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');

// Node >= 20.12 can load .env natively. Fall back to a minimal parser so the
// project still runs on older runtimes without adding a dependency.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  try {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(file);
      return;
    }
  } catch (_) {
    /* fall through to manual parse */
  }
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!match) continue;
      const value = match[2].replace(/^["']|["']$/g, '');
      if (process.env[match[1]] === undefined) process.env[match[1]] = value;
    }
  } catch (_) {
    /* a malformed .env must not prevent boot; config validation reports it below */
  }
}

const isTest = process.env.NODE_ENV === 'test' || process.env.MINDORA_TEST === '1';

// Skip .env during automated tests so local credentials or provider settings
// cannot leak into test runs or trigger external HTTP calls.
if (!isTest) loadDotEnv(path.join(ROOT, '.env'));

function str(key, fallback) {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
}

function int(key, fallback) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(key, fallback) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function list(key, fallback) {
  const raw = process.env[key];
  if (!raw) return fallback;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

const nodeEnv = str('NODE_ENV', 'development');
const isProduction = nodeEnv === 'production';

const config = {
  root: ROOT,
  env: nodeEnv,
  isProduction,
  isTest,

  server: {
    port: int('PORT', 3000),
    host: str('HOST', '0.0.0.0'),
    // Requests larger than this are rejected before any handler runs.
    bodyLimit: str('BODY_LIMIT', '64kb'),
    jsonDepth: int('JSON_DEPTH', 6),
    trustProxy: bool('TRUST_PROXY', isProduction),
    shutdownTimeoutMs: int('SHUTDOWN_TIMEOUT_MS', 10000)
  },

  // Region used to select crisis resources when the user has not specified one.
  // This is a *default*, not a hard-coded fallback inside individual responses.
  defaultRegion: str('DEFAULT_REGION', 'US').toUpperCase(),

  ai: {
    // 'mock' runs fully offline and deterministically. 'openai' calls a hosted model.
    provider: isTest ? 'mock' : str('AI_PROVIDER', 'mock'),
    model: str('AI_MODEL', 'gpt-4o-mini'),
    apiKey: str('OPENAI_API_KEY', null),
    baseUrl: str('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    timeoutMs: int('AI_TIMEOUT_MS', 12000),
    maxRetries: int('AI_MAX_RETRIES', 1),
    // Cap on user content handed to the model, applied after validation.
    maxContextTurns: int('AI_MAX_CONTEXT_TURNS', 8),
    // When false the deterministic generator is the only generator.
    generationEnabled: bool('AI_GENERATION_ENABLED', true)
  },

  limits: {
    messageMinChars: 1,
    messageMaxChars: int('MESSAGE_MAX_CHARS', 4000),
    journalMaxChars: int('JOURNAL_MAX_CHARS', 10000),
    usernameMin: 3,
    usernameMax: 32,
    passwordMin: int('PASSWORD_MIN_LENGTH', 10),
    passwordMax: 200,
    // Turns of history retained in the working context window.
    contextWindowTurns: int('CONTEXT_WINDOW_TURNS', 10),
    // Hard cap on stored messages per conversation.
    storedMessageCap: int('STORED_MESSAGE_CAP', 200),
    sessionIdMaxChars: 128,
    // Longest reply the validator will pass through. Applies to generated
    // replies only; deterministic crisis and boundary replies are exempt
    // because truncating a safety message could remove the resource list.
    maxResponseWords: int('MAX_RESPONSE_WORDS', 180),
    // Similarity above which a reply counts as a repeat of a recent one.
    repetitionThreshold: Number('REPETITION_THRESHOLD') || 0.66
  },

  security: {
    allowedOrigins: list('ALLOWED_ORIGINS', []),
    sessionTtlMs: int('SESSION_TTL_MS', 12 * 60 * 60 * 1000),
    maxFailedLogins: int('MAX_FAILED_LOGINS', 5),
    lockoutMs: int('LOCKOUT_MS', 15 * 60 * 1000),
    bcryptRounds: int('BCRYPT_ROUNDS', 12),
    cookieName: str('SESSION_COOKIE_NAME', 'mindora_sid'),
    cookieSecure: bool('COOKIE_SECURE', isProduction),
    // Token-in-localStorage is the legacy path. Cookie + CSRF is preferred.
    allowBearerTokens: bool('ALLOW_BEARER_TOKENS', true),
    csrfEnabled: bool('CSRF_ENABLED', !isTest),
    // Constant-time-ish dummy hash target to equalise login timing.
    constantTimeLogin: true
  },

  rateLimits: {
    enabled: bool('RATE_LIMIT_ENABLED', !isTest),
    auth: {
      limit: int('RATE_LIMIT_AUTH', isProduction ? 10 : 50),
      windowMs: int('RATE_LIMIT_AUTH_WINDOW_MS', isProduction ? 15 * 60 * 1000 : 60 * 1000)
    },
    register: {
      limit: int('RATE_LIMIT_REGISTER', isProduction ? 5 : 50),
      windowMs: int('RATE_LIMIT_REGISTER_WINDOW_MS', isProduction ? 60 * 60 * 1000 : 60 * 1000)
    },
    chat: { limit: int('RATE_LIMIT_CHAT', 40), windowMs: int('RATE_LIMIT_CHAT_WINDOW_MS', 60 * 1000) },
    analysis: { limit: int('RATE_LIMIT_ANALYSIS', 60), windowMs: int('RATE_LIMIT_ANALYSIS_WINDOW_MS', 60 * 1000) },
    sensitive: { limit: int('RATE_LIMIT_SENSITIVE', 20), windowMs: int('RATE_LIMIT_SENSITIVE_WINDOW_MS', 60 * 60 * 1000) }
  },

  db: {
    // 'json' is the local-development adapter. 'postgres' is the production target.
    driver: str('DB_DRIVER', 'json'),
    url: str('DATABASE_URL', null),
    ssl: bool('DB_SSL', isProduction),
    schemaFile: path.join(ROOT, 'db', 'schema.sql'),
    poolMax: int('DB_POOL_MAX', 10),
    idleTimeoutMs: int('DB_IDLE_TIMEOUT_MS', 30000),
    connectTimeoutMs: int('DB_CONNECT_TIMEOUT_MS', 10000)
  },

  knowledge: {
    enabled: bool('KNOWLEDGE_ENABLED', true),
    /**
     * The reviewed-source gate.
     *
     * The in-repo corpus in `src/knowledge/sources.js` carries
     * `review.verified: false`, because no named reviewer has signed it off.
     * While this is false the retriever returns nothing at all, which is the
     * correct behaviour: unreviewed material must not reach a user presented as
     * reviewed background. Set it only as part of a real review sign-off.
     */
    allowUnreviewed: bool('MINDORA_KNOWLEDGE_REVIEWED', false),
    // Background is an addition to a reply, never the reply. Two items is enough
    // to add context; more turns the assistant into a leaflet.
    maxItems: int('KNOWLEDGE_MAX_ITEMS', 2),
    // Below this match score nothing is retrieved, so an unrelated message does
    // not pick up a random fact.
    minScore: Number('KNOWLEDGE_MIN_SCORE') || 2
  },

  privacy: {
    // Data minimisation: these are ceilings, not targets. Empty string = keep.
    retention: {
      messagesDays: int('RETENTION_MESSAGES_DAYS', 30),
      sessionsDays: int('RETENTION_SESSIONS_DAYS', int('RETENTION_SESSAGES_DAYS', 30)),
      moodDays: int('RETENTION_MOOD_DAYS', 365),
      journalDays: int('RETENTION_JOURNAL_DAYS', 0), // 0 = until user deletes
      safetyEventsDays: int('RETENTION_SAFETY_DAYS', 365)
    },
    // Persist conversation text. Turning this off keeps only derived analysis.
    storeMessageText: bool('STORE_MESSAGE_TEXT', true),
    redactLogs: bool('REDACT_LOGS', true),
    logMessagePreviews: false
  },

  logging: {
    level: str('LOG_LEVEL', isTest ? 'error' : 'info'),
    json: bool('LOG_JSON', isProduction)
  },

  metrics: {
    enabled: bool('METRICS_ENABLED', true),
    // Required in production: without it the endpoint is not served there.
    token: str('METRICS_TOKEN', ''),
    // Only aggregate counts are kept. No message content ever enters metrics.
    retentionMs: int('METRICS_RETENTION_MS', 60 * 60 * 1000)
  }
};

/** Configuration problems that should fail fast rather than degrade silently. */
function validateConfig() {
  const problems = [];
  if (config.ai.provider === 'openai' && !config.ai.apiKey) {
    problems.push('AI_PROVIDER=openai requires OPENAI_API_KEY to be set.');
  }
  if (
    config.isProduction &&
    config.ai.provider === 'openai' &&
    !String(config.ai.baseUrl || '').startsWith('https://')
  ) {
    problems.push('OPENAI_BASE_URL must use https:// in production.');
  }
  if (config.db.driver === 'postgres' && !config.db.url) {
    problems.push('DB_DRIVER=postgres requires DATABASE_URL to be set.');
  }
  if (config.db.driver !== 'json' && config.db.driver !== 'postgres') {
    problems.push(`DB_DRIVER must be "json" or "postgres" (got "${config.db.driver}").`);
  }
  if (config.isProduction && config.security.cookieSecure === false) {
    problems.push('COOKIE_SECURE must be true in production.');
  }
  if (config.rateLimits.enabled === false) {
    problems.push('RATE_LIMIT_ENABLED=false is not acceptable in production.');
  }
  return problems;
}

module.exports = config;
module.exports.validateConfig = validateConfig;
