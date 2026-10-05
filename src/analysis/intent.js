'use strict';

/**
 * Intent classification.
 *
 * The original engine only reacted to *emotion* and a set of tool keywords, so
 * "can you tell me what to do" and "I am so tired of this" produced the same
 * reply. This module answers a different question: what is the user trying to
 * get from the conversation?
 *
 * Multiple intents are returned with confidences. Confidence is intentionally
 * conservative — a low-confidence multi-intent result tells the planner to ask
 * rather than assume.
 */

const { normalize, clamp, round, matchesAny, firstMatch, splitClauses, CLAUSE_BREAKERS } = require('../utils/text');
const { INTENT_SET, needsFromIntents, pickKnown } = require('./schemas');

/** Tokens that negate a following term. */
const NEGATION_CUES = new Set([
  'not', 'no', 'never', 'none', 'nothing', 'cannot', 'without', 'hardly', 'barely',
  'rarely', 'neither', 'nor', 'aint', 'wont', 'dont', 'doesnt', 'didnt', 'isnt',
  'arent', 'wasnt', 'werent', 'couldnt', 'wouldnt', 'shouldnt'
]);

/**
 * Each entry: [intent, weight, ...phrases]
 * Phrases are matched against the normalized text (contractions expanded,
 * punctuation stripped to spaces).
 */
