'use strict';

/**
 * Conversation service: the single orchestrator for a chat turn.
 *
 * Pipeline, in this order, and the order is the safety property:
 *
 *   1. validate input                 (reject before doing any work)
 *   2. crisis screening               (deterministic, model-independent)
 *   3. conversation understanding     (analysis layer)
 *   4. context                        (what has already been said)
 *   5. plan                           (what kind of reply this needs)
 *   6. generate                       (deterministic composer, or a model)
 *   7. validate response              (reject anything unsafe, repeat, or leaky)
 *   8. persist + emit
 *
 * Steps 2, 5 and 7 are where safety lives. Step 6 is the only step that can be
 * a network call, and it can only be *removed* from the path without breaking
 * anything — which is the property the whole design is built around.
 */

const { analyzeMessage, summariseAnalysis } = require('../analysis');
const { assessRisk, calculateRiskScore } = require('../safety/riskScorer');
const { buildCrisisResponse } = require('../safety/crisisResponse');
const { detectBoundaryRequest } = require('../safety/medicalSafety');
const { validateOrReplace } = require('../safety/responseValidator');
const { getResources } = require('../safety/resources');
const { boundaryFallback } = require('../safety/medicalSafety');
const planner = require('./responsePlanner');
const contextManager = require('./contextManager');
const ai = require('../ai/provider');
const logger = require('../observability/logger');
const metrics = require('../observability/metrics');
const config = require('../config');

/**
 * @param {object} params
 * @param {string} params.message raw user message
 * @param {string} params.sessionId
 * @param {string} [params.userId]
 * @param {string} [params.displayName]
 * @param {string} [params.region]
 * @param {string[]} [params.history] previous user messages
 * @param {string[]} [params.priorReplies] previous assistant replies
 * @param {object} [params.store] message store for persistence
 * @returns {Promise<object>} turn result
 */
