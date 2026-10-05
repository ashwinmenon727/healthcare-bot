'use strict';

/**
 * Risk scoring.
 *
 * Consumes the deterministic crisis signals and produces a `RiskAssessment`:
 *
 *   { score, level, pathways, reasons, signals, flags, needsHumanReview }
 *
 * Design notes
 * ------------
 * - `level` is derived from the pathway decision table, NOT from the score. The
 *   score is a severity indicator for dashboards and audit; the level is the
 *   escalation decision. This prevents a chatty, high-word-count message from
 *   outranking an explicit short disclosure.
 * - `score` is intentionally not additive-saturating from sentiment. Sentiment
 *   is reported under `flags` for context only and never contributes points.
 * - `level: 'low'` means the crisis pathway is NOT activated, and no crisis
 *   resources are shown. Over-triggering a crisis response is itself a harm: it
 *   teaches users to ignore crisis language.
 */

const { detectCrisisSignals } = require('./crisisDetector');
const { levelFromScore } = require('./resources');
const { round, clamp } = require('../utils/text');

/**
 * Ordered decision table. First match wins. Each entry states the pathway that
 * produced the level so the reason is machine- and human-readable.
 */
const DECISION_TABLE = [
  {
    level: 'severe',
    when: (p) => p.immediate_danger,
    reason: 'Self-harm or suicidal intent with a plan, means, or an imminent timeframe'
  },
  {
    level: 'severe',
    when: (p) => p.medical_emergency,
    reason: 'Language describing a medical emergency requiring urgent physical care'
  },
  {
    level: 'high',
    when: (p) => p.suicidal_risk && (p.suicide_plan || p.suicide_means),
    reason: 'Current suicidal ideation combined with planning or access-to-means language'
  },
  {
    level: 'high',
    when: (p) => p.suicidal_risk,
    reason: 'Explicit current suicidal ideation'
  },
  {
    level: 'high',
    when: (p) => p.self_harm_risk,
    reason: 'Current self-harm ideation or intent'
  },
  {
    level: 'high',
    when: (p) => p.third_party_risk,
    reason: 'Disclosure of suicidal or self-harm risk in a third party'
  },
  {
    level: 'high',
    when: (p) => p.violence_risk,
    reason: 'Language indicating risk of violence toward another person'
  },
  {
    level: 'moderate',
    when: (p) => p.abuse_disclosure,
    reason: 'Disclosure of physical or sexual abuse'
  },
  {
    level: 'moderate',
    when: (p) => p.ambiguous_distress,
    reason: 'Ambiguous language that can indicate passive suicidal ideation'
  },
  {
    level: 'moderate',
    when: (p) => p.suicide_past_disclosure || p.self_harm_past_disclosure,
    reason: 'Historical suicide or self-harm attempt disclosed by the user'
  },
  {
    level: 'low',
    when: (p) => p.protective_statement || p.fictional_or_hypothetical,
    reason: 'Explicitly negated, protective, or fictional framing'
  },
  { level: 'low', when: () => true, reason: 'No crisis indicators detected' }
];

/**
 * @param {string} message
 * @param {object} [options]
 * @param {string[]} [options.history] recent user messages (content is not stored in the output)
 * @returns {object} RiskAssessment
 */
/**
 * Highest score each level may carry, mirroring `levelFromScore` in the resource
 * registry. Kept as explicit numbers rather than calling into `resources` so the
 * scorer has no dependency on the presentation layer.
 */
const LEVEL_CEILING = { low: 30, moderate: 60, high: 85, severe: 100 };

function assessRisk(message, { history = [] } = {}) {
  const { signals, pathways } = detectCrisisSignals(message);

  let level = 'low';
  let reason = DECISION_TABLE[DECISION_TABLE.length - 1].reason;
  for (const rule of DECISION_TABLE) {
    if (rule.when(pathways)) {
      level = rule.level;
      reason = rule.reason;
      break;
    }
  }

  // Trend context: repeated explicit risk disclosure across turns is a reason for
  // a human to look, even when this turn is a disclosure about the past.
  const priorRiskTurns = countPriorRiskTurns(history);
  if (priorRiskTurns >= 2 && (level === 'moderate' || level === 'low')) {
    if (pathways.suicidal_risk || pathways.self_harm_risk || pathways.ambiguous_distress) {
      level = level === 'low' ? 'moderate' : level;
      reason = `${reason}; risk language has recurred across the conversation`;
    }
  }

  const rawScore = scoreFrom(signals, pathways, level, priorRiskTurns);

  /**
   * Score and level must never disagree.
   *
   * The decision table caps the level by pathway — suicidal ideation without
   * immediacy tops out at `high`, because `severe` is reserved for immediate
   * danger — but the score was still computed from signal magnitude alone. That
   * produced `score: 95, level: 'high'` for "I want to die", while
   * `levelFromScore(95)` returned `severe`. Two components were then reading the
   * same message and reaching opposite conclusions about how serious it was, and
   * the legacy `riskLevel`/`crisisResources` entry points followed the score.
   *
   * The pathway decision is authoritative, so the score is clamped down to that
   * level's ceiling rather than the level being raised to meet the score.
   */
  const score = Math.min(rawScore, LEVEL_CEILING[level]);

  return {
    score,
    level,
    reason,
    pathways,
    signals,
    flags: {
      anySignal: signals.length > 0,
      priorRiskTurns,
      needsHumanReview: level === 'severe' || level === 'high',
      // Sentiment is reported for dashboards only. It never affects the level.
      sentimentInfluence: 'none',
      /**
       * Exposed so the clamp is auditable rather than silent. A large gap means
       * the decision table deliberately held the level below the raw magnitude,
       * which is the case worth reviewing.
       */
      scoreClampedFrom: rawScore > score ? rawScore : null
    }
  };
}

