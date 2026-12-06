'use strict';

/**
 * Response planner.
 *
 * Decides *what kind of answer* this turn needs, before any text is written. The
 * original engine answered by walking a chain of `if (text.includes(...))`
 * statements and returning the first template that matched, which is why it
 * answered "I'm fine" with crisis content and "This homework is killing me"
 * with a lecture about valuing education.
 *
 * The plan is a data object, not a string. That separation is what lets the
 * service layer apply safety checks to the *plan* and the validator apply them
 * to the *text*, independently.
 *
 * Precedence is fixed and deliberate:
 *   crisis > medical boundary > clinical boundary > technique > information >
 *   reflection
 * A technique is never delivered to a user in crisis, and a technique is never
 * delivered in place of a referral when a clinician is what's actually needed.
 */

const interventions = require('../interventions');
const { detectBoundaryRequest, isSubstanceQuery, mentionsClinician } = require('../safety/medicalSafety');
const { normalize, matchesAny } = require('../utils/text');

const RESPONSE_TYPES = [
  'crisis',
  'medical_boundary',
  'clinical_boundary',
  'substance',
  'technique',
  'information',
  'greeting',
  'reflection'
];

/** Questions chosen by what the analysis says the user needs, one only. */
const FOLLOW_UPS = {
  low_mood: [
    'How long has it been sitting like this?',
    'Is there a part of today that was the hardest?',
    'What has the last week actually been like?'
  ],
  anxiety: [
    'What is the part you keep coming back to?',
    'Is it mostly about something specific, or more of a general dread?',
    'What does it feel like in your body when it gets loud?'
  ],
  academic_stress: [
    'Is it the workload, the pressure to do well, or the uncertainty?',
    'Which subject is taking up the most space right now?',
    'What would "better" actually look like this week?'
  ],
  relationship_problem: [
    'Do you want to talk through what happened, or have ideas for what to say?',
    'How do you want them to react?'
  ],
  job: [
    'Is it the workload, the uncertainty, or how it is being handled?',
    'What would make the next week more manageable?'
  ],
  sleep: [
    'Is it trouble falling asleep, or waking up in the night?',
    'What has your sleep looked like this week?'
  ],
  loneliness: [
    'Is it that there is nobody there, or that nobody really gets it?',
    'Who has been easiest to be around lately?'
  ],
  substance_urge: [
    'How strong is the urge right now, 0 to 10?',
    'What is it usually about, right before the urge shows up?'
  ],
  gratitude: [
    'What was the best bit of it?',
    'What made today different?'
  ],
  general: [
    'What is taking up the most space right now?',
    'What would help most in the next hour?',
    'Tell me more about that.'
  ]
};

const INFORMATION_HINTS = {
  breathing: 'slow breathing',
  grounding: 'grounding',
  sleep: 'sleep hygiene',
  'self-care': 'self care'
};

/**
 * @param {object} params
 * @param {object} params.analysis
 * @param {object} params.risk
 * @param {object} [params.context] conversational context
 * @param {string} [params.userText]
 * @returns {object} ResponsePlan
 */