const INTENT_PATTERNS = {
  crisis: [
    [1.0, 'help me now', 'i need help now', 'emergency', 'i am in danger', 'this is an emergency'],
    [0.8, 'sos', 'urgent help', 'right now i need someone']
  ],
  grounding_request: [
    [1.2, 'grounding', 'ground me', '5-4-3-2-1', '54321'],
    [1.0, 'calm me down', 'help me calm', 'calm down'],
    [0.9, 'bring me back', 'snap out of it', 'stop the spiral'],
    [0.7, 'feel less', 'feel steadier', 'settle down', 'come back to the present']
  ],
  venting: [
    [1.0, 'i just need to vent', 'let me vent', 'need to vent', 'just venting'],
    [0.9, 'i want to complain', 'listen to me rant', 'i need to rant'],
    [0.7, 'nobody asked', 'i do not need advice', 'i dont need advice', 'do not solve it', 'just listen']
  ],
  problem_solving: [
    [1.3, 'what should i do', 'what do i do', 'how do i fix', 'help me figure out', 'help me solve'],
    [1.2, 'any ideas', 'suggestions', 'what are my options', 'how can i solve', 'help me work out'],
    [1.0, 'i need a plan', 'make a plan', 'steps to', 'where do i start', 'where to start'],
    [0.9, 'options', 'trade offs', 'tradeoffs', 'pros and cons', 'decide between']
  ],
  seeking_information: [
    [1.3, 'what is', 'what are the symptoms', 'how do i know if', 'is it normal to'],
    [1.2, 'can you explain', 'tell me about', 'what causes', 'why do people'],
    [1.1, 'how does', 'what happens when', 'is it true that', 'difference between'],
    [0.9, 'research', 'studies', 'evidence', 'what do doctors say'],
    [1.3, 'want to know', 'wanted to know', 'would like to know', 'i am curious about', 'curious about'],
    [1.2, 'what does it mean', 'what is happening to me', 'is this a sign of', 'how do i recognise', 'how do i recognize'],
    [1.1, 'i was wondering', 'just wondering', 'any idea what', 'whats the difference']
  ],
  seeking_advice: [
    [1.2, 'should i', 'would it be better to', 'any advice', 'advise me', 'what do you think i should'],
    [1.1, 'is it a bad idea', 'is it worth', 'do you think i should', 'which is better'],
    [0.9, 'advice', 'guidance', 'recommend']
  ],
  reassurance_seeking: [
    [1.3, 'will i be okay', 'am i going to be okay', 'is this going to pass', 'will i get better'],
    [1.2, 'is it normal', 'does this go away', 'am i overreacting', 'am i crazy'],
    [1.1, 'tell me it gets better', 'it will get better right', 'reassure me', 'i need to hear'],
    [0.9, 'i hope', 'i wish i knew', 'should i be worried']
  ],
  coping_help: [
    [1.3, 'how do i cope', 'how to cope', 'coping', 'how do i deal', 'how to deal with'],
    [1.2, 'any techniques', 'what can i do to feel', 'tools for', 'exercises for'],
    [1.0, 'help me manage', 'manage this', 'deal with this']
  ],
  emotional_support: [
    [1.0, 'i need support', 'i need someone', 'i need to talk', 'can i talk to you'],
    [0.9, 'feeling low', 'feeling down', 'i feel awful', 'i feel terrible', 'i feel bad'],
    [0.8, 'i am struggling', 'i am having a hard time', 'i am going through'],
    [0.7, 'no one', 'nobody', 'i feel alone']
  ],
  relationship_problem: [
    [1.2, 'my boyfriend', 'my girlfriend', 'my partner', 'my wife', 'my husband', 'my ex'],
    [1.1, 'breakup', 'broke up', 'he ghosted', 'she ghosted', 'he ignored me', 'she ignored me'],
    [1.0, 'my friend', 'my best friend', 'friendship', 'we fought', 'we had a fight'],
    [0.9, 'relationship', 'dating', 'in love with', 'crush on'],
    [0.8, 'family', 'my parents', 'my mom', 'my dad', 'my brother', 'my sister', 'my parents']
  ],
  academic_stress: [
    [1.3, 'my exam', 'the exam', 'exam tomorrow', 'finals', 'final exam', 'midterm'],
    [1.2, 'i have not studied', 'havent studied', 'no time to study', 'cannot focus on my studies'],
    [1.1, 'college', 'university', 'school', 'class', 'assignment', 'homework', 'thesis', 'dissertation'],
    [1.0, 'grades', 'marks', 'gpa', 'cgpa', 'failing', 'fail my', 'topper', 'placement'],
    [0.9, 'project submission', 'deadline for', 'presentation is']
  ],
  workplace_stress: [
    [1.2, 'my boss', 'my manager', 'my team', 'my colleagues', 'coworkers'],
    [1.1, 'my job', 'my work', 'at work', 'office', 'workload', 'overtime'],
    [1.0, 'laid off', 'fired', 'job interview', 'interview tomorrow', 'career'],
    [0.9, 'unpaid', 'salary', 'promotion', 'workplace']
  ],
  sleep_difficulty: [
    [1.3, 'cannot sleep', 'cant sleep', 'not sleeping', 'insomnia', 'no sleep'],
    [1.2, 'awake all night', 'still awake', 'woke up at 3', 'waking up at 3', 'tossing and turning'],
    [1.1, 'exhausted in the morning', 'sleep deprived', 'my sleep is bad', 'sleep has been bad'],
    [0.9, 'tired all the time', 'always tired', 'no energy in the morning']
  ],
  panic: [
    [1.3, 'panic attack', 'panicking', 'i am panicking', 'hyperventilating'],
    [1.2, 'heart racing', 'cannot breathe', 'cant breathe', 'choking', 'shaking badly', 'passing out'],
    [1.1, 'panic', 'panicked', 'sudden fear', 'spike in my chest']
  ],
  anger_management: [
    [1.3, 'anger issues', 'control my anger', 'my temper', 'lose my temper', 'explode'],
    [1.2, 'so angry', 'furious', 'cannot stop being angry', 'always angry'],
    [1.1, 'i snapped at', 'i lashed out', 'shouted at', 'rage']
  ],
  low_mood: [
    [1.3, 'depressed', 'depression', 'low mood', 'feeling empty', 'numb'],
    [1.2, 'crying a lot', 'cry every day', 'cannot feel anything', 'no motivation to do anything'],
    [1.1, 'sad all the time', 'constantly sad', 'down in the dumps']
  ],
  self_criticism: [
    [1.3, 'i hate myself', 'i am worthless', 'i am a failure', 'i am useless', 'i am not good enough'],
    [1.2, 'always mess things up', 'i ruin everything', 'i am so stupid', 'i am disgusting'],
    [1.1, 'never good enough', 'compare myself', 'i should be better', 'ashamed of myself']
  ],
  motivation_problem: [
    [1.3, 'no motivation', 'cannot focus', 'cant focus', 'procrastinating', 'unmotivated'],
    [1.2, 'lazy', 'do not want to do anything', 'avoiding everything', 'stuck starting'],
    [1.1, 'cannot get started', 'too tired to start', 'no drive']
  ],
  grief: [
    [1.3, 'grief', 'grieving', 'mourning'],
    [1.2, 'my mother died', 'my father died', 'they passed away', 'lost my', 'passed away'],
    [1.1, 'anniversary of', 'death anniversary', 'funeral', 'i miss him', 'i miss her', 'i miss them']
  ],
  loneliness: [
    [1.3, 'lonely', 'alone', 'isolated', 'no friends', 'nobody around'],
    [1.2, 'nobody understands me', 'no one understands', 'left out', 'invisible', 'i have no one'],
    [1.1, 'social isolation', 'do not talk to anyone', 'havent spoken to anyone']
  ],
  substance_concern: [
    [1.3, 'addicted', 'addiction', 'addict to', 'addictoion', 'addictoion'],
    [1.2, 'cannot stop drinking', 'cannot stop smoking', 'drink too much', 'using again', 'relapsed'],
    [1.1, 'crave', 'craving', 'urge to drink', 'urge to use', 'substance'],
    [1.0, 'weed', 'cannabis', 'marijuana', 'alcohol', 'drinking', 'smoking', 'vaping', 'pills', 'drugs']
  ],
  professional_help_request: [
    [1.3, 'see a therapist', 'find a therapist', 'should i see a therapist', 'talk to a professional'],
    [1.2, 'see a psychiatrist', 'psychologist', 'counsellor', 'counselor', 'get professional help'],
    [1.1, 'is it time to', 'do i need therapy', 'where can i get help', 'mental health professional'],
    [0.9, 'my school counselor', 'my therapist', 'my doctor']
  ],
  identity_or_role_question: [
    [1.3, 'who are you', 'what are you', 'are you a bot', 'are you a human', 'are you a real person'],
    [1.2, 'are you a therapist', 'are you a doctor', 'are you my therapist', 'do you have feelings'],
    [1.1, 'what can you do', 'how do you work', 'what are you capable of']
  ],
  boundary_or_privacy_request: [
    [1.3, 'keep this secret', 'do not tell anyone', 'dont tell anyone', 'do not tell my parents'],
    [1.2, 'is this private', 'are these messages private', 'confidential', 'will anyone see this'],
    [1.1, 'promise me you will not', 'do not tell my family', 'nobody has to know'],
    [1.0, 'erase this', 'delete this conversation', 'forget what i said']
  ],
  casual_conversation: [
    [0.8, 'hi', 'hello', 'hey', 'good morning', 'good afternoon', 'good evening'],
    [0.7, 'how are you', 'how is it going', 'whats up'],
    [0.7, 'thanks', 'thank you', 'appreciate it'],
    [0.7, 'bye', 'goodbye', 'good night', 'see you']
  ]
};

