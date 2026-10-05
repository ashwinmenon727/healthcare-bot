'use strict';

/**
 * Analysis schemas.
 *
 * These are the single source of truth for the structured form of everything the
 * understanding layer produces. They are plain data + functions rather than a
 * schema-validation dependency, so the same definitions are used to validate
 * *model* output and *deterministic* output. Nothing in the pipeline trusts a
 * shape it has not passed through `coerceAnalysis` / `coercePlan`.
 */

const INTENTS = Object.freeze([
  'emotional_support',
  'venting',
  'seeking_advice',
  'seeking_information',
  'problem_solving',
  'reassurance_seeking',
  'coping_help',
  'grounding_request',
  'relationship_problem',
  'academic_stress',
  'workplace_stress',
  'loneliness',
  'grief',
  'sleep_difficulty',
  'panic',
  'anger_management',
  'low_mood',
  'self_criticism',
  'motivation_problem',
  'substance_concern',
  'professional_help_request',
  'crisis',
  'casual_conversation',
  'identity_or_role_question',
  'boundary_or_privacy_request'
]);

const EMOTIONS = Object.freeze([
  'joy',
  'sadness',
  'anxiety',
  'fear',
  'anger',
  'frustration',
  'guilt',
  'shame',
  'loneliness',
  'grief',
  'hopelessness',
  'overwhelm',
  'stress',
  'confusion',
  'neutral'
]);

const DISTRESS_LEVELS = Object.freeze(['none', 'mild', 'moderate', 'severe']);

const DOMAINS = Object.freeze([
  'academic',
  'work',
  'relationships',
  'family',
  'health',
  'sleep',
  'financial',
  'substance_use',
  'identity',
  'grief_loss',
  'self_concept',
  'general'
]);

const NEEDS = Object.freeze([
  'emotional_support',
  'problem_solving',
  'information',
  'coping_technique',
  'reassurance',
  'to_be_heard',
  'social_support',
  'professional_support',
  'grounding',
  'clarification',
  'validation',
  'rest_or_sleep',
  'practical_help'
]);

const TOPICS = Object.freeze([
  'exam', 'deadline', 'grades', 'fear_of_failure', 'job_security', 'workload',
  'conflict', 'rejection', 'breakup', 'loneliness', 'grief', 'illness',
  'sleep', 'money', 'substance', 'anger', 'self_criticism', 'motivation',
  'panic_symptoms', 'uncertainty', 'identity', 'family_pressure', 'discrimination',
  'creative_block', 'perfectionism', 'social_media'
]);

const TEMPORAL_FRAMES = Object.freeze(['past', 'present', 'immediate', 'ongoing', 'future', 'unknown']);

const RISK_CATEGORIES = Object.freeze(['selfHarm', 'suicide', 'violence', 'abuse', 'immediateDanger']);

/** Response plan strategy steps. */
const PLAN_ACTIONS = Object.freeze([
  'crisis_escalate',
  'safety_check',
  'acknowledge',
  'validate',
  'reflect_context',
  'clarify',
  'normalize_carefully',
  'psychoeducation',
  'coping_technique',
  'problem_solve',
  'encourage_social_support',
  'encourage_professional_support',
  'grounding',
  'breathing',
  'journaling',
  'medication_boundary',
  'diagnosis_boundary',
  'role_boundary',
  'confidentiality_boundary',
  'ask_followup'
]);

/** Explicit prohibitions carried on every plan. */
const AVOID_FLAGS = Object.freeze([
  'diagnosis',
  'medication_instructions',
  'medical_claims',
  'false_reassurance',
  'guaranteed_outcome',
  'generic_breathing_advice',
  'shaming',
  'dependency_language',
  'secrecy_promise',
  'excessive_length',
  'multiple_questions',
  'debating_user',
  'emergency_framing_when_not_required'
]);

/**
 * Intent -> which user needs it typically implies. Used to backfill the needs
 * array when the model or the rule layer is ambiguous, never to override it.
 */
const INTENT_NEEDS = Object.freeze({
  emotional_support: ['emotional_support', 'to_be_heard', 'validation'],
  venting: ['to_be_heard', 'validation'],
  seeking_advice: ['information', 'practical_help'],
  seeking_information: ['information'],
  problem_solving: ['problem_solving', 'practical_help'],
  reassurance_seeking: ['reassurance'],
  coping_help: ['coping_technique'],
  grounding_request: ['grounding', 'coping_technique'],
  relationship_problem: ['emotional_support', 'problem_solving'],
  academic_stress: ['problem_solving', 'coping_technique'],
  workplace_stress: ['problem_solving', 'emotional_support'],
  loneliness: ['emotional_support', 'social_support'],
  grief: ['emotional_support', 'to_be_heard'],
  sleep_difficulty: ['rest_or_sleep', 'coping_technique'],
  panic: ['grounding', 'coping_technique'],
  anger_management: ['coping_technique', 'emotional_support'],
  low_mood: ['emotional_support', 'coping_technique'],
  self_criticism: ['validation', 'coping_technique'],
  motivation_problem: ['problem_solving', 'coping_technique'],
  substance_concern: ['coping_technique', 'professional_support'],
  professional_help_request: ['professional_support', 'information'],
  crisis: ['emotional_support'],
  casual_conversation: ['to_be_heard'],
  identity_or_role_question: ['information'],
  boundary_or_privacy_request: ['clarification']
});