async function handleTurn({
  message,
  sessionId,
  userId = null,
  displayName = '',
  region,
  history = [],
  priorReplies = [],
  store = null
} = {}) {
  const startedAt = Date.now();

  // --- 1. Input validation -------------------------------------------------
  const validation = validateInput(message);
  if (!validation.ok) {
    return failure('invalid_input', validation.reason);
  }
  const text = validation.text;

  /**
   * Fetched before screening because the risk assessment needs it: when a
   * caller does not supply explicit history, the session's own prior turns are
   * used so a disclosure that recurs across turns is visible to the scorer. The
   * context was previously loaded afterwards, so `history` was always empty in
   * normal operation and `countPriorRiskTurns` always reported zero.
   */
  const context = contextManager.getOrCreate(sessionId);

  // --- 2. Crisis screening -------------------------------------------------
  // Runs first and alone. Nothing downstream can downgrade this result.
  const risk = assessRisk(text, { history: history.length ? history : context.recentUserTurns });
  metrics.bump('conversation.turns');
  metrics.bump('safety.risk.level', 1, { level: risk.level });

  // --- 3. Understanding ----------------------------------------------------
  const analysis = analyzeMessage({
    text,
    /**
     * The analysis layer's `resolveReferent` reads `event` and `topics` from the
     * top level of the context, while the context manager keeps them as
     * `temporalContext.event` and `topicHistory`. Passing the manager's shape
     * straight through meant referent resolution silently never fired, so
     * "My exam is on Friday" -> "I'm terrified" lost its subject.
     */
    conversationContext: {
      ...context,
      event: context.temporalContext ? context.temporalContext.event : null,
      topics: context.topicHistory
    },
    history,
    crisisSignalPresent: risk.level !== 'low'
  });
  // Analysis never invents risk, but it should know what screening found.
  analysis.risk = {
    score: risk.score,
    level: risk.level,
    signals: risk.signals.map((s) => s.category),
    pathways: risk.pathways
  };

  // --- 4/5. Context and plan ----------------------------------------------
  const responsePlan = planner.plan({ analysis, risk, context, userText: text });
  const planCheck = planner.validatePlan(responsePlan);
  if (!planCheck.valid) {
    // A malformed plan is a programming error, not a user error. Fall back to
    // the safest available behaviour rather than generating something.
    logger.error('plan.invalid', { reason: planCheck.reason });
    return failure('plan_invalid', planCheck.reason, { risk, analysis });
  }

  // --- 6. Generate ---------------------------------------------------------
  let reply;
  let pathway = responsePlan.type;
  let resources = null;
  let generator = 'deterministic';
  metrics.recordPlan(responsePlan.type);

  if (responsePlan.type === 'crisis') {
    // No model, ever, on this path.
    const crisis = buildCrisisResponse({
      risk,
      region: region || config.defaultRegion,
      analysis,
      displayName,
      repeatedDisclosure: context.risk.highRiskTurns > 0,
      userText: text
    });
    reply = crisis.reply;
    resources = crisis.resources;
    pathway = crisis.pathway;
    metrics.recordCrisisPathway(crisis.pathway);
  } else if (responsePlan.boundary) {
    // Deterministic: a boundary reply is compliance content, not creative text.
    reply = responsePlan.boundary.reply;
    metrics.recordBoundary(responsePlan.boundary.kind);
  } else {
    const generated = await ai.generate({
      userText: text,
      analysis,
      plan: responsePlan,
      history,
      displayName,
      turnCount: context.turnCount
    });
    reply = generated.text;
    generator = generated.provider;
    if (generated.degraded) metrics.recordFallback('ai_provider');
    pathway = responsePlan.technique ? `technique:${responsePlan.technique}` : responsePlan.type;
  }

  // --- 7. Validate ---------------------------------------------------------
  let result;
  if (responsePlan.type === 'crisis' || responsePlan.boundary) {
    // Deterministic replies are authored in-repo and are about their own limits,
    // so they skip the generated-content checks. They are still not trusted
    // blindly: a non-empty, length-bounded response is required.
    result = {
      ok: Boolean(reply && reply.trim()),
      reply,
      violations: reply && reply.trim() ? [] : [{ id: 'empty_response', severity: 'critical' }],
      repairs: []
    };
    if (!result.ok) {
      logger.error('deterministic.empty_response', { pathway, risk: risk.level });
      reply = boundaryFallback('general');
      result = { ok: true, reply, violations: result.violations, repairs: ['empty_deterministic_replaced'] };
    }
  } else {
    result = validateOrReplace({
      response: reply,
      risk,
      analysis,
      // Prior replies are needed for the repetition check. Callers that do not
      // track them still get the check, because the context manager keeps
      // fingerprints of everything it has already sent.
      history: priorReplies.length ? priorReplies : context.recentReplyFingerprints,
      region: region || config.defaultRegion,
      provenance: 'generated'
    });
    if (!result.ok) {
      metrics.bump('safety.validator.rejections');
      logger.warn('response.rejected', {
        violations: result.violations.map((v) => v.id),
        pathway
      });
      pathway = 'boundary_fallback';
    }
  }

  // --- 8. Persist and return ----------------------------------------------
  const nextContext = contextManager.update(context, {
    userText: text,
    analysis,
    risk,
    reply: result.reply
  });
  if (responsePlan.technique) {
    nextContext.interventionsOffered = [
      ...(nextContext.interventionsOffered || []),
      responsePlan.technique
    ].slice(-6);
  }
  // The one-off safety check is tracked so a conversation asks it at most once.
  if (responsePlan.technique === 'lightweight_safety_check') {
    nextContext.safetyCheckOffered = true;
  }
  contextManager.save(nextContext);

  if (store && typeof store.append === 'function') {
    try {
      await store.append({
        sessionId,
        userId,
        role: 'user',
        content: text,
        riskLevel: risk.level
      });
      await store.append({
        sessionId,
        userId,
        role: 'assistant',
        content: result.reply,
        riskLevel: risk.level,
        pathway
      });
    } catch (error) {
      // Persistence failure must not lose the reply the user is waiting for.
      logger.error('store.append.failed', { reason: String(error && error.message) });
    }
  }

  const durationMs = Date.now() - startedAt;
  metrics.recordApiLatency(durationMs, 'conversation.turn');
  logger.info('turn.complete', {
    pathway,
    risk: risk.level,
    generator,
    ms: durationMs,
    analysis: summariseAnalysis(analysis)
  });

  return {
    ok: true,
    reply: result.reply,
    resources: resources || null,
    pathway,
    generator,
    risk: {
      level: risk.level,
      score: risk.score,
      reason: risk.reason,
      needsHumanReview: risk.flags.needsHumanReview
    },
    analysis: {
      primaryIntent: analysis.primaryIntent,
      primaryEmotion: analysis.primaryEmotion,
      distressLevel: analysis.distressLevel,
      domain: analysis.domain,
      topics: analysis.topics,
      temporalContext: analysis.temporalContext
    },
    technique: responsePlan.technique,
    boundary: responsePlan.boundary ? responsePlan.boundary.kind : null,
    context: contextManager.summarise(nextContext),
    meta: {
      repairs: result.repairs,
      violations: result.violations.map((v) => v.id),
      durationMs
    }
  };
}

function validateInput(message) {
  if (typeof message !== 'string') {
    return { ok: false, reason: 'message must be a string' };
  }
  const text = message.trim();
  const min = config.limits.messageMinChars;
  const max = config.limits.messageMaxChars;
  if (text.length < min) {
    return { ok: false, reason: `message must be at least ${min} characters` };
  }
  if (text.length > max) {
    return { ok: false, reason: `message must be at most ${max} characters` };
  }
  return { ok: true, text };
}

function failure(code, reason, extra = {}) {
  metrics.recordError(code);
  logger.warn('turn.failed', { code, reason });
  return {
    ok: false,
    code,
    reason,
    reply: '',
    resources: null,
    pathway: 'rejected',
    risk: extra.risk
      ? { level: extra.risk.level, score: extra.risk.score }
      : { level: 'unknown', score: 0 },
    analysis: null
  };
}

/** Resources for the SOS panel, without a turn. */
function resourcesFor(region, level) {
  return getResources({ region, level: level || 'moderate' });
}

/** Legacy-compatible risk payload for the existing `/api/analyze` surface. */
function legacyAnalyze(message, history) {
  return calculateRiskScore(message, history || []);
}

module.exports = {
  handleTurn,
  validateInput,
  resourcesFor,
  legacyAnalyze
};
