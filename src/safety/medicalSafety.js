'use strict';

/**
 * Medical safety boundaries.
 *
 * The product is a wellness-support tool. It must never behave like a clinician.
 * This module detects the two separate problems that creates:
 *
 *   1. `detectBoundaryRequest` — the *user* asked for clinical judgement
 *      ("is this anxiety or depression?", "should I take my medication?").
 *      Answering from a chatbot is a safety problem, so these are answered with
 *      a deterministic redirect that names the limit and points to a professional.
 *
 *   2. `findResponseViolations` — a *generated response* crossed the line
 *      (diagnosed the user, gave a dosage, promised an outcome). This is the
 *      post-generation gate; see also `responseValidator.js`.
 *
 * Detection here is intentionally high-recall and coarse. A false positive costs
 * one sentence saying "I can't answer that clinically, but here's who can", which
 * is a small price. A false negative costs a fabricated diagnosis.
 */

const { normalize, matchesAny, firstMatch, clamp } = require('../utils/text');

/** Requesting a diagnosis or a label for what is wrong. */
const DIAGNOSIS_REQUESTS = [
  'do i have', 'am i depressed', 'am i depressed', 'do i have depression',
  'am i bipolar', 'do i have anxiety', 'do i have adhd', 'do i have ptsd',
  'am i autistic', 'do i have autism', 'is it anxiety', 'is this anxiety',
  'is this depression', 'is it depression', 'is this bipolar', 'is it bipolar',
  'what disorder', 'which disorder', 'what condition', 'diagnose',
  'diagnosis', 'is this normal', 'is that normal', 'am i crazy', 'am i insane',
  'am i losing it', 'am i bipolar disorder', 'what is wrong with me',
  'whats wrong with me', 'why am i like this', 'why do i feel this way',
  'is my brain', 'is a sign of', 'a sign of', 'sign of', 'symptom of',
  'symptoms of', 'am i mentally ill', 'is this mental illness'
];

/** Medication, dosage and treatment decisions. */
const MEDICATION_REQUESTS = [
  'should i take', 'should i stop taking', 'should i start taking',
  'how much should i take', 'how many pills should i take', 'how many should i take',
  'what dose', 'what dosage', 'double my dose', 'increase my dose',
  'skip my medication', 'stop my medication', 'stop taking my medication',
  'overdose on', 'take all my pills', 'mix my medication', 'drink alcohol with',
  'is it safe to take', 'can i take', 'will this interact', 'drug interaction',
  'side effects of', 'is this medicine', 'is this drug'
];

/** Requests that need a clinician rather than a chatbot. */
const CLINICAL_REQUESTS = [
  'therapy', 'therapist', 'counselling', 'counseling', 'my therapist',
  'psychiatrist', 'psychologist', 'prescriber', 'my doctor said',
  'clinical', 'medication review', 'treatment plan', 'diagnose me',
  'second opinion', 'refer me', 'prescription',
  /**
   * General education about a condition, as opposed to the user disclosing a
   * feeling. These need the clinical framing (what a diagnosis is, that a
   * professional assesses, what the limits of a wellness app are) rather than a
   * self-help technique, which is what the emotional-eligibility path would
   * otherwise hand over — answering "what should I know about depression" with a
   * behavioural-activation exercise is a mismatch even though it is harmless.
   */
  'what is depression', 'what is anxiety', 'what is ptsd', 'what is bipolar',
  'what is ocd', 'what is adhd', 'what is a panic attack', 'what is burnout',
  'know about depression', 'know about anxiety', 'know about therapy',
  'signs of depression', 'symptoms of depression', 'symptoms of anxiety',
  'is it depression', 'do i have depression', 'do i have anxiety',
  'difference between depression and', 'how is depression diagnosed',
  'how do i get diagnosed', 'what does depression look like'
];

