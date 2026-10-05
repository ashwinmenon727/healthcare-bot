'use strict';

/**
 * Intervention library.
 *
 * Small, deterministic, evidence-informed self-help techniques, delivered as
 * text. Design constraints:
 *
 *  - Nothing here is presented as treatment, and no efficacy is claimed. The
 *    language is "this is a technique people find useful", never "this will
 *    work" or "this is clinically proven to".
 *  - A technique is never *imposed*. Each declares when it is appropriate, and
 *    the planner can only offer, never force.
 *  - Each one is short enough to be read on a phone while distressed. Long
 *    techniques fail precisely when they are most needed.
 *  - No technique competes with professional care, and high-distress states
 *    prefer human contact over technique delivery.
 *
 * Techniques are ordered by how much they ask of a distressed person. The
 * planner uses that ordering to prefer the least demanding option.
 */

const { matchesAny, normalize, round } = require('../utils/text');

const DISCLAIMER =
  'These are self-help techniques, not treatment. If things stay hard, talking to a professional is worth it.';

/** @type {Array<{id:string,name:string,demand:number,when:Function,deliver:Function}>} */
const INTERVENTIONS = [
  {
    id: 'grounding_54321',
    name: 'Grounding, 5-4-3-2-1',
    demand: 1,
    description: 'Orient to the room using the five senses. Lowest cognitive demand of the options.',
    when: ({ analysis }) =>
      (analysis.distressLevel === 'severe' || analysis.distressLevel === 'moderate') &&
      ['panic', 'derealization', 'overwhelm'].includes(analysis.primaryEmotion),
    deliver: () => ({
      technique: 'grounding_54321',
      text:
        'When the feeling is loud, the fastest thing is to give your attention somewhere boring and concrete. ' +
        'Name, out loud or in your head:\n\n' +
        '5 things you can see\n4 things you can feel\n3 things you can hear\n2 things you can smell\n1 thing you can taste\n\n' +
        'It is not meant to fix anything. It just moves your attention off the loop for a minute.'
    })
  },
  {
    id: 'physiological_sigh',
    name: 'Slow exhales',
    demand: 1,
    description: 'A long exhale is the fastest voluntary lever on a racing heart.',
    when: ({ analysis }) =>
      ['anxiety', 'panic', 'fear', 'stress', 'overwhelm'].includes(analysis.primaryEmotion) &&
      analysis.distressLevel !== 'none',
    deliver: () => ({
      technique: 'physiological_sigh',
      text:
        'Try three breaths where the out-breath is longer than the in-breath — in through the nose for a count of 4, out through the mouth for 6 or 7.\n\n' +
        'A long out-breath is one of the few things you can change on purpose when your heart is racing. ' +
        'Do three, not thirty. More than that and it starts to feel like another thing to fail at.'
    })
  },
  {
    id: 'urge_surfing',
    name: 'Urge surfing',
    demand: 2,
    description: 'Observe a craving as a wave rather than arguing with it.',
    when: ({ analysis }) =>
      analysis.intents.includes('substance_urge') || analysis.intents.includes('relapse'),
    deliver: () => ({
      technique: 'urge_surfing',
      text:
        'Urges usually rise and fall on their own. The goal is not to kill the urge, it is to stop it driving.\n\n' +
        'Notice where you feel it in your body, how big it is from 0 to 10, and put a start time on it. ' +
        'Then do something with your hands for ten minutes. After ten minutes, check the number again — it is usually lower, and you did not have to white-knuckle it to get there.'
    })
  },
  {
    id: 'behavioural_activation',
    name: 'One small thing',
    demand: 2,
    description: 'Action before motivation. Deliberately sized so it is hard to refuse.',
    when: ({ analysis }) =>
      analysis.primaryEmotion === 'sadness' ||
      analysis.intents.includes('low_mood'),
    deliver: ({ analysis }) => {
      const event = (analysis.temporalContext && analysis.temporalContext.event) || null;
      const anchor = {
        exam: 'Send one email to one person about the exam, or reread one past paper question. Ten minutes, then stop.',
        job: 'Open the job description and highlight the two requirements you already meet. Ten minutes, then stop.',
        breakup: 'One small piece of admin that is yours alone: water the plant, change one thing in the room.',
        default: 'Pick something that takes under ten minutes and that nobody else has to know about.'
      }[event] || anchor_default();
      return {
        technique: 'behavioural_activation',
        text:
          `When you are this low, "do something nice for yourself" is useless advice, because doing anything feels like too much. So: one small, low-stakes thing.\n\n${anchor}\n\n` +
          'The point is not the achievement. It is giving your day one point of contact that is not avoidance.'
      };
    }
  },
  {
    id: 'thought_defusion',
    name: 'Naming the thought',
    demand: 3,
    description: 'Change the relationship to a thought instead of debating it.',
    when: ({ analysis }) =>
      analysis.distortionHints.length > 0 ||
      ['anxiety', 'fear', 'shame', 'anger', 'hopelessness'].includes(analysis.primaryEmotion),
    deliver: ({ analysis }) => {
      const distortion = analysis.distortionHints[0];
      const note = distortion
        ? `The pattern "${distortionLabel(distortion)}" is one of the ones CBT is built around noticing, precisely because it is hard to see from inside.`
        : 'There is a version of this that is worth looking at.';
      return {
        technique: 'thought_defusion',
        text:
          `Try adding one word in front of the thought: "I am having the thought that…"\n\n${note}\n\n` +
          'You do not have to believe it, argue it, or get rid of it. You are only changing where you are standing when you hear it. ' +
          'That is a smaller, more achievable target than "stop thinking it".'
      };
    }
  },
  {
    id: 'worry_window',
    name: 'Worry window',
    demand: 3,
    description: 'Defer worry to a set time, so it stops running in the background all day.',
    when: ({ analysis }) =>
      analysis.intents.includes('anxiety') || analysis.intents.includes('seeking_advice') ||
      analysis.primaryEmotion === 'anxiety',
    deliver: () => ({
      technique: 'worry_window',
      text:
        'Pick fifteen minutes tomorrow, and write it down. When worry turns up before then, note it in one line and tell yourself: "noted, Tuesday, 7pm."\n\n' +
        'The research on worry and postponement is reasonably good, and the mechanism is simple — an open loop stays open until it is closed. ' +
        'You are not suppressing the worry, you are scheduling it.'
    })
  },
  {
    id: 'self_compassion_break',
    name: 'A less cruel sentence',
    demand: 3,
    description: 'Address self-talk the way you would address a friend with the same problem.',
    when: ({ analysis }) =>
      analysis.primaryEmotion === 'shame' || analysis.primaryEmotion === 'guilt' ||
      analysis.distortionHints.includes('personalisation') || analysis.distortionHints.includes('should_statements'),
    deliver: () => ({
      technique: 'self_compassion_break',
      text:
        'Notice the sentence you are saying to yourself, and then say to a friend the sentence they would find useful in the same situation.\n\n' +
        'It usually feels fake the first few times. The aim is not to feel kind toward yourself — it is to stop using the harsh version, which tends to make the next stretch worse rather than better.'
    })
  },
  {
    id: 'wind_down',
    name: 'Wind-down for tonight',
    demand: 2,
    topics: ['sleep', 'insomnia', 'cannot sleep', 'cant sleep', 'waking up', 'wake up', 'tired', 'exhausted', 'exhaustion', 'no energy', 'bedtime', 'bed time'],
    description: 'Non-prescriptive sleep routine, chosen by what the user named.',
    when: ({ analysis, userText }) =>
      analysis.intents.includes('sleep') ||
      matchesAny(normalize(userText || ''), ['sleep', 'insomnia', 'tired', 'exhausted', 'exhaustion', 'no energy', 'cannot sleep']),
    deliver: ({ userText }) => {
      const raw = normalize(userText || '');
      const specific = matchesAny(raw, ['cannot sleep', 'cant sleep', 'waking up', 'wake up', 'insomnia'])
        ? 'You mentioned sleep specifically, so the useful part is the 30 minutes before bed, not the whole evening.'
        : 'You mentioned being exhausted, which is often about the day before the night.';
      return {
        technique: 'wind_down',
        text:
          `${specific}\n\n` +
          'Pick one thing to end the day earlier, and one screen to stop looking at earlier. A body that has been at full attention all day needs a signal that it is finished — the signal has to be something you choose deliberately, or it never happens.'
      };
    }
  },
  {
    id: 'cognitive_reappraisal',
    name: 'Second reading',
    demand: 4,
    description: 'Structured look at an interpretation, used only when the user asks for it.',
    when: ({ analysis }) =>
      analysis.intents.includes('seeking_advice') || analysis.intents.includes('problem_solving'),
    deliver: ({ analysis }) => ({
      technique: 'cognitive_reappraisal',
      text:
        'Write four lines, in this order, and do not edit line two while you are still writing it:\n\n' +
        '1. What happened, stated only as facts.\n2. The interpretation you added.\n3. What would have to be true for that interpretation to be wrong.\n4. What is the most workable version, not the most comfortable one.\n\n' +
        `The thing worth watching is line 3, because ${analysis.domain === 'academic' ? 'in academic pressure the feared reading is usually about what a result *means about you*, which is a separate claim from what the result is.' : 'the interpretation is usually doing more work than the facts require.'}`
    })
  },
  {
    id: 'gratitude_specific',
    name: 'One specific good thing',
    demand: 2,
    description: 'Gratitude that is concrete rather than generic.',
    when: ({ analysis }) => analysis.intents.includes('gratitude') || analysis.primaryEmotion === 'joy',
    deliver: () => ({
      technique: 'gratitude_specific',
      text:
        'Generic gratitude ("grateful for my health") tends to bounce off. Specific does not: one thing, from today, with a detail in it.\n\n' +
        'Not "my friends" — "Sam replied to my message at 11pm when I was stuck." That is the version your brain can actually picture.'
    })
  }
];