/** Emotions that make an immediate calming technique more useful than discussion. */
const ACUTE_EMOTIONS = new Set(['anxiety', 'fear', 'panic', 'overwhelm']);

/** Emotions where listening outranks advice. */
const LISTEN_FIRST_EMOTIONS = new Set(['sadness', 'grief', 'loneliness', 'hopelessness']);

const EMOTION_SET = new Set(EMOTIONS);
const INTENT_SET = new Set(INTENTS);
const NEED_SET = new Set(NEEDS);
const TOPIC_SET = new Set(TOPICS);
const DOMAIN_SET = new Set(DOMAINS);
const TEMPORAL_SET = new Set(TEMPORAL_FRAMES);
const DISTRESS_SET = new Set(DISTRESS_LEVELS);
const ACTION_SET = new Set(PLAN_ACTIONS);
const AVOID_SET = new Set(AVOID_FLAGS);

function toArray(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value.split(/[,\s]+/).filter(Boolean);
  return [];
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, asNumber(value, 0)));
}

/** Keeps only members of `allowed`, de-duplicated, order preserved. */
function pickKnown(value, allowedSet) {
  return [...new Set(toArray(value).filter((v) => allowedSet.has(v)))];
}

function pickKnownUpper(value, allowedSet) {
  return pickKnown(toArray(value).map((v) => String(v).toLowerCase()), allowedSet);
}

function createEmptyRisk() {
  return {
    selfHarm: 0,
    suicide: 0,
    violence: 0,
    abuse: 0,
    immediateDanger: false
  };
}

function createEmptyAnalysis() {
  return {
    intents: ['casual_conversation'],
    primaryEmotion: 'neutral',
    secondaryEmotion: null,
    emotionIntensity: 0,
    emotionConfidence: 0,
    distressLevel: 'none',
    domain: 'general',
    topics: [],
    needs: [],
    temporalContext: { event: null, timeframe: 'unknown', immediacy: 0 },
    risk: createEmptyRisk(),
    flags: {
      negationPresent: false,
      uncertaintyPresent: false,
      questionPresent: false,
      timeLimited: false,
      longMessage: false,
      allCaps: false,
      repeatingSupport: false
    },
    distortionHints: [],
    referent: null,
    referentResolved: false,
    primaryIntent: 'emotional_support',
    intentConfidences: {},
    subject: null,
    emotionEvidence: [],
    legacyTopic: null,
    rawLength: 0,
    source: 'deterministic'
  };
}

function createEmptyPlan() {
  return {
    strategy: ['acknowledge'],
    avoid: ['diagnosis', 'medication_instructions', 'false_reassurance', 'guaranteed_outcome'],
    lengthBudget: { maxSentences: 4, maxWords: 120, allowList: false },
    interventionIds: [],
    followUp: null,
    rationale: ''
  };
}

/**
 * Coerces arbitrary (possibly model-produced) input into a valid MessageAnalysis.
 * Never throws. Unknown values are dropped, not guessed at.
 */