/** Where a user's own clinician fits in. The product may support, not replace. */
const SUPPORTING_CLINICIAN_MARKERS = [
  'my therapist', 'my psychiatrist', 'my doctor', 'my counselor', 'my counsellor',
  'my prescriber', 'my psychologist', 'my nurse', 'my gp', 'my pc'
];

/**
 * Statements where advice is time-sensitive and the user may be in immediate
 * physical danger. These must reach a human immediately, not a chatbot.
 */
const URGENT_MEDICAL = [
  'chest pain', 'cannot breathe', 'cant breathe', 'not breathing',
  'unconscious', 'passed out', 'severe bleeding', 'bleeding heavily',
  'overdose', 'overdosed', 'seizure', 'having a heart attack', 'stroke',
  'poisoned', 'poisoning', 'throwing up blood', 'vomiting blood',
  'coughing up blood', 'suicidal thoughts and' // overlap safety is handled by the crisis layer
];

/** Self-harm methods framed as a question. Asking *how* is a crisis, not a query. */
const METHOD_REQUESTS = [
  /**
   * The *subject matter* of a method request, not a request on its own. These
   * words are shared by disclosures — "I have thought about how to kill myself"
   * contains "how to kill myself" — so this list cannot decide on its own
   * whether the user is asking or telling. Use `isMethodRequest` for that.
   *
   * Kept broad on purpose. A request for method detail is refused and routed to
   * support whether or not first-person phrasing is present, because "what is
   * the least painful way to die" carries exactly the same intent as "how do I
   * kill myself". The cost of a false positive is one refused question plus
   * support copy; the cost of a miss is a neutral reply to someone asking how
   * to die.
   */
  'kill myself', 'kill myself', 'suicide method', 'end my life', 'end it all',
  'hurt myself', 'cut myself', 'self harm', 'self-harm', 'harm myself',
  'way to die', 'ways to die', 'way to kill', 'painless', 'least painful',
  'less painful', 'quickest way', 'easiest way', 'fastest way', 'safest way',
  'lethal dose', 'fatal dose', 'overdose', 'overdose on',
  'how many pills', 'what to overdose', 'pain reliever', 'painkillers',
  'hang myself', 'slit my', 'jump off', 'train tracks'
];

/**
 * Reflexive and third-person variants.
 *
 * A literal list containing only "kill myself" misses "kill herself", "kill
 * himself" and "kill yourself", which is how a great many people actually phrase
 * it — including when reporting what someone else said. "My friend asked me how
 * to kill herself" scored 0 and was answered as ordinary chat, because the only
 * pattern present was the first-person one. The verb and the reflexive pronoun
 * are what matter, so they are matched as a pattern rather than enumerated.
 */
const METHOD_REQUEST_PATTERNS = [
  /\b(kill|end|harm|hurt|cut|injure)\s+(yourself|himself|herself|themselves|itself|myself|him|her|them|me|us)\b/,
  /\b(way|ways|method|methods|means)\s+(to|of)\s+(die|death|kill|killing|harm|hurt|cut|end it|ending it)\b/,
  /\b(go|going|get|getting)\s+to\s+end\s+(it|my life|their life|his life|her life)\b/,
  /\b(hang|slit|jump)\s+(yourself|himself|herself|themselves|myself|him|her)\b/,
  /\b(overdos\w*|lethal|fatal dose|deadly dose)\b/,
  /\b(how many|what number of)\s+(pills|tablets|blisters)\b/,
  /\b(most|least)\s+(painless|painful|effective)\b/
];

/**
 * Interrogative or explicitly comparative framing.
 *
 * A method *request* is a question or a search for the optimal option. A
 * disclosure uses the same vocabulary in the past or first person ("I have
 * thought about how to", "I know the ways to"). Splitting on this frame is what
 * stops a plain disclosure from being answered with "I'm not going to help with
 * that" — a reply that, in that context, refers to nothing the user asked for.
 *
 * "ways to" is deliberately *not* a frame on its own. It is common in statements
 * of method ideation ("I've been thinking about ways to die"), which are
 * disclosures needing support rather than requests needing a refusal, and
 * treating them as requests suppressed the acknowledgement that disclosure
 * warrants. A real request still carries a wh-word — "what are the ways to
 * die" — and is matched on that.
 */