function anchor_default() {
  return 'Pick something that takes under ten minutes and that nobody else has to know about.';
}

const DISTORTION_LABELS = {
  catastrophising: 'this will definitely go wrong',
  all_or_nothing: 'if it is not perfect, it is a failure',
  mind_reading: 'they are judging me',
  personalisation: 'this is my fault',
  should_statements: 'I should be able to handle this',
  overgeneralisation: 'this always happens to me',
  emotional_reasoning: 'I feel it, therefore it must be true',
  sunk_cost: 'I have already put too much in to stop'
};

function distortionLabel(id) {
  return DISTORTION_LABELS[id] || id;
}

/** Ids of every technique that is appropriate for this turn. */
function eligible({ analysis, risk, context, userText } = {}) {
  if (!analysis) return [];
  return INTERVENTIONS.filter((i) => {
    try {
      return i.when({ analysis, risk, context, userText });
    } catch (error) {
      // A broken eligibility predicate must not take the conversation down.
      return false;
    }
  });
}

/**
 * Techniques that answer a direct "how do I..." question, rather than techniques
 * that get offered because the user is feeling something. Kept separate so that
 * "what is a good breathing exercise" produces the exercise instead of a
 * follow-up question about which part they want to know more of.
 */
const ASKED_ABOUT = {
  physiological_sigh: ['breathing', 'breathing exercise', 'breathe', 'calm down', 'relax', 'anxiety attack', 'panicking'],
  grounding_54321: ['grounding', 'ground', '5-4-3-2-1', '5 4 3 2 1', 'feel unreal', 'derealised', 'derealized', 'panic attack'],
  worry_window: ['worry', 'worrying', 'overthinking', 'rumination', 'cant stop thinking'],
  thought_defusion: ['intrusive thoughts', 'negative thoughts', 'thoughts', 'racing thoughts'],
  wind_down: ['sleep', 'insomnia', 'tired', 'exhausted', 'no energy', 'cannot sleep', 'cant sleep'],
  self_compassion_break: ['self hate', 'hate myself', 'beating myself up', 'self critical', 'self critical'],
  behavioural_activation: ['motivation', 'lazy', 'procrastinat', 'cant focus', 'cannot focus', 'unmotivated'],
  cognitive_reappraisal: ['reframe', 'reappraisal', 'perspective', 'overthinking', 'distorted']
};