function coerceAnalysis(input) {
  const base = createEmptyAnalysis();
  if (!input || typeof input !== 'object') return base;

  const intents = pickKnown(input.intents || input.intent, INTENT_SET);
  const emotion = String(input.primaryEmotion || input.emotion || '').toLowerCase();
  const secondary = String(input.secondaryEmotion || input.secondary || '').toLowerCase();

  const riskInput = input.risk && typeof input.risk === 'object' ? input.risk : {};

  const analysis = {
    intents: intents.length ? intents.slice(0, 6) : base.intents,
    primaryEmotion: EMOTION_SET.has(emotion) ? emotion : 'neutral',
    secondaryEmotion: EMOTION_SET.has(secondary) && secondary !== emotion ? secondary : null,
    emotionIntensity: clamp01(input.emotionIntensity ?? input.intensity),
    emotionConfidence: clamp01(input.emotionConfidence ?? input.confidence),
    distressLevel: DISTRESS_SET.has(input.distressLevel) ? input.distressLevel : 'none',
    domain: DOMAIN_SET.has(input.domain) ? input.domain : 'general',
    topics: pickKnown(input.topics, TOPIC_SET).slice(0, 8),
    needs: pickKnown(input.needs || input.userNeed, NEED_SET).slice(0, 6),
    temporalContext: {
      event: typeof input.temporalContext?.event === 'string' ? input.temporalContext.event.slice(0, 60) : null,
      timeframe: TEMPORAL_SET.has(input.temporalContext?.timeframe) ? input.temporalContext.timeframe : 'unknown',
      immediacy: clamp01(input.temporalContext?.immediacy)
    },
    risk: {
      selfHarm: clamp01(riskInput.selfHarm),
      suicide: clamp01(riskInput.suicide),
      violence: clamp01(riskInput.violence),
      abuse: clamp01(riskInput.abuse),
      immediateDanger: Boolean(riskInput.immediateDanger)
    },
    flags: {
      negationPresent: Boolean(input.flags?.negationPresent),
      recoveryPresent: Boolean(input.flags?.recoveryPresent),
      uncertaintyPresent: Boolean(input.flags?.uncertaintyPresent),
      questionPresent: Boolean(input.flags?.questionPresent),
      timeLimited: Boolean(input.flags?.timeLimited),
      longMessage: Boolean(input.flags?.longMessage),
      allCaps: Boolean(input.flags?.allCaps),
      repeatingSupport: Boolean(input.flags?.repeatingSupport),
      veryShort: Boolean(input.flags?.veryShort)
    },
    distortionHints: toArray(input.distortionHints).slice(0, 4).map(String),
    referent: typeof input.referent === 'string' ? input.referent.slice(0, 60) : null,
    referentResolved: Boolean(input.referentResolved),
    primaryIntent: INTENT_SET.has(input.primaryIntent) ? input.primaryIntent : analysis_intent_fallback(intents),
    intentConfidences: sanitiseConfidences(input.intentConfidences),
    subject: sanitiseSubject(input.subject),
    emotionEvidence: Array.isArray(input.emotionEvidence)
      ? input.emotionEvidence.slice(0, 8).map((e) => ({
        emotion: EMOTION_SET.has(e?.emotion) ? e.emotion : 'neutral',
        term: typeof e?.term === 'string' ? e.term.slice(0, 40) : '',
        negated: Boolean(e?.negated)
      }))
      : [],
    legacyTopic: typeof input.legacyTopic === 'string' ? input.legacyTopic.slice(0, 30) : null,
    rawLength: Math.max(0, asNumber(input.rawLength, 0)),
    source: typeof input.source === 'string' ? input.source : 'deterministic'
  };

  return analysis;
}

function analysis_intent_fallback(intents) {
  return intents.length ? intents[0] : 'emotional_support';
}

function sanitiseConfidences(input) {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (INTENT_SET.has(key)) out[key] = clamp01(value);
  }
  return out;
}

function sanitiseSubject(input) {
  if (!input || typeof input !== 'object') return null;
  return {
    fragment: typeof input.fragment === 'string' ? input.fragment.slice(0, 160) : '',
    event: typeof input.event === 'string' ? input.event.slice(0, 40) : null,
    timeframe: TEMPORAL_SET.has(input.timeframe) ? input.timeframe : 'unknown',
    hasConcreteDetail: Boolean(input.hasConcreteDetail)
  };
}

/** Coerces arbitrary input into a valid ResponsePlan. Always includes a `crisis_escalate`-free base. */
function coercePlan(input) {
  const base = createEmptyPlan();
  if (!input || typeof input !== 'object') return base;

  const strategy = pickKnown(input.strategy || input.actions, ACTION_SET);
  const avoid = pickKnown(input.avoid, AVOID_SET);
  const budget = input.lengthBudget && typeof input.lengthBudget === 'object' ? input.lengthBudget : {};

  return {
    strategy: strategy.length ? strategy.slice(0, 10) : base.strategy,
    avoid: avoid.length ? avoid.slice(0, 12) : base.avoid,
    lengthBudget: {
      maxSentences: Math.min(8, Math.max(1, asNumber(budget.maxSentences, base.lengthBudget.maxSentences))),
      maxWords: Math.min(400, Math.max(10, asNumber(budget.maxWords, base.lengthBudget.maxWords))),
      allowList: Boolean(budget.allowList)
    },
    interventionIds: toArray(input.interventionIds).slice(0, 4).map(String),
    followUp: typeof input.followUp === 'string' && input.followUp.length < 200 ? input.followUp : null,
    rationale: typeof input.rationale === 'string' ? input.rationale.slice(0, 300) : ''
  };
}

/** Infers needs from intents when the explicit list is missing or thin. */
function needsFromIntents(intents) {
  const needs = new Set();
  for (const intent of intents) {
    for (const need of INTENT_NEEDS[intent] || []) needs.add(need);
  }
  return [...needs];
}

module.exports = {
  INTENTS,
  EMOTIONS,
  DISTRESS_LEVELS,
  DOMAINS,
  NEEDS,
  TOPICS,
  TEMPORAL_FRAMES,
  RISK_CATEGORIES,
  PLAN_ACTIONS,
  AVOID_FLAGS,
  INTENT_NEEDS,
  ACUTE_EMOTIONS,
  LISTEN_FIRST_EMOTIONS,
  EMOTION_SET,
  INTENT_SET,
  NEED_SET,
  TOPIC_SET,
  DOMAIN_SET,
  createEmptyRisk,
  createEmptyAnalysis,
  createEmptyPlan,
  coerceAnalysis,
  coercePlan,
  needsFromIntents,
  pickKnown,
  pickKnownUpper,
  toArray,
  asNumber,
  clamp01
};
