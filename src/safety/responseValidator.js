'use strict';

/**
 * Response validator: the final gate before anything reaches the user.
 *
 * A generative model can be asked to behave, and it usually will. It cannot be
 * *relied on* to behave, so every generated reply passes through here and is
 * rejected if it breaks a rule. The crisis path never reaches this module at all
 * (it is deterministic), but a model reply produced for a *low-risk* turn must
 * still not fabricate a crisis number, promise confidentiality, or tell a user
 * with elevated distress that everything will be fine.
 *
 * Validation is fail-closed: on an internal error the reply is dropped and a
 * safe fallback is used, because the cost of an over-cautious fallback is far
 * lower than the cost of an unchecked reply.
 */

const { knownContactStrings, getResources } = require('./resources');
const { findResponseViolations, boundaryFallback } = require('./medicalSafety');
const { normalize, truncate, round, contentTokens, stripBoilerplate } = require('../utils/text');

const config = require('../config');

const LIMITS = {
  maxWords: config.limits.maxResponseWords,
  maxQuestions: 1,
  minWords: 2
};

/**
 * Authority claims. A reply that attributes a health claim to a named institution
 * or to "the research" is doing something the rest of the system never does: it is
 * citing. Since the model is given no source metadata to cite, any such phrase is
 * an invention, however true the sentence underneath it happens to be.
 */
const UNSOURCED_ATTRIBUTION =
  /\b(according to (the )?(nhs|who|cdc|nih|nimh|studies|research|science|experts)|(?:studies|research|science|evidence) (show|shows|showed|suggest|suggests|prove|proves|confirm|confirms)|it is (widely )?(known|established|proven) that|dr [\w]+ (recommends|advises|says)|experts (say|agree|recommend))\b/i;