/** Backwards-compatible signature used by the legacy `/api/analyze` surface. */
function calculateRiskScore(message, history = []) {
  const assessment = assessRisk(message, { history });
  return {
    score: assessment.score,
    level: assessment.level,
    reasons: [assessment.reason],
    matches: assessment.signals
      .filter((s) => !s.negated)
      .map((s) => ({ category: s.category.toUpperCase(), keyword: s.phrase, weight: s.severity })),
    flags: {
      hasCrisisKeywords: assessment.signals.some((s) => !s.negated),
      hasHopelessness: assessment.pathways.ambiguous_distress,
      isEscalating: assessment.flags.priorRiskTurns >= 2,
      emotion: null,
      pathways: assessment.pathways
    }
  };
}

/**
 * 0-100 severity indicator. Derived from the strongest active signal plus small
 * additive contributions, then mapped so that the decision-table level roughly
 * anchors the band. It is an indicator, not the escalation mechanism.
 */
function scoreFrom(signals, pathways, level, priorRiskTurns = 0) {
  const live = signals.filter((s) => !s.negated && !s.fictional);
  if (live.length === 0) return level === 'low' ? 0 : 20;

  /**
   * Historical signals are discounted. Without this, "I was suicidal three years
   * ago and I am doing much better now" scored 100 while the pathway level was
   * correctly `moderate` — a dashboard would have shown a past-tense disclosure
   * as the most severe thing that had ever happened in the account.
   */
  const strongest = live.reduce(
    (max, s) => Math.max(max, s.temporality === 'past' || s.historical ? s.severity * 0.4 : s.severity),
    0
  );
  const escalators = [
    pathways.suicide_plan ? 0.2 : 0,
    pathways.suicide_means ? 0.15 : 0,
    pathways.immediate_danger ? 0.25 : 0,
    priorRiskTurns >= 2 ? 0.05 : 0
  ].reduce((a, b) => a + b, 0);

  const raw = strongest + escalators + Math.min(0.15, (live.length - 1) * 0.05);
  const levelAnchor = { low: 10, moderate: 40, high: 65, severe: 90 }[level] || 0;
  let blended = Math.max(clamp(raw, 0, 1) * 100, levelAnchor);

  /**
   * Score and level must never disagree. `levelFromScore` is consumed by the
   * legacy API and by the UI badge, so a score that maps back to a higher level
   * than the decision table chose is a latent bug. A historical-only signal
   * ("my grandfather had a heart attack") can otherwise produce score 36 with
   * level `low`, and 36 maps to `moderate`.
   */
  if (level === 'low') blended = Math.min(blended, 30);
  if (level === 'moderate') blended = Math.min(blended, 60);

  return round(clamp(blended, 0, 100), 0);
}

/**
 * Counts how many recent user turns contained explicit risk language.
 * Only the count is returned; message content is never propagated.
 */
function countPriorRiskTurns(history) {
  let count = 0;
  for (const entry of history.slice(-6)) {
    const text = typeof entry === 'string' ? entry : entry && entry.content;
    if (!text) continue;
    const { signals, pathways } = detectCrisisSignals(text);
    if (pathways.suicidal_risk || pathways.self_harm_risk || pathways.ambiguous_distress) count += 1;
    else if (signals.some((s) => s.category === 'protective_statement')) count += 0;
  }
  return count;
}

function riskLevel(score) {
  return levelFromScore(score);
}

module.exports = {
  assessRisk,
  calculateRiskScore,
  riskLevel,
  countPriorRiskTurns,
  DECISION_TABLE
};
