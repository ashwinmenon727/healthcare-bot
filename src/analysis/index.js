'use strict';

/**
 * Conversation understanding — the analysis layer's entry point.
 *
 * Produces the structured `MessageAnalysis` for one user turn. It is fully
 * deterministic and offline. A model may later *augment* this object, but the
 * deterministic result is always the floor: if a model fails, times out or
 * returns garbage, this layer is still complete and usable.
 */

const schemas = require('./schemas');
const emotion = require('./emotion');
const intent = require('./intent');
const context = require('./context');
const { detectEmotions, distressLevelFor } = emotion;
const { normalize, round, truncate } = require('../utils/text');

/**
 * @param {object} params
 * @param {string} params.text raw user message
 * @param {object} [params.conversationContext] previous context state (may be null)
 * @param {string[]} [params.history] recent user messages
 * @param {boolean} [params.crisisSignalPresent] informs distress labelling only
 * @returns {object} validated MessageAnalysis
 */
function analyzeMessage({ text, conversationContext = null, history = [], crisisSignalPresent = false } = {}) {
  const raw = typeof text === 'string' ? text : '';
  const presence = context.describePresence(raw);
  const normalized = normalize(raw);

  // --- Emotions ------------------------------------------------------------
  const emotionResult = detectEmotions(raw);

  // --- Intents -------------------------------------------------------------
  const { intents, primary: primaryIntent } = intent.detectIntents(raw);
  const intentList = schemas.pickKnown(intents.map((i) => i.intent), schemas.INTENT_SET);
  const intentConfidences = Object.fromEntries(
    intents.filter((i) => schemas.INTENT_SET.has(i.intent)).map((i) => [i.intent, i.confidence])
  );

  // --- Topics / domain / needs --------------------------------------------
  const topics = intent.detectTopics(raw);
  const domain = intent.detectDomain(raw, topics);
  const needs = intent.detectNeeds(raw, intentList);

  // --- Temporal grounding --------------------------------------------------
  const temporalContext = context.extractTemporalContext(raw);

  // --- Referential continuity ---------------------------------------------
  const referentResult = context.resolveReferent(raw, conversationContext || {});

  // When the current turn has no event of its own but is a short referential
  // turn, carry the previous event forward. This is what makes
  // "My exam is tomorrow" -> "I'm terrified" resolve to the same subject.
  if (!temporalContext.event && referentResult.resolved && referentResult.referent) {
    temporalContext.event = referentResult.referent;
    if (temporalContext.timeframe === 'unknown' && conversationContext?.temporalContext?.timeframe) {
      temporalContext.timeframe = conversationContext.temporalContext.timeframe;
      temporalContext.immediacy = conversationContext.temporalContext.immediacy;
    }
  }

  // --- Distortion hints ----------------------------------------------------
  const distortionHints = context.detectDistortions(raw).map((d) => d.id);

  // --- Distress ------------------------------------------------------------
  const distressLevel = distressLevelFor(emotionResult.primary, emotionResult.intensity, crisisSignalPresent);

  const subject = context.extractSubject(raw, {
    temporalContext,
    topics
  });

  // Detect "I already asked / you already said this" so the bot can vary itself.
  const repeatedSubject =
    history.length > 0 &&
    normalize(history[history.length - 1] || '') === normalized &&
    normalized.length > 12;

  const analysis = {
    intents: intentList.length ? intentList : ['emotional_support'],
    primaryIntent,
    intentConfidences,
    primaryEmotion: emotionResult.primary,
    secondaryEmotion: emotionResult.secondary,
    emotionIntensity: emotionResult.intensity,
    emotionConfidence: emotionResult.confidence,
    distressLevel,
    domain,
    topics,
    needs,
    temporalContext,
    risk: schemas.createEmptyRisk(),
    flags: {
      negationPresent: emotionResult.negationPresent,
      recoveryPresent: emotionResult.recoveryPresent,
      uncertaintyPresent: emotionResult.uncertainty,
      questionPresent: presence.question,
      timeLimited: intent.detectTimeLimited(raw),
      longMessage: presence.wordCount > 80,
      allCaps: presence.allCaps,
      repeatingSupport: repeatedSubject,
      veryShort: presence.wordCount > 0 && presence.wordCount <= 4
    },
    distortionHints,
    referent: referentResult.resolved ? referentResult.referent : null,
    referentResolved: referentResult.resolved,
    subject,
    emotionEvidence: emotionResult.evidence.slice(0, 8),
    legacyTopic: context.legacyTopicFor({ domain, topics }),
    rawLength: raw.length,
    source: 'deterministic'
  };

  return schemas.coerceAnalysis(analysis);
}

/**
 * Merges a model's structured analysis into the deterministic one.
 *
 * The deterministic result is authoritative for anything safety-relevant
 * (negation, temporality, emotion evidence). The model may refine intent,
 * topics, needs and a secondary emotion, and may supply an intensity estimate,
 * but it may not introduce risk values here.
 */
function mergeModelAnalysis(deterministic, modelAnalysis) {
  if (!modelAnalysis || typeof modelAnalysis !== 'object') return deterministic;
  const merged = { ...deterministic };

  const modelIntents = schemas.pickKnown(modelAnalysis.intents || modelAnalysis.intent, schemas.INTENT_SET);
  if (modelIntents.length) {
    const combined = [...deterministic.intents];
    for (const value of modelIntents) if (!combined.includes(value)) combined.push(value);
    merged.intents = combined.slice(0, 6);
  }

  if (schemas.EMOTION_SET.has(modelAnalysis.secondaryEmotion) && modelAnalysis.secondaryEmotion !== merged.primaryEmotion) {
    merged.secondaryEmotion = modelAnalysis.secondaryEmotion;
  }

  const modelTopics = schemas.pickKnown(modelAnalysis.topics, schemas.TOPIC_SET);
  if (modelTopics.length) merged.topics = [...new Set([...merged.topics, ...modelTopics])].slice(0, 8);

  const modelNeeds = schemas.pickKnown(modelAnalysis.needs || modelAnalysis.userNeed, schemas.NEED_SET);
  if (modelNeeds.length) merged.needs = [...new Set([...merged.needs, ...modelNeeds])].slice(0, 6);

  if (schemas.DOMAIN_SET.has(modelAnalysis.domain) && merged.domain === 'general') {
    merged.domain = modelAnalysis.domain;
  }

  if (Number.isFinite(Number(modelAnalysis.emotionIntensity))) {
    const modelIntensity = schemas.clamp01(modelAnalysis.emotionIntensity);
    // The model can raise intensity but not lower it below what the lexicon found.
    merged.emotionIntensity = round(Math.max(merged.emotionIntensity, modelIntensity), 3);
  }

  merged.source = deterministic.source === 'deterministic' ? 'model_augmented' : deterministic.source;
  return schemas.coerceAnalysis(merged);
}

/** Short human-readable summary of an analysis, used for logging (content-free). */
function summariseAnalysis(analysis) {
  return truncate(
    `intent=${analysis.primaryIntent} emotion=${analysis.primaryEmotion}/${analysis.emotionIntensity} ` +
    `distress=${analysis.distressLevel} domain=${analysis.domain} topics=[${analysis.topics.join('|')}] ` +
    `needs=[${analysis.needs.join('|')}] event=${analysis.temporalContext.event}/${analysis.temporalContext.timeframe}`,
    300
  );
}

module.exports = {
  analyzeMessage,
  mergeModelAnalysis,
  summariseAnalysis,
  schemas
};
