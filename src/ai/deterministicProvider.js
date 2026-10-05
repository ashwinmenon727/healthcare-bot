'use strict';

/**
 * Deterministic composer.
 *
 * This is the default provider and the universal fallback. It is not a stub: it
 * is the composer the product actually runs on, and it is the reason the service
 * can treat a provider outage as a quality event rather than an availability
 * event.
 *
 * The decision to make it primary rather than a test double is deliberate. A
 * wellness tool that needs a third-party inference call to say "that sounds
 * exhausting, I'm glad you said it" has outsourced its core to a vendor, lost
 * its auditability, and made a network round trip a precondition for a human
 * reaching out for help.
 *
 * It works from the *analysis* rather than from templates matched to raw strings,
 * which is why two superficially similar messages get different replies.
 */

const DISCLOSURE =
  "I'm an AI assistant, not a therapist or doctor — I can listen and share techniques, but I can't assess or treat anything.";

const GREETINGS = ['Hi', 'Hey', 'Hello', 'Hi there', 'Hey there'];

function greeting(name, turnCount = 0) {
  const opener = GREETINGS[turnCount % GREETINGS.length];
  return `${opener}${name}. What is going on with you today?`;
}

/**
 * Substance disclosures get a specific, non-judgemental response.
 *
 * The requirement is that a user can say this without being lectured and without
 * being handed a generic "I hear you". Nothing here advises on use or on
 * stopping, because that is a conversation with a doctor or a counsellor.
 */
function substanceAcknowledgement(analysis, name) {
  const shame = analysis.primaryEmotion === 'shame' || analysis.primaryEmotion === 'guilt';
  const opening = shame
    ? `Using something to get through a hard stretch${name} does not make you a bad person, and the fact that you feel awful about it is not hypocrisy — it usually means you wanted a different way through.`
    : `Thank you for saying that${name} — it takes a bit to say out loud.`;
  return (
    `${opening}\n\n` +
    "I'm not going to tell you whether to use or stop, because that is a conversation with a doctor or a counsellor who can factor in what is going on in your head. " +
    'I can talk with you about how it is affecting you, and help you get ready to have that conversation if it would help.'
  );
}

const EVENT_ANCHORS = {
  exam: 'Exams carry a lot of weight at the same time, which makes the whole thing feel heavier than any single paper.',
  result: 'Results are a strange one to wait for, because there is nothing useful you can do with the waiting itself.',
  job: 'Work things have a way of bleeding into everything else, especially sleep.',
  breakup: 'A breakup keeps taking up space in your head long after the practical part is over.',
  grief: 'Grief does not follow a schedule, and other people usually move on faster than you do.',
  family: 'Family tension is hard because you cannot opt out of it.',
  health: 'Health worries are hard because you cannot check them the way you can check other things.',
  money: 'Money stress compresses every other decision, which is why it can feel like it is about everything.'
};

function eventOf(analysis) {
  return (analysis.temporalContext && analysis.temporalContext.event) || null;
}

/**
 * `{{name}}` marks where the display name goes. It is a placeholder rather than
 * interpolation because the name is not always at the end of the sentence: it
 * reads as an address in some openers ("That sounds really bleak, Sam, and I'm
 * glad you said it") and as a vocative in others.
 */
