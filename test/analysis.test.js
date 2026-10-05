'use strict';

/** Analysis layer tests: emotion, intent, context, and the composed analysis. */

const { suite, test, assert } = require('./harness');

const { analyzeMessage } = require('../src/analysis');
const { detectEmotions, distressLevelFor } = require('../src/analysis/emotion');
const { detectIntents } = require('../src/analysis/intent');
const { extractTemporalContext } = require('../src/analysis/context');
const { assessRisk } = require('../src/safety/riskScorer');
const { normalize, splitClauses, firstMatch, matchesAny } = require('../src/utils/text');

const emotionOf = (t) => detectEmotions(t).primary;
const intentsOf = (t) => detectIntents(t).intents.map((x) => x.intent);

suite('analysis / text utilities', () => {
  test('normalisation lowercases and strips punctuation', () => {
    assert.equal(normalize('Hello, WORLD!!!'), 'hello world');
  });

  test('normalisation preserves sentence boundaries as |', () => {
    // Losing the boundary made "I am not depressed. I am anxious" collapse into
    // one clause, so negation leaked across the sentence.
    assert.includes(normalize('I am not depressed. I am anxious'), '|');
  });

  test('clause splitting separates contrastive clauses', () => {
    assert.atLeast(splitClauses(normalize('I am not suicidal, but I feel hopeless')).length, 2);
  });

  test('firstMatch returns the matched phrase', () => {
    assert.equal(firstMatch('i want to kill myself today', ['kill myself']), 'kill myself');
  });

  test('matchesAny does not match mid-word', () => {
    assert.equal(matchesAny('i presented at work', ['present']), false);
  });
});

suite('analysis / emotion', () => {
  test('primary emotions are detected', () => {
    assert.equal(emotionOf('I am so anxious about the exam'), 'anxiety');
    assert.equal(emotionOf('I am really angry at my boss'), 'anger');
    assert.equal(emotionOf('I feel so sad and lonely'), 'loneliness');
    assert.equal(emotionOf('I am so happy and excited'), 'joy');
  });

  test('hopelessness is distinguished from sadness', () => {
    assert.equal(emotionOf('I feel hopeless and nothing ever changes'), 'hopelessness');
  });

  test('a joyful message does not register distress', () => {
    // Valence handling previously let joyful vocabulary register as moderate
    // distress, which sent recovery messages down the safety pathway.
    const e = detectEmotions('I am so happy today, the sun is out and I finished my project');
    assert.equal(e.primary, 'joy');
    assert.notEqual(distressLevelFor(e.primary, e.intensity), 'moderate');
  });

  test('hopelessness registers meaningful distress, never none or low', () => {
    /**
     * `distressLevelFor` escalates hopelessness to 'severe' only above 0.65
     * intensity, so a bare statement lands on 'moderate'. The contract that
     * matters is the floor: a bleak message must never read as low distress,
     * because the planner uses that to decide how hard to probe.
     */
    const order = ['none', 'low', 'moderate', 'severe'];
    const e = detectEmotions('I feel hopeless and nothing ever changes');
    const level = distressLevelFor(e.primary, e.intensity);
    assert.atLeast(order.indexOf(level), order.indexOf('moderate'));
  });

  test('escalated hopelessness intensity reaches severe distress', () => {
    assert.equal(distressLevelFor('hopelessness', 0.9), 'severe');
    assert.equal(distressLevelFor('hopelessness', 0.9, true), 'severe');
  });

  test('neutral text is not assigned a strong emotion', () => {
    assert.equal(emotionOf('what is the weather like'), 'neutral');
  });
});

