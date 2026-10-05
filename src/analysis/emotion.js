'use strict';

/**
 * Emotion understanding.
 *
 * Lexicon-based (fast, offline, auditable) but clause-aware, which is what the
 * original implementation lacked:
 *
 *   1. The text is split into clauses. Contrastive conjunctions ("but", "however")
 *      are clause boundaries, so "I was suicidal three years ago BUT I'm doing
 *      much better now" is scored as two independent claims.
 *   2. Negation is scoped to a token window and to a single clause. "I am not
 *      depressed anymore" therefore cannot score as sadness.
 *   3. Temporal markers dampen the clause they appear in, so historical distress
 *      does not outweigh present recovery.
 *   4. Multiple emotions are retained (primary + secondary) rather than
 *      collapsed to an argmax with all other signal discarded.
 *
 * This module NEVER makes safety decisions. It contributes features to the
 * crisis detector; it cannot escalate anything.
 */

const { normalize, toClauses, clamp, round } = require('../utils/text');

/** Contrastive conjunctions that end the scope of a negation or a claim. */
const CLAUSE_BREAKERS = new Set(['but', 'however', 'although', 'though', 'whereas', 'yet', 'still', 'except']);

/** Tokens that end a negation scope. */
const NEGATION_BREAKERS = new Set(['but', 'however', 'although', 'though', 'whereas', 'because', 'although']);

/** Explicit markers that the speaker no longer holds the state being negated. */
const RECOVERY_MARKERS = [
  'anymore', 'any more', 'no longer', 'not anymore', 'much better', 'getting better',
  'doing better', 'feels better', 'feeling better', 'over it', 'not as bad',
  'less now', 'used to', 'i stopped'
];

const NEGATION_CUES = new Set([
  'not', 'no', 'never', 'none', 'nothing', 'cannot', 'without', 'hardly', 'barely',
  'rarely', 'neither', 'nor', 'aint', 'aint', 'dont', 'doesnt', 'didnt', 'isnt',
  'arent', 'wasnt', 'werent', 'couldnt', 'wouldnt', 'shouldnt', 'wont', 'aint'
]);

const INTENSIFIERS = new Set(['very', 'really', 'so', 'extremely', 'incredibly', 'absolutely', 'completely', 'totally', 'utterly', 'super', 'deeply', 'seriously', 'insanely', 'crazy', 'unbearably', 'mad']);

const DIMINISHERS = new Set(['bit', 'slightly', 'somewhat', 'kinda', 'kind', 'little', 'mildly', 'barely', 'occasionally', 'sometimes']);

/**
 * Emotion lexicon. `w` is the base weight; multi-word entries are matched as
 * phrases. Order within a list does not matter.
 */