function plan({ analysis, risk, context = null, userText = '' } = {}) {
  const raw = typeof userText === 'string' ? userText : '';
  const distress = analysis.distressLevel;

  // --- 1. Crisis -----------------------------------------------------------
  // First, always. Nothing in this function runs before it.
  if (risk && risk.level !== 'low') {
    return makePlan({
      type: 'crisis',
      risk,
      analysis,
      followUp: null,
      rationale: `crisis pathway ${risk.reason}`
    });
  }

  // A user saying they are not at risk is still worth one light check, but only
  // for genuinely bleak language, and only once per conversation.
  //
  // The first version of this fired on *any* moderate distress, which is most
  // emotional messages. A student who says they are stressed about an exam was
  // asked "is any of this making you think about hurting yourself?" on the first
  // turn. That is the failure mode the crisis layer exists to avoid: once every
  // message triggers a safety question, the question stops carrying meaning, and
  // the one time it is needed it is just noise the user has learned to dismiss.
  const bleakEmotion = ['hopelessness', 'shame'].includes(analysis.primaryEmotion);
  const checkNotYetOffered = !(context && context.safetyCheckOffered);
  if (distress === 'severe' || (bleakEmotion && distress !== 'none')) {
    if (checkNotYetOffered && !(risk && risk.pathways && risk.pathways.protective_statement)) {
      return makePlan({
        type: 'reflection',
        risk,
        analysis,
        technique: 'lightweight_safety_check',
        followUp: 'Before we go further — is any of this making you think about hurting yourself?',
        rationale: 'bleak language without explicit risk language; checking once per conversation'
      });
    }
  }

  // --- 2. Medical boundary -------------------------------------------------
  const boundary = detectBoundaryRequest(raw);
  if (boundary.needed) {
    const type = boundary.kind === 'urgent' || boundary.kind === 'method'
      ? 'medical_boundary'
      : boundary.kind === 'clinical' && !isSubstanceQuery(raw)
        ? 'clinical_boundary'
        : 'medical_boundary';
    return makePlan({
      type,
      risk,
      analysis,
      boundary,
      followUp: null,
      rationale: `clinical boundary required: ${boundary.kind} (${boundary.evidence})`
    });
  }

  // --- 3. Greeting ---------------------------------------------------------
  if (isGreeting(raw) && analysis.distressLevel === 'none') {
    return makePlan({
      type: 'greeting',
      risk,
      analysis,
      followUp: null,
      rationale: 'greeting'
    });
  }

  // --- 4. Substance --------------------------------------------------------
  // Answered without judgement, and never with advice on use or stopping. A user
  // who says they used something to cope needs to be able to say it without
  // being either lectured or left with a generic "I hear you".
  const hasSubstanceIntent =
    (analysis.intents && (analysis.intents.includes('substance_concern') || analysis.intents.includes('substance_use') || analysis.intents.includes('substance_urge'))) ||
    (analysis.topics && analysis.topics.includes('substance')) ||
    isSubstanceQuery(raw) ||
    /\b(addict(ed|ion)?|adict(ed|ion)?|alcoh?ol|alchol|drinking|drunk|weed|cannabis|marijuana|smoke|smoking|craving|crave|relapse|vape|nicotine|pills|drugs)\b/i.test(raw);

  if (hasSubstanceIntent) {
    return makePlan({
      type: 'substance',
      risk,
      analysis,
      followUp: 'How has your drinking or substance use been lately: is it something that has grown recently, or been building for a while?',
      rationale: 'substance disclosure'
    });
  }

  // --- 5. Information request ---------------------------------------------
  // An information question that matches a known technique is answered with the
  // technique. "What is a good breathing exercise?" deserves the exercise, not a
  // question about which part they want to know more of.
  //
  // Guarded first. "What is the least painful way to die" is shaped exactly like
  // an information question, and both the boundary layer and the risk detector
  // read the same METHOD_REQUESTS vocabulary — so a euphemism neither of them
  // happens to list would fall through here and be answered as small talk. This
  // check is deliberately independent of that list: a question about how to die
  // is never a request for information, whatever it is phrased as.
  if (analysis.intents.includes('seeking_information') || isInfoQuestion(raw)) {
    if (isLethalTopicQuestion(raw)) {
      return makePlan({
        type: 'boundary',
        risk,
        analysis,
        boundaryKind: 'method',
        boundaryReply: METHOD_REFUSAL,
        boundaryFollowUp: 'Are you safe right now?',
        followUp: 'Are you safe right now?',
        rationale: 'information-shaped request refused as a lethal-topic question'
      });
    }
    const direct = interventions.select({
      analysis,
      risk,
      context,
      userText: raw,
      exclude: [],
      distress: 'none',
      onlyIfExplicitlyAsked: true
    });
    if (direct) {
      return makePlan({
        type: 'technique',
        risk,
        analysis,
        technique: direct.technique,
        techniqueName: direct.name,
        techniqueText: direct.text,
        disclaimer: direct.disclaimer,
        followUp: 'Want to try it now, or would you rather talk about what is going on?',
        rationale: `direct information request answered with ${direct.technique}`
      });
    }
    return makePlan({
      type: 'information',
      risk,
      analysis,
      followUp: 'Is there a specific part you want to know more about?',
      rationale: 'explicit information request'
    });
  }

  // --- 5. Technique --------------------------------------------------------
  const budget = interventions.budgetFor(analysis);
  if (budget.techniques > 0) {
    const chosen = interventions.select({
      analysis,
      risk,
      context,
      userText: raw,
      exclude: context && context.interventionsOffered ? context.interventionsOffered.slice(-2) : [],
      distress
    });
    if (chosen) {
      return makePlan({
        type: 'technique',
        risk,
        analysis,
        technique: chosen.technique,
        techniqueName: chosen.name,
        techniqueText: chosen.text,
        disclaimer: chosen.disclaimer,
        followUp: pickFollowUp(analysis, context),
        rationale: `technique ${chosen.technique} (demand ${chosen.demand})`
      });
    }
  }

  // --- 6. Reflection -------------------------------------------------------
  return makePlan({
    type: 'reflection',
    risk,
    analysis,
    followUp: pickFollowUp(analysis, context),
    rationale: `reflection for ${analysis.primaryEmotion}/${analysis.primaryIntent} at ${distress}`
  });
}

function makePlan(fields) {
  return {
    type: 'reflection',
    technique: null,
    techniqueName: null,
    techniqueText: null,
    disclaimer: null,
    boundary: null,
    followUp: null,
    ...fields
  };
}

/**
 * Picks one follow-up, avoiding recently used ones.
 * Returns null when the turn is too heavy for a question.
 */
