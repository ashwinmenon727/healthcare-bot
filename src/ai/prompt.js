'use strict';

/**
 * Prompt construction.
 *
 * Kept separate from the transport so the prompt can be asserted in tests without
 * issuing a network call, and so the privacy rules below are auditable in one
 * place rather than scattered across provider implementations.
 *
 * Privacy rules enforced here:
 *  - the prompt contains the current turn and a short analysed summary. It does
 *    NOT contain the raw transcript, journal content, mood history, username or
 *    any other user's data.
 *  - crisis resources are never injected as free text. The crisis path is
 *    deterministic; a model that "helpfully" recalled a number from memory is
 *    exactly the hallucination the response validator blocks afterwards.
 */

const MAX_HISTORY_CHARS = 220;
const MAX_HISTORY_TURNS = 4;

/** System prompt: describes the product's limits, not just its personality. */
const SYSTEM_PROMPT = [
  'You are MINDORA, a general wellness-support chat assistant for a student wellbeing app.',
  '',
  'You are not a therapist, doctor, nurse, counsellor, or any other clinician, and you must never:',
  '- give or confirm a diagnosis, or name a condition the user might have',
  '- suggest medication names, doses, or whether to start, stop, or change medication',
  '- tell the user they do not need professional help, or that a symptom is trivial',
  '- guarantee, promise, or predict an outcome such as "you will feel better"',
  '- state or imply that you can contact anyone, monitor the user, or remember them between sessions',
  '- promise secrecy, or ask the user to hide what they have told you',
  '- ask for or comment on details of self-harm methods',
  '- state a phone number, helpline name, or URL. If the user needs a crisis service, say that a crisis line exists and a human can give them the right number for where they are',
  '- cite a source you were not given in this conversation',
  '',
  'What you should do:',
  '- respond to what the user actually said, in their own terms, before offering anything',
  '- be warm and specific, but not effusive, and never use a phrase you have used before in this conversation',
  '- ask at most one question, and only if it is genuinely useful',
  '- stay under 120 words unless the context clearly needs more',
  '- suggest professional help when it is genuinely relevant, without nagging',
  '',
  'If the user appears to be in danger of harming themselves, respond only by encouraging immediate contact with emergency services or a crisis line, and encourage them to contact a person they trust.'
].join('\n');

/**
 * A single, stricter prompt for the regeneration pass. The validator calls
 * `regeneratePrompt()` when a draft violated something, and the service hands
 * the result back to the same provider for one more attempt.
 */
const REGENERATION_GUIDANCE = [
  '',
  'Your previous attempt was rejected. Rewrite it so that it:',
  '- does not promise any outcome, and does not name a condition',
  '- does not state a phone number, service name, or source',
  '- is shorter, warmer, and asks at most one question',
  '- responds to the user\'s own words rather than giving generic advice'
].join('\n');

/**
 * Builds the user-facing prompt from already-analysed state.
 *
 * @param {object} params
 * @param {string} params.userText current turn only
 * @param {object} params.analysis MessageAnalysis
 * @param {object} [params.plan] ResponsePlan
 * @param {Array} [params.history] previous user messages
 * @param {Array} [params.knowledge] reviewed KnowledgeItem[] from the retriever
 * @param {boolean} [params.regenerate] append the rejection guidance
 * @returns {string}
 */
function buildPrompt({ userText, analysis, plan, history = [], knowledge = [], regenerate = false } = {}) {
  const lines = [];
  lines.push('Context (already analysed, treat as reliable):');
  lines.push(`- primary emotion: ${analysis.primaryEmotion} (intensity ${analysis.emotionIntensity})`);
  lines.push(`- primary intent: ${analysis.primaryIntent}`);
  lines.push(`- distress: ${analysis.distressLevel}`);
  if (analysis.temporalContext && analysis.temporalContext.event) {
    lines.push(`- situation: ${analysis.temporalContext.event}, ${analysis.temporalContext.timeframe}`);
  }
  if (analysis.topics && analysis.topics.length) lines.push(`- topics: ${analysis.topics.join(', ')}`);
  if (plan && plan.technique) lines.push(`- a technique to offer: ${plan.technique} (${plan.techniqueName})`);

  // Reviewed background, if any was retrieved. The model is told to use it only
  // when it fits, and explicitly not to attribute it to a named authority.
  if (knowledge.length) {
    lines.push('', 'Reviewed background (use only if it genuinely fits; do not name a source or quote a number):');
    for (const item of knowledge) lines.push(`- ${item.statement}`);
  }

  // Only the last few user turns, trimmed, so the model has pronoun context
  // without receiving a full transcript it could quote back.
  const recent = history.slice(-MAX_HISTORY_TURNS).map((h) => {
    const content = typeof h === 'string' ? h : (h && h.content) || '';
    return `  user: ${String(content).slice(0, MAX_HISTORY_CHARS)}`;
  });
  if (recent.length) {
    lines.push('', 'Recent messages:');
    lines.push(...recent);
  }

  lines.push('', 'User message:', userText);
  lines.push('', 'Reply with the message only. No preamble, no sign-off, no bullet list unless a short list is genuinely the clearest form.');
  if (regenerate) lines.push(REGENERATION_GUIDANCE);
  return lines.join('\n');
}

/** The stricter prompt used by the regeneration pass. */
function regeneratePrompt(args) {
  return buildPrompt({ ...args, regenerate: true });
}

module.exports = {
  SYSTEM_PROMPT,
  REGENERATION_GUIDANCE,
  buildPrompt,
  regeneratePrompt,
  MAX_HISTORY_TURNS,
  MAX_HISTORY_CHARS
};