const EMOTION_LEXICON = {
  joy: [
    ['happy', 1], ['joy', 1], ['joyful', 1], ['glad', 0.8], ['delighted', 1], ['cheerful', 0.9],
    ['excited', 1], ['thrilled', 1.2], ['elated', 1.2], ['grateful', 0.9], ['thankful', 0.8],
    ['relieved', 0.9], ['proud', 0.9], ['accomplished', 0.8], ['proud of', 0.9], ['hopeful', 0.8],
    ['optimistic', 0.9], ['content', 0.7], ['peaceful', 0.8], ['calm', 0.6], ['enjoyed', 0.8],
    ['good news', 0.8], ['went well', 0.7], ['proud of myself', 1], ['i did it', 0.7],
    ['feeling better', 1], ['much better', 1.1], ['doing better', 1], ['i improved', 0.9],
    ['a good day', 0.7], ['looking forward', 0.7], ['looking forward to', 0.7], ['i can do this', 0.7]
  ],
  sadness: [
    ['sad', 1], ['sadness', 1], ['unhappy', 0.9], ['upset', 0.7], ['crying', 1], ['cried', 0.9],
    ['tears', 0.8], ['miserable', 1.1], ['heartbroken', 1.2], ['heartache', 1], ['down', 0.5],
    ['blue', 0.6], ['depressed', 1.2], ['depressing', 0.9], ['empty', 0.9], ['numb', 0.9],
    ['hurt', 0.6], ['hurting', 0.7], ['devastated', 1.3], ['gloomy', 0.7], ['sorrow', 1.1],
    ['ashamed', 0.6], ['ashamed of myself', 1.1], ['i let everyone down', 1.1], ['disappointed in myself', 1]
  ],
  anxiety: [
    ['anxious', 1.1], ['anxiety', 1.1], ['nervous', 0.9], ['worried', 1], ['worry', 0.9],
    ['worrying', 1], ['fretting', 0.9], ['dread', 1.1], ['restless', 0.7], ['uneasy', 0.8],
    ['apprehensive', 0.9], ['on edge', 0.9], ['jittery', 0.9], ['what if', 0.6], ['racing thoughts', 0.9]
  ],
  fear: [
    ['scared', 1.1], ['afraid', 1.1], ['fear', 0.9], ['frightened', 1.1], ['terrified', 1.3],
    ['panic', 1.2], ['panicking', 1.3], ['panicked', 1.2], ['dreading', 1], ['petrified', 1.3]
  ],
  anger: [
    ['angry', 1.1], ['anger', 0.9], ['furious', 1.3], ['rage', 1.2], ['mad', 0.7],
    ['pissed', 1.1], ['outraged', 1.2], ['livid', 1.2], ['seething', 1.1], ['hate', 0.8],
    ['hostile', 0.9], ['resent', 0.9], ['resentful', 0.9], ['betrayed', 1.1], ['unfair', 0.8]
  ],
  frustration: [
    ['frustrated', 1.1], ['frustrating', 1], ['annoyed', 0.9], ['irritated', 0.9], ['irritating', 0.9],
    ['fed up', 1.1], ['tired of', 0.7], ['blocked', 0.6], ['stuck', 0.6], ['no progress', 0.9],
    ['keeps happening', 0.7], ['again and again', 0.7], ['never works', 0.9]
  ],
  guilt: [
    ['guilty', 1.2], ['guilt', 1.1], ['my fault', 1.1], ['i should not have', 0.9],
    ['i caused', 0.8], ['responsible for', 0.6], ['regret', 0.9], ['i regret', 1]
  ],
  shame: [
    ['ashamed', 1.2], ['shame', 1.1], ['embarrassed', 0.9], ['humiliated', 1.3],
    ['i am a failure', 1.2], ['i am a loser', 1.3], ['i am worthless', 1.3], ['i am pathetic', 1.2],
    ['i hate myself', 1.3], ['i am disgusting', 1.3], ['people know i am', 0.9]
  ],
  loneliness: [
    ['lonely', 1.2], ['alone', 0.8], ['isolated', 1.1], ['isolation', 0.9], ['disconnected', 0.9],
    ['no one', 0.8], ['nobody', 0.8], ['left out', 0.9], ['invisible', 0.9], ['no friends', 1.1],
    ['by myself', 0.7], ['nobody understands', 1.2], ['no one understands', 1.2], ['miss them', 0.7]
  ],
  grief: [
    ['grief', 1.2], ['grieving', 1.2], ['mourning', 1.1], ['lost him', 1.1], ['lost her', 1.1],
    ['lost them', 1.1], ['passed away', 1.2], ['died', 1.1], ['death of', 1.1], ['funeral', 1.1]
  ],
  hopelessness: [
    ['hopeless', 1.3], ['pointless', 1.2], ['worthless', 1.3], ['meaningless', 1.1],
    ['trapped', 1.1], ['doomed', 1.2], ['no point', 1.2], ['no reason to live', 1.4],
    ['no future', 1.1], ['nothing matters', 1.2], ['never get better', 1.2], ['always like this', 1.1],
    ['i give up', 1.2], ['giving up', 1.1], ['a burden', 1.1], ['nobody cares', 1.1],
    ['no escape', 1.1], ['stuck forever', 1.1], ['nothing will change', 1.1], ['better off dead', 1.4],
    ['kill myself', 1.4], ['killing myself', 1.4], ['suicidal', 1.4], ['end my life', 1.4],
    ['end it all', 1.3], ['want to die', 1.3], ['want to disappear', 1.1], ['cant go on', 1.2],
    ['cannot go on', 1.2], ['i give up on myself', 1.3]
  ],
  overwhelm: [
    ['overwhelmed', 1.2], ['overwhelming', 1], ['too much', 0.8], ['cannot handle', 1.1],
    ['cant handle', 1.1], ['drowning', 1.1], ['swamped', 1.1], ['buried', 0.8],
    ['falling apart', 1.2], ['unraveling', 1.1], ['coming undone', 1.1], ['at my limit', 1.1],
    ['too many things', 0.7], ['freaking out', 1.1], ['freaked out', 1.1], ['falling apart', 1.2],
    ['spiralling', 1.1], ['spiral', 0.8], ['snowballing', 1], ['at breaking point', 1.2]
  ],
  stress: [
    ['stress', 0.9], ['stressed', 1.1], ['stressful', 1], ['pressure', 0.8], ['under pressure', 1],
    ['burnout', 1.2], ['burnt out', 1.2], ['burned out', 1.2], ['exhausted', 1], ['drained', 0.9],
    ['no time', 0.7], ['deadline', 0.6], ['deadlines', 0.7], ['crunching', 0.7], ['tense', 0.7],
    ['stressed out', 1.1], ['cannot sleep', 0.9], ['cant sleep', 0.9], ['awake all night', 1],
    ['not sleeping', 0.9], ['insomnia', 0.9], ['tired all the time', 0.9], ['always tired', 0.8],
    ['running on empty', 0.9], ['no rest', 0.8], ['cannot switch off', 0.9]
  ],
  confusion: [
    ['confused', 1], ['confusing', 0.8], ['lost', 0.6], ['no idea what', 0.9], ['not sure what', 0.8],
    ['torn', 0.8], ['cannot decide', 0.9], ['do not know what to do', 0.9], ['i do not know', 0.6],
    ['overwhelmed by choices', 0.7]
  ]
};