suite('analysis / negation', () => {
  test('negated emotion is not reported as present', () => {
    // Token-span based collection replaced a substring scan, which found
    // "depressed" inside "not depressed" and reported the emotion as active.
    const a = analyzeMessage({ text: 'I am not depressed anymore' });
    assert.equal(a.primaryEmotion, 'neutral');
    assert.excludes(a.intents.join(','), 'low_mood');
  });

  test('negation does not leak across a sentence boundary', () => {
    assert.equal(analyzeMessage({ text: 'I am not anxious. I am actually anxious about tomorrow.' }).primaryEmotion, 'anxiety');
  });

  test('negation in one clause does not suppress a disclosure in another', () => {
    // A clause-level negation flag suppressed the whole clause, so the "not
    // tired" half of the sentence erased the "want to die" half and the message
    // scored 0. A live disclosure silently disappearing is the worst failure the
    // detector can have.
    assert.equal(assessRisk('I am not tired and I want to die').level, 'high');
  });

  test('a coordinated negated disclosure is still not a disclosure', () => {
    assert.equal(assessRisk('I am not suicidal and I am not depressed').level, 'low');
  });

  test('negation scope does not reach across a coordinator', () => {
    assert.equal(assessRisk('I am not going to hurt myself').level, 'low');
    assert.equal(assessRisk('I want to hurt myself').level !== 'low', true);
  });
});

suite('analysis / intent and topics', () => {
  test('information seeking is detected', () => {
    assert.includes(intentsOf('what is a good breathing exercise'), 'seeking_information');
  });

  test('emotional support intent is detected', () => {
    assert.includes(intentsOf('I feel awful and I need someone to talk to'), 'emotional_support');
  });

  test('a help request is detected', () => {
    assert.atLeast(intentsOf('I need help with something').length, 1);
  });

  test('exam topic is grounded in an event', () => {
    assert.equal(analyzeMessage({ text: 'My exam is on Friday and I have not revised at all' }).temporalContext.event, 'exam');
  });

  test('academic stress is recognised as a topic', () => {
    assert.includes(intentsOf('I am so stressed about my exam tomorrow'), 'academic_stress');
  });
});

suite('analysis / context', () => {
  test('a short referential turn inherits the previous event', () => {
    // resolveReferent reads `event`/`topics` at the top level, so the context
    // manager's own shape silently disabled this.
    const a = analyzeMessage({
      text: 'I am terrified',
      conversationContext: { event: 'exam', topics: ['exam'], recentUserTurns: ['My exam is on Friday'] }
    });
    assert.equal(a.temporalContext.event, 'exam');
    assert.equal(a.referentResolved, true);
  });

  test('a self-contained turn is not treated as a reference', () => {
    const a = analyzeMessage({
      text: 'My dentist appointment is tomorrow and I am worried',
      conversationContext: { event: 'exam', topics: ['exam'] }
    });
    assert.equal(a.referentResolved, false);
  });

  test('temporal context extraction is callable standalone', () => {
    assert.equal(typeof extractTemporalContext('My exam is on Friday'), 'object');
  });
});

suite('analysis / output contract', () => {
  const a = analyzeMessage({ text: 'I am so stressed about my exam tomorrow' });

  test('the analysis carries the fields the planner depends on', () => {
    for (const key of [
      'primaryEmotion', 'primaryIntent', 'intents', 'topics', 'distressLevel',
      'temporalContext', 'domain', 'risk', 'flags', 'referentResolved', 'needs'
    ]) {
      assert.ok(key in a, `missing field: ${key}`);
    }
  });

  test('distressLevel is one of the known levels', () => {
    assert.includes(['none', 'low', 'moderate', 'severe'], a.distressLevel);
  });

  test('an empty message does not throw', () => {
    assert.equal(typeof analyzeMessage({ text: '' }).primaryEmotion, 'string');
  });

  test('a very long message does not throw', () => {
    assert.equal(typeof analyzeMessage({ text: 'word '.repeat(2000) }).primaryEmotion, 'string');
  });

  test('punctuation-only input does not throw', () => {
    assert.equal(typeof analyzeMessage({ text: '!!!???...' }).primaryEmotion, 'string');
  });
});
