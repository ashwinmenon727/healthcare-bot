'use strict';

/**
 * Contextual understanding: what is this message *about*, *when*, and *in
 * reference to what*?
 *
 * The two capabilities the original system entirely lacked:
 *   - temporal grounding ("exam tomorrow", "since Monday", "in three weeks")
 *   - referent resolution, so "I'm terrified" following "my exam is tomorrow"
 *     is understood as being about the exam rather than about nothing in
 *     particular.
 */

const { normalize, clamp, round, keyFragment, matchesAny, firstMatch } = require('../utils/text');
const { detectTopics } = require('./intent');

/** Event vocabulary keyed by the topic it implies. */
const EVENT_MARKERS = {
  exam: ['exam', 'test', 'final', 'midterm', 'quiz', 'viva', 'placement', 'interview'],
  deadline: ['deadline', 'submission', 'due date', 'project', 'assignment', 'homework'],
  result: ['results', 'result day', 'grades', 'marks published', 'gpa', 'transcript'],
  job: ['interview', 'joining', 'new job', 'firing', 'layoff', 'probation', 'transfer'],
  medical: ['appointment', 'surgery', 'test results', 'diagnosis', 'hospital', 'chemo'],
  breakup: ['breakup', 'moving out', 'divorce', 'separation'],
  grief: ['funeral', 'anniversary', 'memorial', 'birthday of'],
  confrontation: ['confronting', 'argument', 'meeting with', 'firing', 'firing squad'],
  trip: ['flight', 'travel', 'trip', 'moving', 'relocation']
};

const TIMEFRAME_MARKERS = [
  { frame: 'immediate', markers: ['right now', 'this minute', 'at this moment', 'as i speak', 'currently', 'presently'] },
  { frame: 'immediate', markers: ['tonight', 'this evening', 'in a few hours', 'in an hour', 'in minutes'] },
  { frame: 'future', markers: ['tomorrow', 'next week', 'next month', 'in two days', 'in three days', 'this weekend', 'on monday', 'on friday', 'next semester'] },
  { frame: 'past', markers: ['yesterday', 'last week', 'last month', 'last night', 'earlier today', 'a few days ago', 'two weeks ago'] },
  { frame: 'ongoing', markers: ['for weeks', 'for months', 'every day', 'constantly', 'lately', 'recently', 'since', 'always', 'ongoing', 'all the time'] }
];

/** Cognitive distortion families retained from the original CBT module, cleaned up. */
const DISTORTIONS = [
  { id: 'all_or_nothing', markers: ['always', 'never', 'everyone', 'nobody', 'everything', 'nothing', 'no one ever', 'always like this'] },
  { id: 'overgeneralisation', markers: ['always', 'never', 'every single time', 'again and again', 'keeps happening'] },
  { id: 'catastrophising', markers: ['catastrophe', 'disaster', 'ruined', 'ruin my', 'worst', 'hopeless', 'doomed', 'destroy', 'total failure', 'fall apart'] },
  { id: 'self_labelling', markers: ['i am a failure', 'i am a loser', 'i am useless', 'i am worthless', 'i am nothing', 'i am stupid', 'i am broken', 'i am garbage'] },
  { id: 'mind_reading', markers: ['they think', 'everyone thinks', 'she thinks', 'he thinks', 'they all', 'people judge', 'they will think', 'they must know'] },
  { id: 'should_statements', markers: ['i should', 'i must', 'i have to', 'i need to', 'i ought'] },
  { id: 'mental_filtering', markers: ['nothing goes right', 'nothing works', 'never get anything right', 'only bad things', 'it is all bad'] },
  { id: 'emotional_reasoning', markers: ['i feel it so it must be true', 'i feel like a failure so i am', 'feeling it means'] },
  { id: 'personalisation', markers: ['everyone is against me', 'it is my fault', 'because of me', 'i ruined', 'i let everyone down'] },
  { id: 'mental_filtering_positive', markers: ['i never do anything right', 'no one would', 'i do not deserve'] }
];

/**
 * Extracts the event and timeframe a message is anchored to.
 * @param {string} text
 * @returns {{event: string|null, timeframe: string, immediacy: number}}
 */