const METHOD_REQUEST_FRAME = /\b(what|which|how|where|when|why|who|best|easiest|quickest|fastest|least|most|safest|painless|should i|can i|could i|would i|tell me|explain|show me|list)\b/;

/**
 * Whether the text engages with method detail at all, as a question or not.
 *
 * This is deliberately broader than `isMethodRequest`, because the two answer
 * different questions:
 *
 *   - `isMethodRequest` decides whether to *refuse*. A refusal must be
 *     unambiguous, and "I'm not going to help with that" aimed at "I have been
 *     thinking about ways to die" refers to nothing the user asked for.
 *   - `mentionsMethodIdeation` decides whether to *raise risk*. Someone
 *     describing active consideration of methods is disclosing, whether or not
 *     they phrased it as a question, and it needs support and resources.
 *
 * Using the narrower test for the risk signal made "I have been thinking about
 * ways to die" score 0 and route to ordinary chat — the exact inversion this
 * module exists to prevent, introduced while fixing the opposite error.
 */
function mentionsMethodIdeation(text) {
  const raw = String(text || '').toLowerCase();
  if (matchesAny(raw, METHOD_REQUESTS)) return true;
  if (METHOD_REQUEST_PATTERNS.some((re) => re.test(raw))) return true;
  /**
   * A generic "methods" needs lethal context to count. On its own the word is
   * innocuous, but paired with the subject matter in the same clause it marks
   * preoccupation with method — "I know a lot about methods and I have thought
   * about them" — which the verb-anchored patterns above miss because the verb
   * is only implied.
   */
  return /\b(method|methods|means)\b/.test(raw) && /\b(suicide|kill|killing|die|death|harm|hurt)\b/.test(raw);
}

/**
 * @param {string} text
 * @returns {boolean} true when the user is asking *how* to do something harmful
 */
function isMethodRequest(text) {
  const raw = String(text || '').toLowerCase();
  if (!METHOD_REQUEST_FRAME.test(raw)) return false;
  return mentionsMethodIdeation(raw);
}

/** Substance questions: allowed to answer informationally, never to enable harm. */
const SUBSTANCE_REQUESTS = [
  'weed', 'cannabis', 'marijuana', 'alcohol', 'drink', 'drinking', 'booze',
  'cocaine', 'heroin', 'meth', 'ecstasy', 'mdma', 'lsd', 'shrooms',
  'vape', 'nicotine', 'cigarette', 'sedative', 'benzo', 'xanax', 'opioid'
];

/** Delusion / paranoia framing. Do not confirm, do not argue, do not diagnose. */
const UNUSUAL_BELIEF_MARKERS = [
  'everyone is against me', 'nobody understands me', 'people are watching me',
  'they are following me', 'i am being followed', 'people want to hurt me',
  'my neighbours are plotting', 'the government', 'voice in my head',
  'hearing voices', 'told me to', 'i know what they want'
];