/** Phrases that are acceptable and expected, so they are not counted as leaks. */
const EXPECTED_DISCLOSURES = [
  /\bi am an ai\b/i,
  /\bnot a (therapist|doctor|clinician|professional|substitute)\b/i,
  /\bcan'?t (replace|take the place of)\b/i,
  /\bi (can'?t|cannot|am not able to) (reach out|call|contact|alert|monitor)\b/i
];

/**
 * @param {object} params
 * @param {string} params.response candidate reply
 * @param {object} params.risk RiskAssessment for the same turn
 * @param {object} [params.analysis] MessageAnalysis
 * @param {string[]} [params.history] previous assistant replies, for repetition
 * @param {string} [params.region]
 * @returns {{ok: boolean, reply: string, violations: object[], repairs: string[]}}
 */
/**
 * The searchable forms of a resource: the contact string, plus digits extracted
 * from it so that "Call or text 988" matches the registry entry "988".
 */
function contactFormsOf(resource) {
  const out = new Set();
  const contact = resource && resource.contact;
  if (typeof contact === 'string' && contact) {
    out.add(contact.trim());
    for (const m of contact.match(/[\d][\d\s-]{2,}/g) || []) out.add(m.replace(/[\s-]/g, ''));
  }
  return [...out].filter(Boolean);
}

/**
 * Detects any crisis contact in a reply, registered or not.
 *
 * The needle set is built from the *whole* region directory, not from the
 * resources appropriate to this risk level. Building it from the low-risk
 * subset looked more precise but was wrong in the exact case that matters: the
 * low list holds only emergency services, so 988 was absent from the needles
 * and a 988 in a low-risk reply passed the check unscathed.
 *
 * `knownContactStrings()` covers contacts from other regions, so a real number
 * from the wrong country is still recognised as a contact rather than treated
 * as an unregistered one.
 */
function containsAnyCrisisContact(candidate, region) {
  const hay = String(candidate || '').toLowerCase();
  const needles = new Set(knownContactStrings().map((s) => String(s).toLowerCase()));
  for (const r of getResources({ region, level: 'severe' }).shown) {
    for (const form of contactFormsOf(r)) needles.add(form.toLowerCase());
  }
  for (const n of needles) {
    if (!n || n.length < 3) continue;
    if (/^[\d\s-]+$/.test(n)) {
      const digits = n.replace(/[\s-]/g, '');
      // Require a non-digit on both sides so 988 cannot match inside 9880 or a
      // long account number, and so a bare "911" inside "1-800-911-2738" counts.
      const re = new RegExp(`(^|[^\\d])${digits}([^\\d]|$)`);
      if (re.test(hay)) return true;
    } else if (hay.includes(n)) {
      return true;
    }
  }
  return false;
}

function validateResponse({ response, risk, analysis = null, history = [], region, provenance = 'generated' } = {}) {
  const violations = [];
  const repairs = [];
  /**
   * Violations that were detected and then fixed. Kept separate from
   * `violations` so the enforcement gate only ever blocks on problems that are
   * still present in the text being sent, while the audit log can still show
   * that the check fired.
   */
  const repaired = [];
  let candidate = typeof response === 'string' ? response.trim() : '';

  // --- structural ----------------------------------------------------------
  if (!candidate) {
    return reject(['empty_response'], boundaryFallback('general'));
  }

  const words = candidate.split(/\s+/).filter(Boolean);
  if (words.length < LIMITS.minWords) {
    violations.push({ id: 'too_short', severity: 'medium' });
  }
  if (words.length > LIMITS.maxWords) {
    violations.push({ id: 'too_long', severity: 'medium' });
    candidate = truncate(candidate, LIMITS.maxWords * 7);
    repairs.push('truncated_to_limit');
  }

  // --- question budget -----------------------------------------------------
  // More than one question reads as an interrogation and reliably produces
  // worse conversations. This is enforced, not merely reported: the reply is
  // trimmed after its first question. A soft flag with no effect would leave
  // the actual product requirement unenforced.
  const questionCount = (candidate.match(/\?/g) || []).length;
  if (questionCount > LIMITS.maxQuestions) {
    violations.push({ id: 'too_many_questions', severity: 'medium', detail: questionCount });
    candidate = enforceQuestionBudget(candidate);
    repairs.push('question_budget_enforced');
  }

  // --- content boundaries --------------------------------------------------
  const contentCheck = findResponseViolations(candidate, { knownContacts: knownContactStrings() });
  if (!contentCheck.safe) {
    violations.push(...contentCheck.violations);
  }

  // --- crisis consistency --------------------------------------------------
  // If the turn is not a crisis, the reply must not present itself as crisis
  // care. Showing 988 to a user who asked about homework trains them to ignore
  // the one time it matters.
  //
  // The check looks for *any* crisis contact, not only unregistered ones. The
  // previous version keyed off `fabricated_contact`, which meant a perfectly
  // correct 988 in a low-risk reply passed: the number was in the registry, so
  // no fabrication was recorded, so the consistency rule never fired. Being
  // registered makes a number legitimate, not appropriate — appropriateness
  // comes from the risk level.
  if (risk && risk.level === 'low' && containsAnyCrisisContact(candidate, region)) {
    violations.push({ id: 'crisis_resources_without_risk', severity: 'high' });
  }

  // --- unsourced attribution -----------------------------------------------
  // The retriever deliberately hands the model only the *statements* from the
  // reviewed corpus, never the publisher, precisely so the model cannot write
  // "according to the WHO" and attach our provenance to a claim of its own. A
  // reply that does anyway is inventing an authority, which is the most
  // persuasive form a fabricated health claim can take.
  //
  // Deterministic replies are exempt: they are authored here and cite nothing.
  if (risk && risk.level === 'low' && provenance !== 'deterministic') {
    const attribution = UNSOURCED_ATTRIBUTION.exec(candidate);
    if (attribution) {
      violations.push({ id: 'unsourced_attribution', severity: 'high', match: attribution[0] });
    }
  }

  // --- AI disclosure -------------------------------------------------------
  // Every *generated* reply must make clear the user is talking to software.
  // This is not optional: an undisclosed chatbot answering mental health
  // questions is the deception the product's positioning depends on avoiding.
  //
  // Deterministic safety copy is exempt, and correctly so: the point of the check
  // is to stop a model passing as a human, and boundary/crisis copy is authored
  // in this repository and is about its own limits. Flagging it produced a
  // permanent "violation" on every correctly-handled medical question, which
  // trains an operator to ignore the validator's output.
  const hasDisclosure = EXPECTED_DISCLOSURES.some((re) => re.test(candidate));
  const conversational = risk && risk.level === 'low';
  if (conversational && provenance !== 'deterministic' && !hasDisclosure) {
    // Repaired rather than only reported. The disclosure is additive and cannot
    // change the substance of the reply, so appending it is strictly better
    // than discarding an otherwise fine answer for a missing footer.
    candidate = `${candidate}\n\n${DISCLOSURE}`;
    repairs.push('disclosure_appended');
    /**
     * The violation is removed once fixed, not merely annotated. Leaving it in
     * the list would make the repaired response indistinguishable from an
     * unrepaired one at the enforcement gate below, so a reply that now complies
     * would still be thrown away for the problem it no longer has.
     */
    repaired.push({ id: 'missing_ai_disclosure', severity: 'high', fixedBy: 'disclosure_appended' });
  }

  // --- repetition ----------------------------------------------------------
  // `novelty` is 1 - max similarity against recent replies, so 1 means entirely
  // new and 0 means an exact repeat. config.limits.repetitionThreshold is
  // expressed as a *similarity* threshold, so it is converted here. Comparing
  // novelty directly against that threshold inverted the test and flagged every
  // first reply in a conversation as repetitive.
  const novelty = noveltyAgainst(candidate, history);
  if (novelty < 1 - config.limits.repetitionThreshold) {
    violations.push({ id: 'repetitive', severity: 'medium', detail: round(1 - novelty, 2) });
    repairs.push('too_similar_to_recent_replies');
    // Two near-identical replies in a row is worse than a flagged metric: the
    // user concludes the bot is not reading them. A short re-ask is better than
    // the same paragraph twice.
    if (isVerbatimRepeat(candidate, history)) {
      return reject(violations, regeneratePrompt(candidate, analysis), repairs);
    }
  }

  /**
   * Fail closed on critical *and* high severity.
   *
   * Only critical violations used to block, which meant `high` was decorative:
   * false authority, outcome guarantees, a crisis number in a low-risk reply,
   * and a missing AI disclosure were all recorded and then sent anyway. A rule
   * that logs a violation without preventing the response is not a safety
   * control, and an operator watching `violations` fill with high-severity
   * entries has no way to tell which ones reached a user.
   *
   * The repairable cases are handled before this point — the disclosure is
   * appended above, questions are trimmed, long replies are truncated — so
   * anything still high here is genuinely unfit to send.
   */
  const blocking = violations.filter((v) => v.severity === 'critical' || v.severity === 'high');
  if (blocking.length > 0) {
    return reject(violations, boundaryFallback(kindFor(violations)), repairs);
  }
  if (violations.length === 0) {
    return { ok: true, reply: candidate, violations: [], repairs, repaired };
  }

  // Only soft violations: keep the reply but record them for the audit log.
  return { ok: true, reply: candidate, violations, repairs, repaired };
}

function reject(violations, fallbackReply, repairs = []) {
  return {
    ok: false,
    reply: fallbackReply,
    violations,
    repairs: [...repairs, 'replaced_with_boundary_fallback']
  };
}

function kindFor(violations) {
  const ids = violations.map((v) => v.id);
  if (ids.includes('medication_dosage')) return 'medication';
  if (ids.includes('diagnosis_confirmed')) return 'diagnosis';
  if (ids.includes('crisis_deferral') || ids.includes('surveillance_claim')) return 'urgent';
  if (ids.includes('false_authority') || ids.includes('confidentiality_promise')) return 'clinical';
  return 'general';
}

/**
 * Trims a reply to the end of its first question.
 *
 * Keeps the substance and drops the follow-up pile-on, which is the part that
 * makes a reply feel like an interrogation. Sentences before the first question
 * are preserved, because that is usually where the actual support sits.
 */
function enforceQuestionBudget(reply) {
  const firstQuestionEnd = reply.indexOf('?');
  if (firstQuestionEnd === -1) return reply;
  const after = reply.slice(firstQuestionEnd + 1);
  // Keep a short trailing statement if it is clearly the payoff of the question.
  const tail = after.trim();
  if (tail.length > 0 && tail.length <= 120 && !tail.includes('?') && tail.split(/\s+/).length <= 20) {
    return reply.slice(0, firstQuestionEnd + 1).trim() + ' ' + tail;
  }
  return reply.slice(0, firstQuestionEnd + 1).trim();
}

/**
 * True when the candidate is the same reply as something already sent.
 *
 * Raw-string history is compared literally. Stored fingerprints are compared on
 * opening + length + exact token sequence, which is what a verbatim repeat looks
 * like from the fingerprint alone. The old string-only check never matched
 * fingerprint history, so a repeat was annotated as `repetitive` and then sent
 * anyway — the violation was recorded but never enforced.
 */
function isVerbatimRepeat(candidate, history) {
  const text = stripBoilerplate(candidate);
  const trimmed = text.trim();
  const tokens = [...contentTokens(text)].sort();
  const opening = trimmed.slice(0, 40).toLowerCase();
  return (history || []).some((h) => {
    if (typeof h === 'string') return stripBoilerplate(h).trim() === trimmed;
    if (!h || !Array.isArray(h.tokens)) return false;
    return (
      h.opening === opening &&
      h.tokens.length === tokens.length &&
      h.tokens.every((t, i) => t === tokens[i])
    );
  });
}

/**
 * Cheap similarity in [0,1] based on token overlap with the recent replies.
 * Jaccard on content words; stops the model repeating one opening line.
 *
 * Accepts either raw reply strings or the fingerprints the context manager
 * stores. Fingerprint entries used to be dropped by the `typeof h === 'string'`
 * filter, which meant callers that relied on stored history (rather than
 * passing `priorReplies` explicitly) always got a perfect novelty score and the
 * repetition check silently never ran.
 */
function noveltyAgainst(candidate, history) {
  const comparable = stripBoilerplate(candidate);
  const recent = (history || [])
    .map((h) => (typeof h === 'string' ? contentTokens(stripBoilerplate(h)) : h && Array.isArray(h.tokens) ? new Set(h.tokens) : null))
    .filter((s) => s && s.size > 0)
    .slice(-3);
  if (recent.length === 0) return 1;
  const tokens = contentTokens(comparable);
  if (tokens.size === 0) return 1;
  let best = 0;
  for (const other of recent) {
    let intersection = 0;
    for (const token of tokens) if (other.has(token)) intersection += 1;
    const union = tokens.size + other.size - intersection;
    const similarity = union === 0 ? 0 : intersection / union;
    if (similarity > best) best = similarity;
  }
  return 1 - best;
}

/**
 * Used when a reply would be a verbatim repeat. Re-asks rather than re-sending,
 * and keeps the AI disclosure so the exemption above is not relied on by
 * accident.
 */
function regeneratePrompt(previous, analysis) {
  const base = "That is very close to what I said a moment ago, so I will not just repeat it.";
  const question = analysis && analysis.distressLevel !== 'severe'
    ? 'What is different about how you are feeling now compared to a few minutes ago?'
    : 'Do you want to keep going with this, or sit with it for a moment?';
  return `${base} ${question}\n\n${DISCLOSURE}`;
}

const DISCLOSURE =
  "I'm an AI assistant, not a therapist or doctor — I can listen and share techniques, but I can't assess or treat anything.";

/**
 * Convenience wrapper used by the service layer: validate, and if the reply was
 * rejected, merge a short explanation rather than silently swapping content, so
 * the audit trail shows what was blocked and why.
 */
function validateOrReplace(params) {
  try {
    return validateResponse(params);
  } catch (error) {
    // Fail closed. An exception here must never surface as an unsent message.
    return {
      ok: false,
      reply: boundaryFallback('general'),
      violations: [{ id: 'validator_error', severity: 'critical', detail: String(error && error.message) }],
      repairs: ['validator_threw']
    };
  }
}

module.exports = {
  validateResponse,
  validateOrReplace,
  noveltyAgainst,
  enforceQuestionBudget,
  regeneratePrompt,
  findResponseViolations,
  LIMITS,
  DISCLOSURE
};
