'use strict';

/**
 * Conversational context manager.
 *
 * Holds the state a support conversation actually needs, in one place, with
 * explicit retention rules. The original engine had no memory beyond a Map of
 * sessions that nothing read: every turn was answered as if it were the first.
 *
 * Retention: this object holds *derived* state (topic labels, counts, the last
 * few reply fingerprints) and never the full transcript. Message content lives
 * in the message store with its own retention policy. That separation is what
 * makes it possible to shrink or delete a user's data without leaving
 * behavioural traces behind in the context cache.
 */

const config = require('../config');
const { contentTokens, questionsIn, stripBoilerplate } = require('../utils/text');

const MAX_TURNS = config.limits.contextWindowTurns;
const MAX_RECENT_REPLIES = 5;
const MAX_TOPIC_HISTORY = 10;
const IDLE_TIMEOUT_MS = 1000 * 60 * 60 * 2;

function createContext(sessionId) {
  return {
    sessionId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    turnCount: 0,
    // Rolling window of user turns, for pronoun-free referent resolution and
    // for detecting that a user is circling the same thing.
    recentUserTurns: [],
    // Temporal grounding from the most recent turn that had one, so a short
    // referential turn ("I'm terrified") can inherit its subject.
    temporalContext: null,
    // Assistant reply fingerprints (content-free) used to penalise repetition.
    recentReplyFingerprints: [],
    // Topics and events already covered, so the bot does not introduce the
    // same subject twice in a row.
    topicHistory: [],
    eventHistory: [],
    // Topics the user has already been given a technique for.
    interventionsOffered: [],
    // Safety history. Counts only, never content.
    risk: {
      lastLevel: 'low',
      maxLevelSeen: 'low',
      highRiskTurns: 0,
      lastRiskAt: null,
      escalatedAt: null
    },
    // Set when the conversation has ended for any reason.
    closed: false,
    closeReason: null
  };
}

/**
 * Folds a completed turn into the context.
 *
 * @param {object} ctx existing context (created if absent)
 * @param {object} turn
 * @param {string} turn.userText raw user message (not retained beyond the window)
 * @param {object} turn.analysis MessageAnalysis
 * @param {object} turn.risk RiskAssessment
 * @param {string} [turn.reply] assistant reply, fingerprinted then discarded
 * @returns {object} new context object
 */
function update(ctx, { userText, analysis, risk, reply } = {}) {
  const next = { ...(ctx || createContext('unknown')), risk: { ...(ctx && ctx.risk) } };
  next.turnCount += 1;
  next.updatedAt = Date.now();

  if (typeof userText === 'string' && userText.trim()) {
    next.recentUserTurns = [...next.recentUserTurns, userText.slice(0, 400)].slice(-MAX_TURNS);
  }
  if (Array.isArray(analysis && analysis.topics)) {
    for (const topic of analysis.topics) {
      if (topic && !next.topicHistory.includes(topic)) next.topicHistory.push(topic);
    }
    next.topicHistory = next.topicHistory.slice(-MAX_TOPIC_HISTORY);
  }
  const event = analysis && analysis.temporalContext && analysis.temporalContext.event;
  if (event && !next.eventHistory.includes(event)) next.eventHistory.push(event);
  next.eventHistory = next.eventHistory.slice(-MAX_TOPIC_HISTORY);
  /**
   * Retained as its own slot, not derived from eventHistory, because the
   * analysis layer needs the *timeframe and immediacy* of the last grounded
   * event, not just its name. The service passes this back as
   * `conversationContext.temporalContext` on the next turn; without it,
   * "My exam is on Friday" -> "I am terrified" lost its referent.
   */
  if (analysis && analysis.temporalContext) {
    next.temporalContext = {
      event: analysis.temporalContext.event,
      timeframe: analysis.temporalContext.timeframe,
      immediacy: analysis.temporalContext.immediacy
    };
  }

  if (reply) {
    next.recentReplyFingerprints = [
      ...next.recentReplyFingerprints,
      fingerprint(reply)
    ].slice(-MAX_RECENT_REPLIES);
  }

  if (risk) {
    next.risk.lastLevel = risk.level;
    if (rank(risk.level) > rank(next.risk.maxLevelSeen)) {
      next.risk.maxLevelSeen = risk.level;
      if (rank(risk.level) >= rank('high') && !next.risk.escalatedAt) {
        next.risk.escalatedAt = Date.now();
      }
    }
    if (rank(risk.level) >= rank('high')) {
      next.risk.highRiskTurns += 1;
      next.risk.lastRiskAt = Date.now();
    }
  }

  return next;
}