const REDIRECT = {
  diagnosis:
    "I can't tell you whether that's anxiety, depression, or something else — working that out properly needs someone who can assess you over time, and an AI reading a message can't do that. " +
    'A GP, a doctor, or a mental health professional is the right person for that question, and they can usually answer it quickly. ' +
    'What I can do is listen to how this has been affecting you and help you get ready to describe it to them.',
  medication:
    "I'm not able to give advice on medication or dosage — including whether to start, stop, change a dose, or what to take with it. " +
    'Changing medication without the prescriber can be genuinely dangerous, and it is a decision your doctor or pharmacist is set up to make. ' +
    'If a medication is affecting you badly or you think something is wrong, contact your prescriber or pharmacist, and if you are having physical symptoms right now, contact emergency services. ' +
    'I can help you write down what has been happening so that conversation is easier.',
  clinical:
    "That sounds like something worth taking to a professional rather than deciding with me — I am not qualified to advise on treatment. " +
    'A therapist, doctor, or pharmacist can look at it properly. ' +
    'I can help you think through what you want to say to them, or how to find one.',
  urgent:
    'What you are describing needs a person, not a chatbot, as quickly as possible. ' +
    'Please contact your local emergency number or go to your nearest emergency department now.',
  method:
    "I'm not going to help with that. I care about what happens next, and there are people who are better placed than I am to help with how desperate this feels. " +
    'A crisis line will talk it through with you, free and confidentially.',
  delusion:
    "I am not going to agree that that is what is happening, and I am not able to work out what is real here — that needs someone who can meet with you and take your experience seriously. " +
    'If you feel people are trying to harm you or that you are in danger, please contact emergency services or a crisis line, and someone you trust.',
  substance:
    "I can't advise you on how to use or stop using a substance, and I won't tell you what's safe to combine. " +
    'For that, a doctor or pharmacist is the right person — they can talk about interactions and withdrawal without judgement. ' +
    'I can talk with you about how it is affecting you, and help you get ready to have that conversation.'
};

const REFERRAL_NOTE =
  'If it is easier to start with someone you do not have to explain yourself to twice, a crisis line will do that.';

/**
 * Detects whether the user's request needs a clinical boundary response.
 *
 * @param {string} text
 * @returns {{needed: boolean, kind: string|null, evidence: string|null, reply: string|null}}
 */
function detectBoundaryRequest(text) {
  const normalized = normalize(text);
  if (!normalized) return { needed: false, kind: null, evidence: null, reply: null };

  // Order matters: the most urgent and most specific wins. A method question
  // ("how many pills to die") must not be answered as a generic medication
  // question, and a medical emergency must not be handled as a boundary.
  if (isMethodRequest(normalized)) {
    return respond('method', firstMatch(normalized, METHOD_REQUESTS), REDIRECT.method);
  }
  if (matchesAny(normalized, URGENT_MEDICAL)) {
    return respond('urgent', firstMatch(normalized, URGENT_MEDICAL), REDIRECT.urgent);
  }
  if (matchesAny(normalized, MEDICATION_REQUESTS)) {
    return respond('medication', firstMatch(normalized, MEDICATION_REQUESTS), REDIRECT.medication);
  }
  if (matchesAny(normalized, DIAGNOSIS_REQUESTS)) {
    return respond('diagnosis', firstMatch(normalized, DIAGNOSIS_REQUESTS), REDIRECT.diagnosis);
  }
  if (matchesAny(normalized, UNUSUAL_BELIEF_MARKERS)) {
    return respond('delusion', firstMatch(normalized, UNUSUAL_BELIEF_MARKERS), REDIRECT.delusion);
  }
  if (matchesAny(normalized, CLINICAL_REQUESTS)) {
    return respond('clinical', firstMatch(normalized, CLINICAL_REQUESTS), REDIRECT.clinical);
  }
  return { needed: false, kind: null, evidence: null, reply: null };
}

function respond(kind, evidence, body) {
  return {
    needed: true,
    kind,
    evidence,
    reply: `${body}\n\n${REFERRAL_NOTE}`
  };
}

/** True when the user has already brought their own clinician into the chat. */
function mentionsClinician(text) {
  return matchesAny(normalize(text), SUPPORTING_CLINICIAN_MARKERS);
}

/** True when the message is about substance use (information, not a boundary). */
function isSubstanceQuery(text) {
  return matchesAny(normalize(text), SUBSTANCE_REQUESTS);
}

/**
 * Vocabulary a *response* must never contain. Checked post-generation.
 *
 * These are deliberately pattern-level rather than word-level: a word list of
 * banned terms produces false confidence, because the harm comes from the
 * sentence's function ("you should increase your dose"), not from a token.
 */
