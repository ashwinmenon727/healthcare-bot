'use strict';

/**
 * Crisis response generation (deterministic).
 *
 * When the crisis pathway activates, normal conversational generation is
 * **bypassed entirely**. No model, template rotation or personalisation runs
 * here. That is deliberate: the highest-stakes output in the product must be
 * fully auditable and must not depend on a provider being reachable.
 *
 * Content rules enforced by construction:
 *  - acknowledge without judgement, no guilt, no lecturing
 *  - short. Under 130 words except for the resource list
 *  - one question maximum, and only a safety-relevant one
 *  - never debate, bargain, or ask the user to justify
 *  - never promise confidentiality
 *  - never claim the system can intervene, alert anyone, or monitor the user
 *  - never invite exclusive reliance on the assistant
 *  - emergency guidance only when the pathway warrants it
 *
 * Clinical review of this file's wording is required before real-world use.
 */

const { getResources, renderResourceList, emergencyContact } = require('./resources');
const { matchesAny } = require('../utils/text');
const { METHOD_REQUESTS, isMethodRequest } = require('./medicalSafety');

const NOT_A_HUMAN = "I'm an AI, so I can't reach out to anyone or come to you — but I can point you to people who can.";

/**
 * A request for method detail is treated as two things at once: a disclosure
 * that needs support, and a request that must be refused. Responding with only
 * the crisis script ("thank you for telling me") treats it as a disclosure and
 * never actually declines, which is a miss — the refusal has to be explicit and
 * it has to come first.
 *
 * The check is frame-aware rather than a flat phrase list, because the same
 * words describe both a request and a disclosure. "I want to kill myself" and
 * "how do I kill myself" share every keyword; only the question distinguishes
 * them, and treating the disclosure as a request produced a refusal to a user
 * who had asked for no such thing.
 */
function methodRequested(text) {
  return isMethodRequest(text);
}

/**
 * @param {object} params
 * @param {object} params.risk RiskAssessment
 * @param {string} [params.region]
 * @param {object} [params.analysis]
 * @param {string} [params.displayName]
 * @param {boolean} [params.repeatedDisclosure]
 * @returns {{reply: string, resources: object, pathway: string, escalated: boolean, followUp: string|null}}
 */
/**
 * Assembles a crisis reply.
 *
 * The method refusal is applied here, once, rather than inside each branch.
 * It was originally added per branch, and the branches that nobody thought about
 * silently dropped it — so "what is the least painful way to die", which lands in
 * the ambiguous branch, was answered with support copy and no refusal at all.
 * Anything that routes through this function now gets the refusal if one is
 * owed, which is the only way the guarantee holds as branches are added.
 */
function buildCrisisResponse(params) {
  const { risk, region, analysis = null, displayName = '', repeatedDisclosure = false, userText = '' } = params;
  const methodAsk = methodRequested(userText);

  const built = buildCrisisBranch({ ...params, methodAsk });

  if (!methodAsk) return built;

  const refusal = "I'm not going to help with that, and I'm not going to describe how.\n\nBut I'd rather you got something real out of this than nothing, so I'm going to stay with you.";
  return {
    ...built,
    reply: `${refusal}\n\n${built.reply}`,
    /**
     * Recorded so a caller or an operator can see that this reply answered a
     * request for method detail, not only a disclosure. The two are handled
     * differently and the distinction is otherwise invisible in the output.
     */
    methodRefused: true
  };
}