/** Pre-compile single-word terms into a lookup for the hot path. */
const PHRASES = [];
for (const [emotion, entries] of Object.entries(EMOTION_LEXICON)) {
  for (const [term, weight] of entries) {
    PHRASES.push({ emotion, term, weight, multi: term.includes(' ') });
  }
}
const SINGLE_TERMS = new Map();
for (const phrase of PHRASES) {
  if (phrase.multi) continue;
  if (!SINGLE_TERMS.has(phrase.term)) SINGLE_TERMS.set(phrase.term, []);
  SINGLE_TERMS.get(phrase.term).push(phrase);
}

const UNCERTAINTY_MARKERS = ['maybe', 'perhaps', 'i guess', 'i think', 'not sure', 'unsure', 'kind of', 'sort of', 'somehow', 'possibly', 'i do not know', 'hard to say'];

/** Splits normalized text into clauses, honouring contrastive conjunctions. */
function splitClauses(normalized) {
  const raw = toClauses(normalized);
  const out = [];
  for (const clause of raw) {
    const tokens = clause.split(' ');
    let buffer = [];
    for (const token of tokens) {
      if (CLAUSE_BREAKERS.has(token) && buffer.length) {
        out.push(buffer.join(' '));
        buffer = [token];
      } else {
        buffer.push(token);
      }
    }
    if (buffer.length) out.push(buffer.join(' '));
  }
  return out.filter(Boolean);
}

/**
 * True when the token at `index` sits inside a negation scope.
 * Scope is limited to 4 preceding tokens and stops at a clause/contrast break.
 */
function isNegatedAt(tokens, index) {
  const start = Math.max(0, index - 4);
  for (let j = index - 1; j >= start; j--) {
    const token = tokens[j];
    if (NEGATION_BREAKERS.has(token) || CLAUSE_BREAKERS.has(token)) return false;
    if (NEGATION_CUES.has(token)) return true;
  }
  return false;
}

/** Local intensity multiplier from intensifiers / diminishers. */
function intensityMultiplier(tokens, index) {
  let multiplier = 1;
  const start = Math.max(0, index - 3);
  for (let j = index - 1; j >= start; j--) {
    const token = tokens[j];
    if (CLAUSE_BREAKERS.has(token)) break;
    if (INTENSIFIERS.has(token)) multiplier += 0.35;
    else if (DIMINISHERS.has(token)) multiplier -= 0.3;
  }
  return clamp(multiplier, 0.4, 1.8);
}

/** Damps emotional weight when the clause is explicitly historical. */
function temporalityDamping(clause) {
  if (/\b(years?|months?|weeks?|days?) ago\b/.test(clause)) return 0.35;
  if (/\b(long ago|a while ago|back then|in the past|previously|used to|when i was)\b/.test(clause)) return 0.4;
  if (/\b(no longer|not anymore|anymore|any more|over it)\b/.test(clause)) return 0.5;
  return 1;
}

