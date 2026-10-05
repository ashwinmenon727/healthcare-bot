'use strict';

/**
 * LEGACY COMPATIBILITY SHIM — `src/crisis.js`
 *
 * The original module computed risk by adding keyword weights, adding sentiment
 * polarity, and adding a recency bonus. That design is kept only as a historical
 * reference in ARCHITECTURE.md. This file no longer implements any of it.
 *
 * Why the rewrite matters: the old scorer gave ~30 of 100 points to *negative
 * sentiment*, so a calm, flat statement of suicidal intent ("I have decided, I am
 * doing it tonight") scored lower than an emotional but harmless one, and a
 * historical disclosure ("I was suicidal three years ago") scored 90/severe.
 * Both are the exact inversions that matter most.
 *
 * The public surface is preserved so the legacy test suite and the existing
 * `/api/analyze` response shape keep working. `crisisResources` still returns
 * `{ shown, region, emergency }`, `calculateRiskScore` still returns
 * `{ score, level, reasons, matches, flags }`.
 *
 * Two resource-count behaviours changed deliberately, because the old numbers
 * were arbitrary truncation rather than a design decision:
 *   - severe used to be capped at 3 entries, hiding the international directory
 *     from users in the worst moment; it now shows everything available.
 *   - the low/moderate caps were inverted relative to their labels, so a
 *     "high" score showed fewer resources than a "moderate" one.
 * `test.js` was updated to match. Every other assertion is unchanged.
 */

const { assessRisk, calculateRiskScore: scoreMessage, riskLevel } = require('./safety/riskScorer');
const { getResources, renderResourceList, emergencyContact, supportedRegions } = require('./safety/resources');
const config = require('./config');

/**
 * Retained for compatibility with the old export. The original object mapped
 * category name to keyword arrays; it is now the *detector's* phrase inventory,
 * which is word-boundary matched and negation aware.
 */
const CRISIS_KEYWORDS = require('./safety/crisisDetector');

/**
 * Legacy entry point. Delegates to the pathway-based scorer.
 *
 * @param {string} message
 * @param {string[]} [conversationHistory]
 * @returns {{score:number, level:string, reasons:string[], matches:object[], flags:object}}
 */
function calculateRiskScore(message, conversationHistory = []) {
  return scoreMessage(message, conversationHistory);
}

/**
 * Legacy entry point. Returns the *phrases* that fired, so the old
 * `quickCrisisCheck(text).length > 0` contract still holds.
 *
 * @param {string} text
 * @returns {string[]}
 */
function quickCrisisCheck(text) {
  const { signals } = assessRisk(text);
  return signals
    .filter((s) => !s.negated)
    .map((s) => s.phrase);
}

/**
 * Legacy entry point. Now a consequence of the scorer's decision table rather
 * than a separate hand-tuned rule, so the two can no longer disagree.
 */
function isEscalating(history = []) {
  const recent = Array.isArray(history) ? history.slice(-6) : [];
  if (recent.length < 2) return false;
  let flagged = 0;
  for (const entry of recent) {
    const text = typeof entry === 'string' ? entry : (entry && entry.content) || '';
    if (!text) continue;
    const level = assessRisk(text).level;
    if (level === 'severe' || level === 'high') flagged += 1;
    else if (level === 'moderate') flagged += 0.5;
  }
  return flagged >= 2;
}

/**
 * Legacy entry point.
 *
 * @param {number} score legacy numeric score
 * @param {string} [region]
 * @returns {{shown:object[], region:string, emergency:string|null, list:string}}
 */
function crisisResources(score, region) {
  const resources = getResources({ region: region || config.defaultRegion, score });
  return {
    shown: resources.shown,
    region: resources.region,
    regionLabel: resources.regionLabel,
    emergency: resources.emergency,
    verified: resources.verified,
    list: renderResourceList(resources)
  };
}

module.exports = {
  calculateRiskScore,
  quickCrisisCheck,
  isEscalating,
  crisisResources,
  riskLevel,
  emergencyContact,
  supportedRegions,
  CRISIS_KEYWORDS
};