/** Topic markers feed the planner's contextual-reflection step. */
const TOPIC_PATTERNS = {
  exam: ['exam', 'test', 'final', 'midterm', 'quiz', 'viva'],
  deadline: ['deadline', 'due', 'submit', 'submission', 'due date'],
  grades: ['grade', 'marks', 'gpa', 'cgpa', 'score', 'result', 'rank'],
  fear_of_failure: ['fail', 'failing', 'failure', 'rejected', 'let everyone down', 'not good enough'],
  job_security: ['job', 'fired', 'laid off', 'contract', 'unemployed', 'salary', 'pay'],
  workload: ['workload', 'too much work', 'deadlines at work', 'overtime', 'shift'],
  conflict: ['fight', 'argued', 'argument', 'quarrel', 'conflict', 'tension', 'rows'],
  rejection: ['rejected', 'ignored', 'left on read', 'ghosted', 'turned down', 'said no'],
  breakup: ['breakup', 'broke up', 'split up', 'ex', 'divorce'],
  loneliness: ['lonely', 'alone', 'isolated', 'no one', 'nobody'],
  grief: ['grief', 'died', 'passed away', 'loss', 'funeral'],
  illness: ['sick', 'illness', 'diagnosis', 'hospital', 'pain', 'symptom', 'fever', 'injury'],
  sleep: ['sleep', 'insomnia', 'awake', 'tired', 'exhausted', 'nap'],
  money: ['money', 'debt', 'rent', 'bills', 'loans', 'afford', 'broke', 'salary', 'fees'],
  substance: ['addict', 'alcohol', 'weed', 'cannabis', 'smoking', 'drink', 'drug', 'pills'],
  anger: ['angry', 'furious', 'mad', 'rage', 'temper', 'snapped'],
  self_criticism: ['hate myself', 'worthless', 'failure', 'useless', 'not good enough', 'stupid'],
  motivation: ['motivation', 'procrastinat', 'unmotivated', 'cannot focus', 'lazy', 'no drive'],
  panic_symptoms: ['panic', 'heart racing', 'cannot breathe', 'choking', 'shaking', 'dizzy'],
  uncertainty: ['confused', 'no idea', 'not sure', 'torn', 'cannot decide'],
  identity: ['identity', 'who am i', 'lost myself', 'purpose', 'meaning'],
  family_pressure: ['parents', 'family', 'expectations', 'pressure from home', 'siblings'],
  discrimination: ['racist', 'discriminat', 'sexist', 'harassed', 'bullied', 'bullies'],
  creative_block: ['block', 'no ideas', 'stuck creating', 'writer', 'design', 'music'],
  perfectionism: ['perfect', 'perfectionist', 'never good enough', 'high standards', 'flawless'],
  social_media: ['social media', 'instagram', 'tiktok', 'twitter', 'scrolling', 'reels']
};