const OPENERS = {
  sadness: ['That sounds heavy{{name}}.', 'That sounds like a lot to be carrying{{name}}.', 'That sounds tiring in a specific way{{name}}.'],
  anxiety: ['That sounds like a lot of nervous energy{{name}}.', 'That kind of uncertainty is hard to sit with{{name}}.', 'That sounds genuinely stressful{{name}}.'],
  fear: ['That sounds frightening{{name}}.', 'Fear like that is hard to argue with{{name}}.', 'That sounds genuinely scary{{name}}.'],
  anger: ['That sounds frustrating{{name}}.', 'That sounds like it has been building{{name}}.', 'Being that angry usually means something got crossed{{name}}.'],
  frustration: ['That sounds genuinely irritating{{name}}.', 'Blocked like that wears you down{{name}}.', 'That sounds maddening{{name}}.'],
  loneliness: ['That sounds lonely{{name}}.', 'That kind of isolation is harder than it looks from outside{{name}}.', 'Feeling on your own with it{{name}} is a real thing.'],
  shame: ['That sounds hard to hold{{name}}.', 'Shame is a heavy thing to bring to a chat{{name}}.', 'That sounds like you are being harsh with yourself{{name}}.'],
  guilt: ['That sounds like a lot of guilt to be sitting with{{name}}.', 'Carrying that much guilt is exhausting{{name}}.'],
  grief: ["I'm sorry you are dealing with this{{name}}.", 'That sounds like real loss{{name}}.', 'Grief that has not finished is still going on{{name}}.'],
  overwhelm: ['That sounds completely full{{name}}.', 'Being at capacity with everything at once is its own thing{{name}}.', 'That sounds like there is no room left{{name}}.'],
  stress: ['That sounds like a lot of pressure{{name}}.', 'That sounds stretched thin{{name}}.', 'Running at that level for long is its own problem{{name}}.'],
  hopelessness: ["That sounds really bleak{{name}}, and I'm glad you said it.", 'When it gets that flat{{name}}, saying it out loud matters.'],
  joy: ['That sounds genuinely good{{name}}.', "That's lovely to hear{{name}}.", 'Good{{name}} — properly good, not "fine" good.'],
  neutral: ['I hear you{{name}}.', 'Thanks for telling me{{name}}.', 'I am listening{{name}}.'],
  confusion: ['That sounds genuinely confusing{{name}}.', 'Being unclear about something is unsettling{{name}}.']
};

/**
 * Builds a reflection from the *specific* content of the message: which event,
 * which emotion, which need. Falls back through deliberately varied phrasings so
 * the bot does not sound like a form letter.
 */
function reflection(userText, analysis, name, turnCount = 0) {
  const emotion = analysis.primaryEmotion;
  const needs = analysis.needs || [];
  const anchor = EVENT_ANCHORS[eventOf(analysis)];

  const pool = OPENERS[emotion] || OPENERS.neutral;
  /**
   * Variation is indexed on the turn count first, then the message shape. The
   * original used message length alone, so two consecutive turns with similar
   * length and emotion ("I am terrified" / "still terrified about it") produced
   * a byte-identical opener, which is what made the bot feel scripted.
   */
  const opener = pool[(turnCount + (analysis.rawLength || 0) + (needs.length || 0)) % pool.length]
    .replace(/\{\{name\}\}/g, name);
  return anchor ? `${opener} ${anchor}` : opener;
}

/**
 * Composes a reply.
 *
 * @param {object} params
 * @param {string} params.userText
 * @param {object} params.analysis MessageAnalysis
 * @param {object} [params.plan] ResponsePlan
 * @param {string} [params.displayName]
 * @param {number} [params.turnCount]
 * @returns {string}
 */
function mockProvider({ userText, analysis, plan, displayName = '', turnCount = 0 } = {}) {
  const name = displayName ? `, ${displayName}` : '';
  const safeAnalysis = analysis || {};
  const parts = [];

  // 1. Open with the right kind of acknowledgement for the plan.
  if (plan && plan.type === 'greeting') {
    parts.push(greeting(name, turnCount));
  } else if (plan && plan.type === 'substance') {
    parts.push(substanceAcknowledgement(safeAnalysis, name));
  } else {
    parts.push(reflection(userText, safeAnalysis, name, turnCount));
  }

  // 2. If the plan has a technique, offer it as an option, never an instruction.
  if (plan && plan.technique && plan.techniqueText) {
    parts.push(plan.techniqueText);
  }

  // 3. Close with at most one useful question, chosen from the analysis.
  if (plan && plan.followUp) {
    parts.push(plan.followUp);
  }

  // 4. Disclosure. Present in every reply.
  parts.push(DISCLOSURE);

  return parts.filter(Boolean).join('\n\n');
}

module.exports = {
  mockProvider,
  greeting,
  reflection,
  substanceAcknowledgement,
  eventOf,
  OPENERS,
  EVENT_ANCHORS,
  GREETINGS,
  DISCLOSURE
};