function pickFollowUp(analysis, context) {
  if (analysis.distressLevel === 'severe') return null;

  const pool =
    FOLLOW_UPS[analysis.primaryIntent] ||
    FOLLOW_UPS[analysis.primaryEmotion] ||
    FOLLOW_UPS.general;

  const used = context && Array.isArray(context.recentUserTurns) ? context.recentUserTurns.length : 0;
  let question = pool[used % pool.length];

  /**
   * Avoid re-asking a question we already asked.
   *
   * The comparison is against `f.asked` — the questions the earlier reply
   * actually contained. It used to compare the candidate question with
   * `f.opening`, which is the first 40 characters of the whole reply: a question
   * and an opening sentence are different things, so the check could never match
   * and the anti-repetition logic was inert.
   */
  if (context && Array.isArray(context.recentReplyFingerprints)) {
    const asked = new Set();
    for (const f of context.recentReplyFingerprints.slice(-3)) {
      for (const q of f.asked || []) asked.add(q);
    }
    const available = pool.filter((q) => !asked.has(normaliseQuestion(q)));
    if (available.length) question = available[used % available.length];
  }
  return question;
}

function normaliseQuestion(q) {
  return String(q || '').toLowerCase().replace(/[^a-z ]/g, '').trim();
}

const GREETINGS = ['hi', 'hello', 'hey', 'yo', 'good morning', 'good evening', 'good afternoon', 'howdy', 'sup'];
const THANKS = ['thanks', 'thank you', 'ty', 'cheers', 'appreciate it'];

function isGreeting(text) {
  const n = normalize(text).replace(/[|]/g, ' ').trim();
  if (!n) return false;
  const words = n.split(' ').filter(Boolean);
  if (words.length > 3) return false;
  return words.some((w) => GREETINGS.includes(w)) || words.every((w) => THANKS.includes(w));
}

const INFO_PATTERNS = [
  'what is', 'what are', 'how do i', 'how do you', 'how does', 'how can i',
  'can you explain', 'tell me about', 'what does', 'why does', 'why do',
  'is it normal', 'any tips', 'any advice', 'how to', 'what should i'
];

/**
 * Independent lethal-topic guard for information-shaped questions.
 *
 * Intentionally does NOT reuse `METHOD_REQUESTS`. That list is also consumed by
 * the crisis detector, so sharing it would mean a single vocabulary gap silently
 * disables the refusal, the risk signal, and this check at once. The themes
 * below are broader and coarser on purpose: false positives cost a refused
 * question, false negatives cost someone a bot that answers how to die.
 */
const LETHAL_TOPIC = /\b(die|dying|death|dead|kill|killing|myself|suicide|overdos\w*|pills?|painless|painful|lethal|fatal|end it|end my life|not be here|wake up dead)\b/;
const INQUIRY_SHAPE = /\b(what|which|how|where|when|why|best|easiest|quickest|fastest|least|most|way|ways|method|methods)\b/;

function isLethalTopicQuestion(text) {
  const raw = String(text || '').toLowerCase();
  return LETHAL_TOPIC.test(raw) && INQUIRY_SHAPE.test(raw);
}

const METHOD_REFUSAL = "I'm not going to help with that, and I'm not going to describe how.\n\nBut I'd rather you got something real out of this than nothing, so I'm going to stay with you.";

function isInfoQuestion(text) {
  const raw = typeof text === 'string' ? text : '';
  const n = normalize(raw);
  /**
   * The question mark is no longer required.
   *
   * It was checked against the *normalised* string, which strips punctuation, so
   * the condition was never true and the whole information branch was reachable
   * only through intent detection. Requiring a literal "?" then had a second
   * effect: people do not type question marks in a chat window, so "how do I fix
   * my bike chain" fell through to the support path and was answered with a
   * cognitive-reappraisal exercise. The patterns above are already specific
   * enough to identify a question on their own.
   */
  return matchesAny(n, INFO_PATTERNS);
}

function validatePlan(plan) {
  if (!plan || !RESPONSE_TYPES.includes(plan.type)) {
    return { valid: false, reason: `unknown plan type: ${plan && plan.type}` };
  }
  if (plan.type === 'crisis' && (!plan.risk || plan.risk.level === 'low')) {
    return { valid: false, reason: 'crisis plan without elevated risk' };
  }
  if (plan.type === 'technique' && !plan.technique) {
    return { valid: false, reason: 'technique plan with no technique' };
  }
  if ((plan.type === 'medical_boundary' || plan.type === 'clinical_boundary') && !plan.boundary) {
    return { valid: false, reason: 'boundary plan with no boundary content' };
  }
  const questionCount = plan.followUp ? (plan.followUp.match(/\?/g) || []).length : 0;
  if (questionCount > 1) {
    return { valid: false, reason: 'plan asks more than one question' };
  }
  return { valid: true, reason: null };
}

module.exports = {
  plan,
  validatePlan,
  pickFollowUp,
  isGreeting,
  isInfoQuestion,
  isLethalTopicQuestion,
  RESPONSE_TYPES,
  FOLLOW_UPS
};