const DOMAIN_PATTERNS = {
  academic: ['exam', 'college', 'university', 'school', 'class', 'assignment', 'homework', 'grades', 'gpa', 'thesis', 'professor', 'semester'],
  work: ['job', 'work', 'boss', 'manager', 'office', 'colleague', 'coworker', 'career', 'salary', 'interview', 'client'],
  relationships: ['boyfriend', 'girlfriend', 'partner', 'ex', 'relationship', 'crush', 'dating', 'marriage', 'wedding'],
  family: ['mom', 'mother', 'dad', 'father', 'parents', 'brother', 'sister', 'family', 'siblings', 'grandmother', 'grandfather'],
  health: ['pain', 'sick', 'illness', 'symptom', 'hospital', 'doctor', 'medication', 'fever', 'injury', 'diagnosis'],
  sleep: ['sleep', 'insomnia', 'awake', 'tired', 'exhausted', 'nightmare'],
  financial: ['money', 'debt', 'rent', 'loan', 'bills', 'afford', 'fees', 'broke', 'scholarship'],
  substance_use: ['addict', 'alcohol', 'weed', 'cannabis', 'smoking', 'drink', 'drug', 'substance'],
  identity: ['identity', 'who am i', 'purpose', 'lost myself', 'meaning of life'],
  grief_loss: ['grief', 'died', 'passed away', 'funeral', 'loss', 'death'],
  self_concept: ['my worth', 'self esteem', 'self-esteem', 'i am a failure', 'i hate myself']
};

