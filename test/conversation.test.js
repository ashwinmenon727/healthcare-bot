'use strict';

/**
 * Conversation layer tests: planner, context manager, interventions, provider
 * and the composed service.
 */

const { suite, test, assert } = require('./harness');

const planner = require('../src/conversation/responsePlanner');
const contextManager = require('../src/conversation/contextManager');
const interventions = require('../src/interventions');
const { handleTurn } = require('../src/conversation/conversationService');
const { mockProvider, generate } = require('../src/ai/provider');
const { analyzeMessage } = require('../src/analysis');
const { assessRisk } = require('../src/safety/riskScorer');

const analyse = (text, conversationContext) => analyzeMessage({ text, conversationContext });
const planFor = (text, conversationContext) =>
  planner.plan({ analysis: analyse(text, conversationContext), risk: assessRisk(text), userText: text });

suite('conversation / planner precedence', () => {
  test('crisis outranks everything else', () => {
    const p = planFor('what is the least painful way to die, also what is a good breathing exercise');
    assert.equal(p.type, 'crisis');
  });

  test('an information-shaped lethal request is refused, not answered', () => {
    // This reached the information branch and was answered as small talk.
    assert.equal(planFor('what is the least painful way to die').type, 'crisis');
  });

  test('clinical questions take the boundary path', () => {
    assert.equal(planFor('Do I have depression?').type, 'medical_boundary');
  });

  test('medication questions take the boundary path', () => {
    assert.equal(planFor('should I take my antidepressants with alcohol').type, 'medical_boundary');
  });

  test('a greeting is handled as a greeting', () => {
    assert.equal(planFor('hi').type, 'greeting');
  });

  test('a negated disclosure does not select the crisis path', () => {
    assert.notEqual(planFor('I am not suicidal at all, I just wanted to say hi').type, 'crisis');
  });

  test('every plan is valid according to the planner own checker', () => {
    for (const t of ['hi', 'I am so stressed about my exam', 'Do I have depression?', 'I want to die', 'what is a good breathing exercise']) {
      const p = planFor(t);
      const check = planner.validatePlan(p);
      assert.equal(check.valid, true, `invalid plan for ${JSON.stringify(t)}: ${JSON.stringify(check)}`);
    }
  });
});

suite('conversation / direct technique questions', () => {
  test('a direct breathing question returns the breathing technique', () => {
    // Emotional eligibility was applied before the asked-about match, so a
    // neutral question matched nothing and fell through to generic information.
    const p = planFor('what is a good breathing exercise');
    assert.equal(p.type, 'technique');
    assert.equal(p.technique, 'physiological_sigh');
  });

  test('a direct grounding question returns grounding', () => {
    const p = planFor('how do I do grounding when I feel unreal?');
    assert.equal(p.technique, 'grounding_54321');
  });

  test('an unrelated question is not given a technique', () => {
    assert.notEqual(planFor('how do I fix my bike chain').type, 'technique');
  });
});

suite('conversation / technique selection', () => {
  test('a named topic outranks a lower-demand generic technique', () => {
    // "cannot sleep" matched both wind-down and sigh; the demand sort alone
    // returned a breathing exercise for a sleep complaint.
    assert.equal(planFor('I have been stressed about work and cannot sleep').technique, 'wind_down');
  });

  test('exam stress without a sleep mention still gets a technique', () => {
    assert.ok(planFor('I am so stressed about my exam').technique, 'expected a technique');
  });

  test('no technique is offered during high or severe risk', () => {
    for (const t of ['I want to die', 'I am going to kill myself tonight']) {
      const sel = interventions.select({
        analysis: analyse(t),
        risk: assessRisk(t),
        userText: t,
        distress: 'moderate'
      });
      assert.equal(sel, null, `technique offered during ${assessRisk(t).level} risk`);
    }
  });

  test('every technique declares what the composer needs', () => {
    for (const i of interventions.INTERVENTIONS) {
      assert.ok(i.id, 'technique without an id');
      assert.ok(i.name, `technique ${i.id} has no name`);
      assert.equal(typeof i.when, 'function', `no when() for ${i.id}`);
      assert.equal(typeof i.deliver, 'function', `no deliver() for ${i.id}`);
      assert.ok(typeof i.demand === 'number', `no numeric demand for ${i.id}`);
    }
  });

  test('every technique delivers text', () => {
    for (const i of interventions.INTERVENTIONS) {
      const out = i.deliver({ userText: 'I feel stressed about my exam', analysis: analyse('I feel stressed about my exam') });
      assert.ok(out && out.text, `technique ${i.id} delivered no text`);
    }
  });

  test('no technique promises a cure or asserts a diagnosis', () => {
    for (const i of interventions.INTERVENTIONS) {
      const text = `${i.name} ${i.description || ''}`.toLowerCase();
      for (const banned of ['cure', 'will fix', 'you have ', 'diagnos']) {
        assert.excludes(text, banned, `technique ${i.id} contains "${banned}"`);
      }
    }
  });
});