/**
 * Short, non-reversible marker of a reply's shape.
 *
 * `tokens` and `asked` are what make this usable for repetition control. The
 * validator scores a candidate reply by Jaccard overlap against prior replies,
 * and the planner avoids re-asking a question it already asked; both need the
 * *content* of the earlier reply, not just its length. Without them the stored
 * history was silently unusable: the validator filtered every entry out as a
 * non-string and the planner compared a follow-up question against the opening
 * sentence of an old reply, which can never match.
 *
 * Raw reply text is still not retained — only normalised word stems and short
 * question strings, which is the same order of data as `recentUserTurns`.
 */
function fingerprint(reply) {
  const text = String(reply || '');
  const comparable = stripBoilerplate(text);
  return {
    length: text.length,
    words: text.split(/\s+/).filter(Boolean).length,
    questions: (text.match(/\?/g) || []).length,
    hasList: /[•\-*]\s/.test(text),
    opening: comparable.slice(0, 40).toLowerCase(),
    tokens: [...contentTokens(comparable)].sort().slice(0, 60),
    asked: questionsIn(comparable)
  };
}

const ORDER = { low: 0, moderate: 1, high: 2, severe: 3 };

function rank(level) {
  return ORDER[level] === undefined ? 0 : ORDER[level];
}

/** True when the same topic has come up in at least two of the last 3 turns. */
function isCircling(ctx, topic) {
  if (!ctx || !topic) return false;
  const recent = ctx.recentUserTurns.slice(-3);
  if (recent.length < 2) return false;
  const mentions = recent.filter((t) => t.toLowerCase().includes(String(topic).toLowerCase())).length;
  return mentions >= 2;
}

/**
 * True when a reply would open the same way as one already sent.
 *
 * Only openings are compared against openings, and on a prefix long enough to be
 * meaningful. The previous version matched a 12-character prefix in either
 * direction, so "I hear that you" and "I hear how hard" collided and unrelated
 * replies suppressed each other, while a genuinely repeated opening phrased
 * slightly differently slipped through.
 */
function recentlySaid(ctx, openingFragment) {
  if (!ctx || !openingFragment) return false;
  const needle = String(openingFragment).toLowerCase().trim().slice(0, 30);
  if (needle.length < 12) return false;
  return ctx.recentReplyFingerprints.some((f) => f.opening && f.opening.startsWith(needle));
}

/** A short, content-free summary for logs. */
function summarise(ctx) {
  if (!ctx) return 'ctx=none';
  return (
    `turns=${ctx.turnCount} topics=[${ctx.topicHistory.join('|')}] ` +
    `events=[${ctx.eventHistory.join('|')}] maxRisk=${ctx.risk.maxLevelSeen} ` +
    `highRiskTurns=${ctx.risk.highRiskTurns}`
  );
}

function isStale(ctx) {
  if (!ctx || !ctx.updatedAt) return true;
  return Date.now() - ctx.updatedAt > IDLE_TIMEOUT_MS;
}

/** Drops per-user conversational state. Called on logout and on deletion. */
function clear(sessionId) {
  cleared.add(sessionId);
  return true;
}

// In-memory store. The interface deliberately matches the future DB-backed one
// so the service layer does not change when persistence is added.
const sessions = new Map();
const cleared = new Set();

function get(sessionId) {
  if (cleared.has(sessionId)) {
    cleared.delete(sessionId);
    sessions.delete(sessionId);
    return null;
  }
  const existing = sessions.get(sessionId);
  if (!existing) return null;
  if (isStale(existing)) {
    sessions.delete(sessionId);
    return null;
  }
  return existing;
}

function getOrCreate(sessionId) {
  const existing = get(sessionId);
  if (existing) return existing;
  const fresh = createContext(sessionId);
  sessions.set(sessionId, fresh);
  return fresh;
}

function save(ctx) {
  if (ctx && ctx.sessionId) sessions.set(ctx.sessionId, ctx);
  return ctx;
}

/** Total live contexts. Used by the /health endpoint. */
function size() {
  return sessions.size;
}

module.exports = {
  createContext,
  update,
  get,
  getOrCreate,
  save,
  clear,
  size,
  isStale,
  isCircling,
  recentlySaid,
  fingerprint,
  summarise,
  rank,
  MAX_TURNS,
  MAX_RECENT_REPLIES
};