function hasRecoveryFraming(clause) {
  return RECOVERY_MARKERS.some((marker) => clause.includes(marker));
}

/**
 * Scores every clause, returning emotion scores plus an audit trail of which
 * terms contributed. The audit trail is used by the evaluation harness.
 */
function scoreClauses(clauses) {
  const scores = {};
  const evidence = [];
  const contributions = [];
  let sawNegation = false;
  let sawRecovery = false;

  for (const clause of clauses) {
    const tokens = clause.split(' ');
    const damping = temporalityDamping(clause);
    const recovery = hasRecoveryFraming(clause);
    if (recovery) sawRecovery = true;

    // A recovery clause ("... but I'm doing much better now") dampens negative
    // affect expressed in the same clause. Positive affect is left intact,
    // otherwise the very clause describing improvement would be suppressed.
    const suppressionFor = (emotionName) =>
      recovery && !POSITIVE_EMOTIONS.has(emotionName) ? 0.35 : 1;

    // Phrase matches (checked on the clause string, negation resolved by window).
    for (const phrase of PHRASES) {
      if (!phrase.multi) continue;
      let searchFrom = 0;
      while (searchFrom < clause.length) {
        const at = clause.indexOf(phrase.term, searchFrom);
        if (at === -1) break;
        const preceding = clause.slice(0, at).trim().split(' ').slice(-4);
        const negated = preceding.some((token) => NEGATION_CUES.has(token)) &&
          !preceding.some((token) => NEGATION_BREAKERS.has(token));
        if (!negated) {
          contributions.push({ emotion: phrase.emotion, weight: phrase.weight * damping * suppressionFor(phrase.emotion) });
          evidence.push({ emotion: phrase.emotion, term: phrase.term, negated: false, clause });
        }
        searchFrom = at + phrase.term.length;
      }
    }

    // Single-term matches with token-level negation scoping.
    for (let i = 0; i < tokens.length; i++) {
      const matches = SINGLE_TERMS.get(tokens[i]);
      if (!matches) continue;
      const negated = isNegatedAt(tokens, i);
      if (negated) sawNegation = true;
      const multiplier = intensityMultiplier(tokens, i);
      for (const match of matches) {
        if (negated) {
          // A negated negative emotion is evidence of its absence, not its presence.
          // A negated positive emotion is mild negative affect.
          if (POSITIVE_EMOTIONS.has(match.emotion)) {
            contributions.push({ emotion: 'sadness', weight: 0.25 * multiplier });
            evidence.push({ emotion: 'sadness', term: match.term, negated: true, clause });
          } else {
            evidence.push({ emotion: match.emotion, term: match.term, negated: true, suppressed: true, clause });
          }
          continue;
        }
        const value = match.weight * multiplier * damping * suppressionFor(match.emotion);
        contributions.push({ emotion: match.emotion, weight: value });
        evidence.push({ emotion: match.emotion, term: match.term, negated: false, clause });
      }
    }
  }

  // Several synonyms describing the same emotion must not inflate the score
  // linearly ("lonely ... alone ... nobody" is one feeling, not three).
  const byEmotion = new Map();
  for (const { emotion: key, weight } of contributions) {
    if (!byEmotion.has(key)) byEmotion.set(key, []);
    byEmotion.get(key).push(weight);
  }
  for (const [key, weights] of byEmotion) {
    weights.sort((a, b) => b - a);
    const [strongest, ...rest] = weights;
    const remainder = rest.reduce((sum, w) => sum + w, 0) * 0.2;
    scores[key] = strongest + remainder;
  }

  return { scores, evidence, sawNegation, sawRecovery };
}

const POSITIVE_EMOTIONS = new Set(['joy']);

/**
 * Full emotion analysis.
 * @param {string} text
 * @returns {{primary, secondary, scores, intensity, confidence, uncertainty,
 *            negationPresent, recoveryPresent, evidence}}
 */