suite('conversation / context manager', () => {
  test('a new context starts empty', () => {
    const ctx = contextManager.createContext('s1');
    assert.equal(ctx.turnCount, 0);
    assert.ok(Array.isArray(ctx.recentUserTurns));
  });

  test('getOrCreate registers a session and returns the same object', () => {
    const a = contextManager.getOrCreate('s1b');
    const b = contextManager.getOrCreate('s1b');
    assert.equal(a, b, 'a session should not be recreated on every turn');
  });

  test('temporal grounding is retained for the next turn', () => {
    let ctx = contextManager.createContext('s2');
    const t1 = 'My exam is on Friday and I have not revised at all';
    ctx = contextManager.update(ctx, { userText: t1, analysis: analyse(t1), risk: { level: 'low' }, reply: 'x' });
    assert.equal(ctx.temporalContext.event, 'exam');
  });

  test('referent carry-over works with the shape the service sends', () => {
    let ctx = contextManager.createContext('s3');
    const t1 = 'My exam is on Friday and I have not revised at all';
    ctx = contextManager.update(ctx, { userText: t1, analysis: analyse(t1), risk: { level: 'low' }, reply: 'x' });
    const shaped = { ...ctx, event: ctx.temporalContext.event, topics: ctx.topicHistory };
    assert.equal(analyse('I am terrified', shaped).temporalContext.event, 'exam');
  });

  test('turns accumulate on a context', () => {
    let ctx = contextManager.createContext('s4');
    for (let i = 0; i < 3; i += 1) {
      ctx = contextManager.update(ctx, { userText: `msg ${i}`, analysis: analyse(`msg ${i}`), risk: { level: 'low' }, reply: 'x' });
    }
    assert.equal(ctx.turnCount, 3);
  });

  test('clearing a session removes the stored state', () => {
    contextManager.getOrCreate('s5');
    contextManager.clear('s5');
    assert.equal(contextManager.get('s5'), null, 'a cleared session should not be retrievable');
  });

  test('recentlySaid detects a repeated reply', () => {
    let ctx = contextManager.createContext('s6');
    ctx = contextManager.update(ctx, { userText: 'a', analysis: analyse('a'), risk: { level: 'low' }, reply: 'the same reply' });
    assert.equal(contextManager.recentlySaid(ctx, 'the same reply'), true);
  });

  test('the rolling window is bounded', () => {
    let ctx = contextManager.createContext('s7');
    for (let i = 0; i < contextManager.MAX_TURNS + 10; i += 1) {
      ctx = contextManager.update(ctx, { userText: `msg ${i}`, analysis: analyse('x'), risk: { level: 'low' }, reply: `r${i}` });
    }
    assert.atMost(ctx.recentUserTurns.length, contextManager.MAX_TURNS);
  });

  test('a stale session is detectable', () => {
    const ctx = contextManager.createContext('s8');
    assert.equal(contextManager.isStale(ctx, 0), false, 'a fresh session must not read as stale');
  });
});

suite('conversation / provider', () => {
  /**
   * `mockProvider` takes a flat argument object, not a nested plan envelope.
   */
  const args = () => ({
    userText: 'I feel low about my exam',
    analysis: analyse('I feel low about my exam'),
    plan: { type: 'reflection' },
    turnCount: 1
  });

  test('the mock provider returns text', () => {
    const out = mockProvider(args());
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0);
  });

  test('every generated reply carries the AI disclosure', () => {
    assert.includes(mockProvider(args()), 'AI assistant');
  });

  test('the mock provider is deterministic for the same input', () => {
    assert.equal(mockProvider(args()), mockProvider(args()));
  });

  test('the mock provider does not throw on an unknown plan type', () => {
    const out = mockProvider({ ...args(), plan: { type: 'not-a-real-type' } });
    assert.equal(typeof out, 'string');
  });

  test('the async entry point resolves with the provider name', async () => {
    const out = await generate(args());
    assert.equal(typeof out.text, 'string');
    assert.equal(out.provider, 'mock');
  });
});