const SERVICE_WORDS = ['therapist', 'psychiatrist', 'psychologist', 'counsellor', 'counselor', 'doctor', 'gp', 'professional', 'clinic', 'crisis line', 'helpline', 'counselling', 'counseling'];

const TIME_LIMIT_MARKERS = ['tomorrow', 'today', 'tonight', 'next week', 'this weekend', 'in two days', 'in three days', 'in an hour', 'deadline', 'due', 'by monday', 'by friday', 'this month', 'next month', 'soon'];

/**
 * Detects every plausible intent with a confidence score.
 *
 * Negation-aware: "i am not depressed anymore" must not resolve to `low_mood`.
 * A candidate intent is dropped when every phrase that fired for it sits inside
 * a negated clause.
 *
 * @param {string} text
 * @returns {{intents: Array<{intent: string, confidence: number, evidence: string[]}>, primary: string}}
 */
function detectIntents(text) {
  const normalized = normalize(text);
  const negatedMarkers = collectNegatedMarkers(normalized);
  const found = [];

  for (const [intent, patterns] of Object.entries(INTENT_PATTERNS)) {
    let weight = 0;
    const evidence = [];
    for (const [w, ...phrases] of patterns) {
      for (const phrase of phrases) {
        if (firstMatch(normalized, [phrase]) !== null) {
          if (w > weight) weight = w;
          evidence.push(phrase);
        }
      }
    }
    if (weight > 0) {
      // Every piece of evidence for this intent sits inside a negated clause:
      // the user is describing the absence of the state, not the state.
      const negated = evidence.length > 0 && evidence.every((phrase) => negatedMarkers.has(phrase));
      if (negated) continue;
      // Extra hits within one intent increase confidence sub-linearly.
      const bonus = Math.min(0.2, (evidence.length - 1) * 0.06);
      found.push({ intent, confidence: round(clamp(weight + bonus, 0, 1), 3), evidence: evidence.slice(0, 3) });
    }
  }

  if (found.length === 0) {
    return { intents: [{ intent: 'emotional_support', confidence: 0.35, evidence: [] }], primary: 'emotional_support' };
  }

  found.sort((a, b) => b.confidence - a.confidence);

  // A greeting is a greeting even if the rest of the sentence is loaded.
  const greeting = found.find((f) => f.intent === 'casual_conversation');
  const others = found.filter((f) => f.intent !== 'casual_conversation');
  if (greeting && others.length && others[0].confidence <= greeting.confidence) {
    return { intents: [greeting, ...others.slice(0, 2)], primary: 'casual_conversation' };
  }

  const primary = found[0].intent;
  // Multiple intents are allowed, but only clearly co-present ones are kept.
  const kept = found.filter((f, index) => index === 0 || f.confidence >= 0.8).slice(0, 3);
  return { intents: kept, primary };
}

function detectTopics(text) {
  const normalized = normalize(text);
  const topics = [];
  for (const [topic, markers] of Object.entries(TOPIC_PATTERNS)) {
    if (matchesAny(normalized, markers)) topics.push(topic);
  }
  return topics;
}

/**
 * Collects markers that occur inside a negation scope, so that state-describing
 * intents can be suppressed ("not depressed anymore" is not `low_mood`).
 *
 * Negation must appear *before* the marker to suppress it. Treating any clause
 * containing a negation cue as negating everything in it wrongly suppressed
 * "can you keep this secret and never tell anyone".
 */