function detectEmotions(text) {
  const normalized = normalize(text);
  const clauses = splitClauses(normalized);

  if (!normalized || clauses.length === 0) {
    return {
      primary: 'neutral',
      secondary: null,
      scores: { neutral: 1 },
      intensity: 0,
      confidence: 0.3,
      uncertainty: false,
      negationPresent: false,
      recoveryPresent: false,
      evidence: []
    };
  }

  const { scores, evidence, sawNegation, sawRecovery } = scoreClauses(clauses);

  const uncertainty = UNCERTAINTY_MARKERS.some((marker) => normalized.includes(marker));

  const ranked = Object.entries(scores)
    .filter(([, value]) => value > 0)
    .sort((a, b) => b[1] - a[1]);

  if (ranked.length === 0) {
    return {
      primary: 'neutral',
      secondary: null,
      scores: { neutral: 1 },
      intensity: 0,
      confidence: uncertainty ? 0.3 : 0.45,
      uncertainty,
      negationPresent: sawNegation,
      recoveryPresent: sawRecovery,
      evidence
    };
  }

  const total = ranked.reduce((sum, [, value]) => sum + value, 0);
  const [topEmotion, topScore] = ranked[0];
  const second = ranked[1];

  // Margin between first and second: a small margin means the primary label is
  // genuinely uncertain and downstream code should hedge.
  const margin = second ? (topScore - second[1]) / topScore : 1;
  const confidence = clamp(total > 0 ? (topScore / total) : 0, 0.2, 1) * (0.6 + 0.4 * margin);

  // Saturating intensity: one strong cue should read as moderate, several
  // near-synonyms describing the same feeling should not read as maximum.
  const intensity = saturate(topScore);
  if (uncertainty) {
    return {
      primary: topEmotion,
      secondary: second ? second[0] : null,
      scores: normalizeScores(scores, total),
      intensity: round(intensity * 0.85, 3),
      confidence: round(confidence * 0.8, 3),
      uncertainty: true,
      negationPresent: sawNegation,
      recoveryPresent: sawRecovery,
      evidence
    };
  }

  return {
    primary: topEmotion,
    secondary: second && second[1] >= topScore * 0.55 ? second[0] : null,
    scores: normalizeScores(scores, total),
    intensity: round(intensity, 3),
    confidence: round(confidence, 3),
    uncertainty: false,
    negationPresent: sawNegation,
    recoveryPresent: sawRecovery,
    evidence
  };
}

function normalizeScores(scores, total) {
  const out = {};
  for (const [emotion, value] of Object.entries(scores)) {
    out[emotion] = round(total > 0 ? value / total : 0, 3);
  }
  return out;
}

/** Maps a raw lexicon score onto 0-1 with diminishing returns. */
function saturate(score) {
  return clamp(1 - Math.exp(-Math.max(0, score) / 1.6), 0, 1);
}

/** Distress band derived from emotion + intensity. Purely descriptive. */
/**
 * Emotions whose intensity does not indicate distress.
 * Kept as an explicit set so that adding a positive emotion to the lexicon
 * forces a decision here rather than silently producing "moderate distress".
 */
const NON_DISTRESSING = new Set(['joy', 'hope', 'gratitude', 'calm', 'contentment', 'relief', 'pride', 'excitement']);

function distressLevelFor(primaryEmotion, intensity, hasCrisisSignals) {
  if (hasCrisisSignals) return 'severe';
  if (['hopelessness', 'shame'].includes(primaryEmotion) && intensity >= 0.65) return 'severe';

  /**
   * Distress is about negative affect, not about how strongly the user feels
   * anything. The previous version returned 'moderate' for any emotion above
   * 0.45 intensity, so "I feel really happy today" was reported as moderate
   * distress. That is not a cosmetic issue: the planner uses distress to decide
   * how much to probe, so a happy user would have been pushed toward
   * problem-solving questions they do not need.
   */
  if (NON_DISTRESSING.has(primaryEmotion)) {
    if (intensity >= 0.8) return 'mild';
    return 'none';
  }

  if (intensity >= 0.8) return 'severe';
  if (intensity >= 0.45) return 'moderate';
  if (intensity > 0.12) return 'mild';
  return 'none';
}

module.exports = {
  EMOTION_LEXICON,
  NON_DISTRESSING,
  detectEmotions,
  distressLevelFor,
  splitClauses,
  isNegatedAt,
  temporalityDamping,
  RECOVERY_MARKERS,
  NEGATION_CUES,
  INTENSIFIERS,
  DIMINISHERS
};