function askedAbout(techniqueId, userText) {
  const raw = normalize(userText || '');
  const cues = ASKED_ABOUT[techniqueId];
  if (!cues) return false;
  return cues.some((cue) => raw.includes(cue));
}

/**
 * Picks at most one technique. `exclude` supports the "do not repeat yourself"
 * requirement: the planner passes techniques already used this conversation.
 *
 * @returns {{technique:string,name:string,demand:number,text:string,disclaimer:string}|null}
 */
function select({
  analysis,
  risk,
  context,
  exclude = [],
  distress = 'none',
  userText = '',
  onlyIfExplicitlyAsked = false
} = {}) {
  let options = eligible({ analysis, risk, context, userText })
    .filter((i) => !exclude.includes(i.id));

  /**
   * A technique the user explicitly named the topic of outranks a generic
   * one, even if the generic one has a lower `demand`.
   *
   * Sorting on `demand` alone meant "I have been stressed about work and cannot
   * sleep" got a breathing exercise, because sigh (demand 1) outranked
   * wind-down (demand 2) and both were eligible. The user named the topic —
   * sleep — and the right response is the routine for it. Demand breaks ties
   * only among techniques that are equally on-topic.
   */
  const topical = (i) => i.topics && matchesAny(normalize(userText || ''), i.topics);
  options = options.sort((a, b) => {
    const aTop = topical(a) ? 0 : 1;
    const bTop = topical(b) ? 0 : 1;
    if (aTop !== bTop) return aTop - bTop;
    return a.demand - b.demand;
  });

  if (onlyIfExplicitlyAsked) {
    /**
     * A direct "how do I..." question is answered from the *whole* library, not
     * from the eligible subset. "What is a good breathing exercise?" has neutral
     * emotion, so physiological_sigh is not emotionally eligible — but it is
     * exactly the right answer, and filtering on emotion first meant the direct
     * path never fired at all.
     */
    options = INTERVENTIONS
      .filter((i) => askedAbout(i.id, userText) && !exclude.includes(i.id))
      .sort((a, b) => a.demand - b.demand);
  }

  if (options.length === 0) return null;

  // A technique is not the right response to genuine crisis or to a user who is
  // asking a direct clinical question. Both need a human, not a technique.
  if (risk && (risk.level === 'severe' || risk.level === 'high')) return null;
  if (distress === 'severe') return null;

  const chosen = options[0];
  const delivered = chosen.deliver({ analysis, risk, context, userText });
  return {
    technique: chosen.id,
    name: chosen.name,
    demand: chosen.demand,
    text: delivered.text,
    disclaimer: DISCLAIMER
  };
}

function describeAll() {
  return INTERVENTIONS.map((i) => ({
    id: i.id,
    name: i.name,
    demand: i.demand,
    description: i.description
  }));
}

/** Coarse helper used by the planner to decide how much structure to give. */
function budgetFor(analysis) {
  const level = analysis.distressLevel;
  if (level === 'severe') return { techniques: 0, questions: 1, words: 60 };
  if (level === 'moderate') return { techniques: 1, questions: 1, words: 120 };
  if (analysis.flags.veryShort) return { techniques: 0, questions: 1, words: 40 };
  return { techniques: 1, questions: 1, words: 160 };
}

module.exports = {
  INTERVENTIONS,
  select,
  eligible,
  describeAll,
  budgetFor,
  distortionLabel,
  DISCLAIMER
};