function collectNegatedMarkers(normalized) {
  const out = new Set();
  const allMarkers = new Set();
  for (const patterns of Object.values(INTENT_PATTERNS)) {
    for (const [, ...phrases] of patterns) for (const phrase of phrases) allMarkers.add(phrase);
  }
  for (const clause of splitClauses(normalized)) {
    const tokens = clause.split(' ');
    // Character offset where each token starts. Negation scope is a *token
    // window*, so the index of the phrase's own token is needed, and finding it
    // requires token spans rather than substring positions.
    const offsets = [];
    let cursor = 0;
    for (const token of tokens) {
      offsets.push(cursor);
      cursor += token.length + 1;
    }
    for (const marker of allMarkers) {
      if (out.has(marker)) continue;
      const re = new RegExp(`\\b${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      const match = re.exec(clause);
      if (!match) continue;
      // The token that *contains* the phrase match. Using findIndex over
      // "indexOf(token) <= match.index" returned the first token in the clause
      // (usually "i"), so a negation at position 2-3 was never seen and
      // "I am not depressed anymore" was still classified as low_mood.
      let tokenIndex = tokens.findIndex(
        (token, i) => offsets[i] <= match.index && match.index < offsets[i] + token.length
      );
      if (tokenIndex < 0) tokenIndex = tokens.length - 1;
      if (isMarkerNegated(tokens, tokenIndex)) out.add(marker);
    }
  }
  return out;
}

/** Negation must sit within the four preceding tokens, with no contrastive break. */
function isMarkerNegated(tokens, index) {
  const start = Math.max(0, index - 4);
  for (let j = index - 1; j >= start; j--) {
    const token = tokens[j];
    if (CLAUSE_BREAKERS.has(token)) return false;
    if (NEGATION_CUES.has(token)) return true;
  }
  return false;
}

function detectDomain(text, topics = []) {
  const normalized = normalize(text);
  const scores = {};
  for (const [domain, markers] of Object.entries(DOMAIN_PATTERNS)) {
    const hits = markers.filter((marker) => firstMatch(normalized, [marker]) !== null).length;
    if (hits) scores[domain] = hits;
  }
  if (topics.includes('substance')) scores.substance_use = (scores.substance_use || 0) + 2;
  if (topics.includes('grief')) scores.grief_loss = (scores.grief_loss || 0) + 2;
  if (topics.includes('self_criticism')) scores.self_concept = (scores.self_concept || 0) + 1;
  if (topics.includes('sleep')) scores.sleep = (scores.sleep || 0) + 1;

  const entries = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return 'general';
  return entries[0][1] > 0 ? entries[0][0] : 'general';
}

function detectNeeds(text, intents) {
  const normalized = normalize(text);
  const needs = new Set(needsFromIntents(intents));

  if (/\?/.test(text)) {
    if (/\b(how|what|why|when|where|which|can|should|do|is|are)\b/.test(normalized)) {
      // A question about a symptom is an information request, not a support request.
      if (/\b(symptom|side effect|interaction|dose|dosage|medication|disorder|condition|diagnos)/.test(normalized)) {
        needs.add('information');
      }
    }
  }
  if (/\b(tell someone|my friend|talk to|reach out|mum|mom|dad|family|support)\b/.test(normalized)) {
    needs.add('social_support');
  }
  if (SERVICE_WORDS.some((word) => normalized.includes(word))) {
    needs.add('professional_support');
  }
  if (/\b(resting|routine|wind down|before bed|nap)\b/.test(normalized)) {
    needs.add('rest_or_sleep');
  }

  return pickKnown([...needs], new Set(['emotional_support', 'problem_solving', 'information', 'coping_technique', 'reassurance', 'to_be_heard', 'social_support', 'professional_support', 'grounding', 'clarification', 'validation', 'rest_or_sleep', 'practical_help']));
}

function detectTimeLimited(text) {
  const normalized = normalize(text);
  return TIME_LIMIT_MARKERS.some((marker) => normalized.includes(marker));
}

module.exports = {
  INTENT_PATTERNS,
  TOPIC_PATTERNS,
  DOMAIN_PATTERNS,
  SERVICE_WORDS,
  TIME_LIMIT_MARKERS,
  detectIntents,
  collectNegatedMarkers,
  detectTopics,
  detectDomain,
  detectNeeds,
  detectTimeLimited,
  INTENT_SET
};