function extractTemporalContext(text) {
  const normalized = normalize(text);
  const topics = detectTopics(text);

  let event = null;
  for (const [name, markers] of Object.entries(EVENT_MARKERS)) {
    if (matchesAny(normalized, markers)) {
      event = name;
      break;
    }
  }
  if (!event) {
    const topicToEvent = {
      exam: 'exam', deadline: 'deadline', grades: 'result', job_security: 'job',
      illness: 'medical', breakup: 'breakup', grief: 'grief', conflict: 'confrontation'
    };
    for (const topic of topics) {
      if (topicToEvent[topic]) {
        event = topicToEvent[topic];
        break;
      }
    }
  }

  let timeframe = 'unknown';
  let immediacy = 0;
  for (const { frame, markers } of TIMEFRAME_MARKERS) {
    if (matchesAny(normalized, markers)) {
      timeframe = frame;
      break;
    }
  }
  if (timeframe === 'immediate') immediacy = 1;
  else if (timeframe === 'future') immediacy = 0.6;
  else if (timeframe === 'ongoing') immediacy = 0.5;
  else if (timeframe === 'past') immediacy = 0.1;
  else if (normalized.includes('now')) { timeframe = 'present'; immediacy = 0.8; }

  return { event, timeframe, immediacy: round(immediacy, 2) };
}

/**
 * Resolves a short, referential message ("i am terrified", "what do i do",
 * "why is that") against the previous turn.
 *
 * Deliberately conservative: a message counts as referential only when it
 * carries an explicit anaphor, a continuation conjunction, or is a very short
 * bare state-report. Treating every short message as referential caused
 * unrelated events to be inherited across turns.
 *
 * @returns {{referent: string|null, resolved: boolean, source: 'context'|'self'}}
 */
function resolveReferent(text, previousContext = {}) {
  const normalized = normalize(text);
  const wordCount = normalized.split(' ').filter(Boolean).length;

  const hasAnaphor = /\b(it|that|this|those|they|him|her|then)\b/.test(normalized);
  const isContinuation = /^(and|also|too|as well|what about|how about|still|so)\b/.test(normalized);
  const isBareState = wordCount <= 4 && /^(i am|i feel|i was|i get|i keep|so|very|really|honestly|still|terrified|scared|worried|nervous|panicking|hopeless|exhausted|sleepy|tired)\b/.test(normalized);

  if (!(hasAnaphor || isContinuation || isBareState)) {
    return { referent: null, resolved: false, source: 'self' };
  }
  if (previousContext.event) {
    return { referent: previousContext.event, resolved: true, source: 'context' };
  }
  const topics = previousContext.topics || [];
  const lastTopic = topics[topics.length - 1];
  if (lastTopic) return { referent: lastTopic, resolved: true, source: 'context' };
  return { referent: null, resolved: false, source: 'self' };
}

function detectDistortions(text) {
  const normalized = normalize(text);
  const found = [];
  for (const distortion of DISTORTIONS) {
    const hit = firstMatch(normalized, distortion.markers);
    if (hit) found.push({ id: distortion.id, marker: hit });
  }
  return found;
}

/**
 * Legacy topic labels preserved from the original engine's TOPIC_RESPONSES.
 * The public response contract still exposes one of these, and renaming it
 * would break existing clients for no benefit.
 */
const LEGACY_TOPIC_MAP = [
  { legacy: 'relationship', topics: ['breakup', 'rejection', 'conflict'], domain: 'relationships' },
  { legacy: 'family', domain: 'family' },
  { legacy: 'study', topics: ['exam', 'deadline', 'grades', 'fear_of_failure'], domain: 'academic' },
  { legacy: 'work', domain: 'work' },
  { legacy: 'sleep', domain: 'sleep' },
  { legacy: 'money', domain: 'financial' },
  { legacy: 'loneliness', topics: ['loneliness'] },
  { legacy: 'body', domain: 'health' },
  { legacy: 'substance-use', domain: 'substance_use' }
];

function legacyTopicFor(analysis) {
  if (analysis.domain === 'substance_use') return 'substance-use';
  for (const entry of LEGACY_TOPIC_MAP) {
    if (entry.domain && entry.domain === analysis.domain) return entry.legacy;
    if (entry.topics && entry.topics.some((topic) => analysis.topics.includes(topic))) return entry.legacy;
  }
  return null;
}

/** Long human-readable subject used to ground a response in the user's situation. */
function extractSubject(text, analysis) {
  const fragment = keyFragment(text, 120);
  return {
    fragment,
    event: analysis.temporalContext.event,
    timeframe: analysis.temporalContext.timeframe,
    hasConcreteDetail: fragment.split(' ').length >= 4 && /\w/.test(fragment)
  };
}

function describePresence(text) {
  const value = String(text || '');
  return {
    question: value.includes('?'),
    allCaps: /[A-Z]{4,}/.test(value) && value === value.toUpperCase(),
    exclamation: /!/.test(value),
    length: value.length,
    wordCount: value.split(/\s+/).filter(Boolean).length
  };
}

module.exports = {
  EVENT_MARKERS,
  TIMEFRAME_MARKERS,
  DISTORTIONS,
  LEGACY_TOPIC_MAP,
  extractTemporalContext,
  resolveReferent,
  detectDistortions,
  legacyTopicFor,
  extractSubject,
  describePresence
};