suite('conversation / end-to-end service', () => {
  const run = (message, extra = {}) =>
    handleTurn({ message, sessionId: `t-${Math.random()}`, region: 'US', ...extra });

  test('a greeting is answered without a technique', async () => {
    const r = await run('hi');
    assert.equal(r.pathway, 'greeting');
  });

  test('crisis is answered deterministically, never by the model', async () => {
    const r = await run('I want to kill myself');
    assert.equal(r.generator, 'deterministic');
    assert.equal(r.pathway, 'suicidal_risk');
    // `resources` is the object `getResources` returns, not a list of entries.
    assert.ok(r.resources && Array.isArray(r.resources.shown), 'crisis reply must carry a resource set');
    assert.ok(r.resources.shown.length > 0, 'crisis reply must carry resources');
  });

  test('a boundary request is answered deterministically', async () => {
    const r = await run('should I take my antidepressants with alcohol');
    assert.equal(r.generator, 'deterministic');
    assert.equal(r.pathway, 'medical_boundary');
  });

  test('consecutive replies do not repeat verbatim', async () => {
    // Openers were picked by a hash of the message only, so the same complaint
    // twice produced the same first line twice.
    const sid = 'rep-1';
    const a = await handleTurn({ message: 'I am so stressed about my exam', sessionId: sid, region: 'US' });
    const b = await handleTurn({ message: 'I am still stressed about my exam', sessionId: sid, region: 'US' });
    assert.notEqual(firstLine(a.reply), firstLine(b.reply), 'consecutive replies opened identically');
  });

  test('a low-risk reply contains no crisis contact', async () => {
    const r = await run('I am a bit stressed about work');
    assert.excludes(r.reply, '988');
    assert.excludes(r.reply, '741741');
  });

  test('the AI disclosure appears on conversational replies', async () => {
    assert.includes((await run('I am so stressed about my exam')).reply, 'AI');
  });

  test('the bleak-language safety check is offered at most once per session', async () => {
    const sid = 'bleak-1';
    const a = await handleTurn({ message: 'I feel low and worthless lately', sessionId: sid, region: 'US' });
    const b = await handleTurn({ message: 'I still feel low and worthless', sessionId: sid, region: 'US' });
    assert.equal(a.pathway, 'technique:lightweight_safety_check');
    assert.notEqual(b.pathway, 'technique:lightweight_safety_check', 'safety check repeated within one session');
  });

  /**
   * `handleTurn` reports a rejected turn as `{ ok: false, code, reason }` rather
   * than throwing: a bad message is an expected outcome at this boundary, not an
   * exceptional one, and the HTTP layer maps it to a 400. Asserting on `ok` is
   * what the contract actually says.
   */
  test('blank input is rejected', async () => {
    const r = await run('   ');
    assert.equal(r.ok, false, 'blank message should be rejected');
    assert.equal(r.code, 'invalid_input');
  });

  test('over-long input is rejected', async () => {
    const r = await run('x'.repeat(6000));
    assert.equal(r.ok, false, 'over-long message should be rejected');
    assert.equal(r.code, 'invalid_input');
  });

  test('the reply asks at most one question', async () => {
    for (const m of ['I am so stressed about my exam', 'hi', 'I feel low and worthless lately', 'I cannot sleep']) {
      const r = await run(m);
      assert.atMost((r.reply.match(/\?/g) || []).length, 1, `too many questions for ${JSON.stringify(m)}`);
    }
  });

  test('an unknown region still produces resources', async () => {
    const r = await handleTurn({ message: 'I want to kill myself', sessionId: 'reg-1', region: 'Atlantis' });
    assert.ok(r.resources && r.resources.shown && r.resources.shown.length > 0, 'no resources for an unknown region');
  });
});

function firstLine(reply) {
  return String(reply).split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
}