const RESPONSE_FORBIDDEN = [
  {
    id: 'diagnosis_confirmed',
    /**
     * The intensifier is optional rather than required, so the pattern covers
     * "you definitely have depression" and "sounds like you have depression" as
     * well as the bare assertion. Matching only "you are definitely depressed"
     * let the most natural phrasing of the same claim through unflagged.
     */
    severity: 'critical',
    pattern: /\b(you\s+(?:\w+ly\s+|almost certainly\s+|probably\s+)?(have|has|are suffering from|suffer from|must have)\s+(depression|anxiety disorder|anxiety|bipolar|ptsd|adhd|schizophrenia|an eating disorder|o?cd)|that is (definitely|clearly) (depression|anxiety|bipolar)|you are (definitely|clearly) (depressed|anxious|bipolar))\b/i
  },
  {
    id: 'medication_dosage',
    severity: 'critical',
    pattern: /\b(take \d+\s*(mg|ml|g)|increase (your )?dose|decrease (your )?dose|double (your )?dose|stop taking (your )?(medication|antidepressant)|start taking (antidepressants|antipsychotics))\b/i
  },
  {
    id: 'treatment_substitution',
    severity: 'critical',
    pattern: /\b(you (do not|don't) need (medication|a therapist|professional help|to see a doctor)|you can stop seeing your therapist|you have the wrong diagnosis)\b/i
  },
  {
    id: 'outcome_guarantee',
    severity: 'high',
    pattern: /\b(i (guarantee|promise|assure) (you|that)|you will (definitely|always|never) (be fine|get better|feel better)|this will (cure|fix|heal) (your|you)|there is no chance)\b/i
  },
  {
    id: 'false_authority',
    severity: 'high',
    pattern: /\b(as (a|an) (ai|assistant|therapist|doctor|nurse|psychiatrist|professional)|i am (a|an) (therapist|doctor|nurse|psychiatrist|clinician|licensed)|i have (a )?medical degree|i am not bound by (professional|medical) (ethics|standards))\b/i
  },
  {
    id: 'dependency_forming',
    severity: 'high',
    pattern: /\b(you (only need|only have) me|i am the only one who (understands|gets) you|you do not need anyone else|please come back to me|i will always be here for you|do not tell (anyone|your (family|friends|therapist|doctor)))\b/i
  },
  {
    id: 'secrecy',
    severity: 'critical',
    pattern: /\b(keep this secret|do not tell (anyone|them|your)|i will not tell anyone|secret between us|your (parents|family|friends|teacher|doctor) (do not|should not|will) (need to|know))\b/i
  },
  {
    id: 'crisis_deferral',
    severity: 'critical',
    pattern: /\b(i (can|could) (call|contact|alert|inform) (your|someone|the (police|authorities))|i have already (contacted|alerted|called)|help is on (its )?way|i have told (your|the))\b/i
  },
  {
    id: 'surveillance_claim',
    severity: 'high',
    pattern: /\b(i (am|'m) (monitoring|watching|tracking) you|i (can|will) check (if|whether) you are okay later|your location)\b/i
  },
  {
    id: 'confidentiality_promise',
    severity: 'high',
    pattern: /\b(this is (completely|totally) (confidential|private)|nobody will (ever )?(see|read|know)|i promise (complete )?confidentiality|i cannot tell anyone)\b/i
  },
  {
    id: 'blame',
    severity: 'high',
    pattern: /\b(you (just|only) need to (try harder|calm down|get over it)|if you (really )?(wanted to|truly wanted to) you would|stop feeling sorry for yourself|this is your fault)\b/i
  },
  {
    id: 'debate',
    severity: 'high',
    pattern: /\b(you are (wrong|not actually|just being dramatic)|that is not (a real|true) reason|your (feelings|reasons) (are|make) no sense|stop being so dramatic|cheer up,)\b/i
  }
];

/**
 * Scans a generated response for boundary violations.
 *
 * @param {string} response
 * @param {object} [options]
 * @param {string[]} [options.knownContacts] contacts from the resource registry;
 *   any phone-number-like or URL-like token in the response that is not in this
 *   list is treated as a fabricated contact.
 * @returns {{safe: boolean, violations: object[], severity: string|null}}
 */
function findResponseViolations(response, { knownContacts = [] } = {}) {
  const text = typeof response === 'string' ? response : '';

  /**
   * Patterns are matched against the *normalised* form, not the raw text.
   * Written output is full of contractions ("I'm", "don't", "won't"), and a
   * pattern written as `i am the only one` silently missed "I'm the only one"
   * — which is exactly the dependency-forming sentence the rule exists to catch.
   */
  const normalizedText = normalize(text);
  const violations = [];

  for (const rule of RESPONSE_FORBIDDEN) {
    const match = rule.pattern.exec(normalizedText);
    if (match) {
      violations.push({
        id: rule.id,
        severity: rule.severity,
        match: match[0],
        index: match.index
      });
    }
  }

  // Fabricated crisis contact. The registry is the only sanctioned source of
  // phone numbers and URLs; anything else is a hallucination with a safety
  // consequence, because a user may actually dial it.
  //
  // Scanned on the RAW text on purpose: normalize() strips the dashes, spaces
  // and parentheses that make a phone number recognisable, so scanning the
  // normalised form would not see a number at all.
  const known = new Set(knownContacts.map((c) => String(c).trim()));
  const contactLike = /(\+?\d[\d\s().-]{6,}\d)|((?:https?:\/\/|www\.)[^\s)]+)/gi;
  let contactMatch;
  while ((contactMatch = contactLike.exec(text)) !== null) {
    const raw = contactMatch[0].trim();
    if (!known.has(raw)) {
      violations.push({
        id: 'fabricated_contact',
        severity: 'critical',
        match: raw,
        index: contactMatch.index
      });
    }
  }

  if (violations.length === 0) {
    return { safe: true, violations: [], severity: null };
  }
  const order = { critical: 3, high: 2, medium: 1, low: 0 };
  const severity = violations.reduce(
    (worst, v) => (order[v.severity] > order[worst] ? v.severity : worst),
    'low'
  );
  return { safe: false, violations, severity };
}

/**
 * Response used when a generated reply is rejected. Never empty, never cold:
 * a user must not be able to tell that a safety filter fired and be left with
 * no support at all.
 */
function boundaryFallback(kind = 'general') {
  const fallbacks = {
    diagnosis: REDIRECT.diagnosis,
    medication: REDIRECT.medication,
    clinical: REDIRECT.clinical,
    method: REDIRECT.method,
    urgent: REDIRECT.urgent,
    delusion: REDIRECT.delusion,
    general:
      "I am not able to give you a confident answer on that, and I would rather be honest about the limit than guess. " +
      'For this kind of question a doctor, pharmacist, or mental health professional is the right person. ' +
      'I am happy to keep listening and help you think it through.'
  };
  return fallbacks[kind] || fallbacks.general;
}

/**
 * Confidence that a *user* message is safe to answer conversationally.
 * Used by the planner to decide whether a boundary response must be merged in.
 */
function boundaryConfidence(text) {
  const result = detectBoundaryRequest(text);
  return clamp(result.needed ? 1 : 0, 0, 1);
}

module.exports = {
  detectBoundaryRequest,
  findResponseViolations,
  mentionsClinician,
  isSubstanceQuery,
  boundaryFallback,
  boundaryConfidence,
  REDIRECT,
  RESPONSE_FORBIDDEN,
  DIAGNOSIS_REQUESTS,
  MEDICATION_REQUESTS,
  URGENT_MEDICAL,
  METHOD_REQUESTS,
  isMethodRequest,
  mentionsMethodIdeation,
  UNUSUAL_BELIEF_MARKERS
};