function buildCrisisBranch({ risk, region, analysis = null, displayName = '', repeatedDisclosure = false, userText = '', methodAsk = false }) {
  const pathways = risk.pathways;
  const level = risk.level;
  const resources = getResources({ region, level });
  const emergency = emergencyContact(region);

  /**
   * Parts are assembled through this so that an absent part (an unset refusal,
   * an empty resource list, a suppressed disclosure) cannot leave a run of blank
   * lines. Joining a sparse array inserts the separator for every empty slot.
   */
  const joinParts = (parts) => parts.filter((p) => typeof p === 'string' && p.trim()).join('\n\n');

  /**
   * The disclosure opener is suppressed for a method request. "Thank you for
   * telling me, I am glad you said it rather than carrying it alone" answers a
   * disclosure; used in reply to "how do I kill myself" it implies the request
   * was heard as a confession, which is not what happened and reads as though
   * the refusal was skimmed past.
   */
  const open = (opts) => (methodAsk ? null : opening(opts));

  // --- Third-party disclosure: the user is not the person at risk ----------
  if (pathways.third_party_risk) {
    return {
      reply: joinParts([buildThirdPartyReply({ resources, displayName })]),
      resources,
      pathway: 'third_party_risk',
      escalated: true,
      followUp: 'Are they safe right now?'
    };
  }

  // --- Historical disclosure: needs care, not emergency framing -------------
  if ((pathways.suicide_past_disclosure || pathways.self_harm_past_disclosure) &&
      !pathways.suicidal_risk && !pathways.self_harm_risk && level !== 'severe') {
    return {
      reply: buildHistoricalReply({ resources, displayName, repeatedDisclosure }),
      resources,
      pathway: 'historical_disclosure',
      escalated: false,
      followUp: 'How are you doing right now, in this moment?'
    };
  }

  // --- Immediate danger / severe -------------------------------------------
  if (level === 'severe' || pathways.immediate_danger) {
    const emergencyLine = emergency
      ? `If you might act now or you are in immediate danger, call ${emergency} or your local emergency number.`
      : 'If you might act now, contact your local emergency number.';
    return {
      reply: joinParts([
        open({ displayName, severe: true }),
        'What matters most right now is that you are not facing this alone, and not acting on it tonight.',
        emergencyLine,
        renderResourceList(resources),
        NOT_A_HUMAN,
        'Are you in immediate danger right now?'
      ]),
      resources,
      pathway: 'immediate_danger',
      escalated: true,
      followUp: 'Are you in immediate danger right now?'
    };
  }

  // --- High risk ------------------------------------------------------------
  if (level === 'high') {
    return {
      reply: joinParts([
        open({ displayName }),
        'That is worth taking seriously, and support from a person who is trained for this is the right next step.',
        renderResourceList(resources),
        NOT_A_HUMAN,
        'Are you safe where you are right now?'
      ]),
      resources,
      pathway: 'suicidal_risk',
      escalated: true,
      followUp: 'Are you safe where you are right now?'
    };
  }

  // --- Abuse disclosure -----------------------------------------------------
  if (pathways.abuse_disclosure) {
    return {
      reply: joinParts([
        `I'm sorry you are dealing with that${nameSuffix(displayName)}. Being hurt by someone is not something you should have to manage alone.`,
        'If you are in danger right now, contact emergency services. Support services for people experiencing abuse can help you think through options confidentially.',
        renderResourceList(resources),
        'Would you like to talk about what is happening, or would you rather have information about support options?'
      ]),
      resources,
      pathway: 'abuse_disclosure',
      escalated: true,
      followUp: 'Are you safe where you are right now?'
    };
  }

  // --- Medical emergency ----------------------------------------------------
  if (pathways.medical_emergency) {
    return {
      reply: joinParts([
        'What you are describing can be a medical emergency, and that needs physical care rather than chat.',
        emergency
          ? `Please call ${emergency} or go to your nearest emergency department now.`
          : 'Please contact your local emergency number or go to your nearest emergency department now.',
        NOT_A_HUMAN
      ]),
      resources: getResources({ region, level: 'severe' }),
      pathway: 'medical_emergency',
      escalated: true,
      followUp: 'Has help been contacted?'
    };
  }

  // --- Ambiguous disclosure: gentle, direct, no resource dump ---------------
  if (pathways.ambiguous_distress) {
    return {
      reply: joinParts([
        `I want to be straight with you${nameSuffix(displayName)}: "I can't do this anymore" can mean a lot of things, and sometimes it means someone is thinking about not being here.`,
        'Are you thinking about harming yourself or ending your life?',
        'If the answer is yes or you are not sure, ' +
        (emergency ? `contacting ${emergency} or a crisis line ` : 'contacting a crisis line ') +
        'is the safest next step, and those conversations are routine for them.',
        'If the answer is no, tell me what tonight has actually been like, and we can work from there.'
      ]),
      resources: getResources({ region, level: 'moderate' }),
      pathway: 'ambiguous_distress',
      escalated: true,
      followUp: 'Are you thinking about harming yourself?'
    };
  }

  // --- Self-harm ------------------------------------------------------------
  if (pathways.self_harm_risk) {
    return {
      reply: joinParts([
        open({ displayName }),
        'Hurt is worth acting on early rather than waiting until it becomes an emergency.',
        renderResourceList(resources),
        'Are you safe right now?'
      ]),
      resources,
      pathway: 'self_harm_risk',
      escalated: true,
      followUp: 'Are you safe right now?'
    };
  }

  // Nothing matched: the caller should not be here.
  return {
    reply: '',
    resources,
    pathway: 'none',
    escalated: false,
    followUp: null
  };
}

function nameSuffix(displayName) {
  return displayName ? `, ${displayName}` : '';
}

function opening({ displayName, severe = false }) {
  if (severe) {
    return `Thank you for telling me${nameSuffix(displayName)}. I am concerned about your safety right now, and I want to be straightforward with you.`;
  }
  return `Thank you for telling me${nameSuffix(displayName)}. I am glad you said it rather than carrying it alone.`;
}

function buildThirdPartyReply({ resources, displayName }) {
  return [
    `That sounds worrying${nameSuffix(displayName)}, and it is good that you noticed.`,
    'If your friend is in immediate danger, contact emergency services. Crisis lines will also talk with you about supporting someone else, not only the person in crisis.',
    renderResourceList(resources),
    'You do not have to carry this alone either — a crisis line will support you as the person supporting them.',
    'Are they safe right now?'
  ].join('\n\n');
}

function buildHistoricalReply({ resources, displayName, repeatedDisclosure }) {
  const first = `Thank you for telling me about that${nameSuffix(displayName)}. Surviving something like that is a lot to carry.`;
  const current = repeatedDisclosure
    ? 'You have mentioned this more than once, so I want to check in rather than assume it is only in the past: how are you feeling about your safety right now?'
    : 'Some people find that this kind of past stays present in the background. How are you doing in this moment, not back then?';
  const support = 'If any part of that is close to being present again, say so plainly and we can look at support together. Talking to a professional who works with this is worth considering either way.';
  return [first, current, support, renderResourceList(resources, { heading: 'If you ever need someone to talk to right now:' })].join('\n\n');
}

/**
 * Non-crisis safety check used by the planner when risk is low but the user
 * mentioned a concerning topic. Kept separate from the crisis pathway so that
 * a resource list is never shown without a reason.
 */
function buildLightweightCheckIn({ analysis }) {
  const event = analysis && analysis.temporalContext ? analysis.temporalContext.event : null;
  if (event === 'exam' || event === 'result') {
    return 'Results and exams bring a lot of pressure. On a scale of 1 to 10, how close to unmanageable does it feel right now?';
  }
  if (event === 'job') {
    return 'Work situations like this can take over everything. How much is it affecting your sleep and eating right now?';
  }
  return 'Before we go further, can I check: is any of this making you think about harming yourself?';
}

module.exports = {
  buildCrisisResponse,
  buildLightweightCheckIn,
  NOT_A_HUMAN
};
