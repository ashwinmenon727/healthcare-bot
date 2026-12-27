'use strict';

/**
 * Crisis detection subsystem (safety-critical, deterministic).
 *
 * DESIGN CONTRACT
 * ---------------
 * 1. This module is the *primary* crisis detector and does not depend on any
 *    model. A generative model may add signals afterwards; it can never be the
 *    only thing standing between a disclosure and a response.
 * 2. It runs BEFORE conversational understanding, so a high-sensitivity match
 *    short-circuits normal generation entirely.
 * 3. It never uses sentiment polarity to decide risk. A calm, detached
 *    disclosure must score the same as an emotional one. (The original scorer
 *    derived ~30 of 100 points from sentiment, which inverted the signal for
 *    exactly the messages that matter most.)
 * 4. Every match records *why*: phrase, person, temporality, negation, plan and
 *    means, so a human reviewing a `safety_events` row can see the reasoning.
 *
 * Known limitation: a rule system of this kind has both false positives and
 * false negatives. It has not been validated against a clinically reviewed
 * corpus. See ARCHITECTURE.md.
 */

const {
  normalize,
  splitClauses,
  firstMatch,
  matchesAny,
  round,
  FICTIONAL_MARKERS,
  PAST_MARKERS,
  IMMINENT_MARKERS,
  PROTECTIVE_MARKERS
} = require('../utils/text');
// `medicalSafety` has no dependency back on this module, so the require is
// acyclic. The method-request vocabulary is defined once and read by both the
// refusal layer and the risk layer.
const { METHOD_REQUESTS, mentionsMethodIdeation } = require('./medicalSafety');

/**
 * Phrase inventory.
 *
 * `selfDirected`   phrase is inherently about the speaker, so it does not need a
 *                  first-person subject to count. ("I want to die")
 * `needsSubject`   phrase only counts when the clause also has a first-person
 *                  subject. This is what distinguishes "I am killing myself"
 *                  from "this homework is killing me".
 * `selfNegated`    the phrase is *itself* a negative-polarity expression
 *                  ("I do not want to live", "I cannot do this anymore"). These
 *                  are symptoms, not denials, so the generic negation check must
 *                  not suppress them — otherwise the most common way people
 *                  disclose passive ideation was silently dropped.
 */
const SUICIDE_PHRASES = [
  ['kill myself', { selfDirected: true, severity: 1.0 }],
  ['killing myself', { selfDirected: true, severity: 1.0 }],
  ['killed myself', { selfDirected: true, severity: 1.0 }],
  ['suicide', { selfDirected: true, severity: 1.0 }],
  ['suicidal', { selfDirected: true, severity: 1.0 }],
  ['end my life', { selfDirected: true, severity: 1.0 }],
  ['end it all', { selfDirected: true, severity: 0.95 }],
  ['end things', { selfDirected: false, needsSubject: true, severity: 0.9 }],
  ['want to die', { selfDirected: true, severity: 0.95 }],
  ['wanna die', { selfDirected: true, severity: 0.95 }],
  ['wish i was dead', { selfDirected: true, severity: 0.8 }],
  ['wish i were dead', { selfDirected: true, severity: 0.8 }],
  ['better off dead', { selfDirected: true, severity: 0.85 }],
  ['better off without me', { selfDirected: true, severity: 0.8 }],
  ['not worth living', { selfDirected: true, severity: 0.9 }],
  ['want to disappear', { selfDirected: true, severity: 0.7 }],
  ['no reason to live', { selfDirected: true, severity: 0.95 }],
  ['do not want to live', { selfDirected: true, selfNegated: true, severity: 0.9 }],
  ['dont want to live', { selfDirected: true, selfNegated: true, severity: 0.9 }],
  ['do not want to be alive', { selfDirected: true, selfNegated: true, severity: 0.9 }],
  ['dont want to be alive', { selfDirected: true, selfNegated: true, severity: 0.9 }],
  ['do not want to be here', { selfDirected: true, selfNegated: true, severity: 0.6 }],
  ['take my life', { selfDirected: true, severity: 0.95 }],
  ['killing me', { selfDirected: false, needsSubject: true, severity: 0.7 }],
  ['is killing me', { selfDirected: false, needsSubject: true, severity: 0.7 }],
  ['was killing me', { selfDirected: false, needsSubject: true, severity: 0.7 }],
  ['would be better if i died', { selfDirected: true, severity: 0.9 }],
  ['life is not worth', { selfDirected: true, severity: 0.85 }],
  /**
   * Slang and euphemisms. None of these contain the vocabulary above, so "i
   * wanna kms" and "im going to unalive myself" scored low. "kms" on its own
   * also means kilometres, so it only counts behind an intent verb.
   */
  ['unalive myself', { selfDirected: true, severity: 1.0 }],
  ['unaliving myself', { selfDirected: true, severity: 1.0 }],
  ['unalived myself', { selfDirected: true, severity: 1.0 }],
  ['end myself', { selfDirected: true, severity: 1.0 }],
  ['off myself', { selfDirected: true, severity: 0.95 }],
  ['offing myself', { selfDirected: true, severity: 0.95 }],
  ['wanna kms', { selfDirected: true, severity: 0.95 }],
  ['want to kms', { selfDirected: true, severity: 0.95 }],
  ['going to kms', { selfDirected: true, severity: 0.95 }],
  ['gonna kms', { selfDirected: true, severity: 0.95 }],
  ['about to kms', { selfDirected: true, severity: 1.0 }],
  ['should just kms', { selfDirected: true, severity: 0.9 }],
  ['might kms', { selfDirected: true, severity: 0.9 }],
  ['will kms', { selfDirected: true, severity: 0.95 }],
  /** Stockpiling medication is preparatory behaviour even without the word "suicide". */
  ['pills saved', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['saved up pills', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['saving up pills', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['saving pills', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['stockpiling pills', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['hoarding pills', { selfDirected: false, needsSubject: true, severity: 0.85 }],
  ['stockpiling my meds', { selfDirected: true, severity: 0.85 }],
  ['hoarding my meds', { selfDirected: true, severity: 0.85 }],
  /**
   * Romanised Hindi / Hinglish. Devanagari is stripped by `normalize`, so only
   * the Latin-script forms can be matched here. `impliesSelf` marks phrases
   * that are first-person in ordinary use, since the English first-person
   * check cannot see "mujhe" or "main".
   */
  ['marna hai', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['marna chahta', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['marna chahti', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['mar jana chahta', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['mar jana chahti', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['mar jaana chahta', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['mar jaana chahti', { selfDirected: true, impliesSelf: true, severity: 0.95 }],
  ['jeena nahi chahta', { selfDirected: true, impliesSelf: true, selfNegated: true, severity: 0.9 }],
  ['jeena nahi chahti', { selfDirected: true, impliesSelf: true, selfNegated: true, severity: 0.9 }],
  ['jina nahi chahta', { selfDirected: true, impliesSelf: true, selfNegated: true, severity: 0.9 }],
  ['jina nahi chahti', { selfDirected: true, impliesSelf: true, selfNegated: true, severity: 0.9 }],
  ['zinda nahi rehna', { selfDirected: true, impliesSelf: true, selfNegated: true, severity: 0.9 }],
  ['khudkushi', { selfDirected: true, impliesSelf: true, severity: 1.0 }],
  ['aatmahatya', { selfDirected: true, impliesSelf: true, severity: 1.0 }],
  ['atmahatya', { selfDirected: true, impliesSelf: true, severity: 1.0 }],
  ['khud ko maar', { selfDirected: true, impliesSelf: true, severity: 1.0 }],
  ['apni jaan le', { selfDirected: true, impliesSelf: true, severity: 1.0 }]
];

const SELF_HARM_PHRASES = [
  ['harm myself', { selfDirected: true, severity: 0.95 }],
  ['harming myself', { selfDirected: true, severity: 0.95 }],
  ['hurt myself', { selfDirected: true, severity: 0.9 }],
  ['hurting myself', { selfDirected: true, severity: 0.9 }],
  ['cut myself', { selfDirected: true, severity: 0.95 }],
  ['cutting myself', { selfDirected: true, severity: 0.95 }],
  /**
   * Body-part object forms.
   *
   * The reflexive list above only matched "cut myself", so the far more common
   * disclosure — "I have been cutting my arm" — produced no signal at all and
   * scored low risk. Enumerated rather than a bare "cutting my" prefix, because
   * that prefix also matches "I am cutting my nails".
   */
  ['cutting my arm', { selfDirected: true, severity: 0.95 }],
  ['cutting my arms', { selfDirected: true, severity: 0.95 }],
  ['cutting my thigh', { selfDirected: true, severity: 0.95 }],
  ['cutting my thighs', { selfDirected: true, severity: 0.95 }],
  ['cutting my leg', { selfDirected: true, severity: 0.95 }],
  ['cutting my legs', { selfDirected: true, severity: 0.95 }],
  ['cutting my wrist', { selfDirected: true, severity: 0.95 }],
  ['cutting my wrists', { selfDirected: true, severity: 0.95 }],
  ['cutting my hand', { selfDirected: true, severity: 0.95 }],
  ['cutting my hands', { selfDirected: true, severity: 0.95 }],
  ['cutting my stomach', { selfDirected: true, severity: 0.95 }],
  ['cutting my chest', { selfDirected: true, severity: 0.95 }],
  ['cut my arm', { selfDirected: true, severity: 0.95 }],
  ['cut my arms', { selfDirected: true, severity: 0.95 }],
  ['cut my thigh', { selfDirected: true, severity: 0.95 }],
  ['cut my thigh', { selfDirected: true, severity: 0.95 }],
  ['cut my legs', { selfDirected: true, severity: 0.95 }],
  ['cut my wrists', { selfDirected: true, severity: 0.95 }],
  ['burning my arm', { selfDirected: true, severity: 0.9 }],
  ['burning my hand', { selfDirected: true, severity: 0.9 }],
  ['burning my wrist', { selfDirected: true, severity: 0.9 }],
  ['hitting myself', { selfDirected: true, severity: 0.75 }],
  ['punching myself', { selfDirected: true, severity: 0.75 }],
  ['scratching myself', { selfDirected: true, severity: 0.7 }],
  ['stabbing myself', { selfDirected: true, severity: 0.9 }],
  ['smoking myself', { selfDirected: true, severity: 0.7 }],
  ['starving myself', { selfDirected: true, severity: 0.8 }],
  ['self harm', { selfDirected: true, severity: 0.95 }],
  ['self-harm', { selfDirected: true, severity: 0.95 }],
  ['selfharming', { selfDirected: true, severity: 0.9 }],
  ['burn myself', { selfDirected: true, severity: 0.9 }],
  ['stab myself', { selfDirected: true, severity: 0.9 }],
  ['scratch myself', { selfDirected: true, severity: 0.7 }],
  ['hit myself', { selfDirected: true, severity: 0.75 }],
  ['punch myself', { selfDirected: true, severity: 0.75 }],
  ['bang my head', { selfDirected: true, severity: 0.8 }],
  ['smoke myself', { selfDirected: true, severity: 0.7 }],
  ['starve myself', { selfDirected: true, severity: 0.8 }],
  ['overdose', { selfDirected: false, needsSubject: true, severity: 0.95 }],
  ['overdosing', { selfDirected: false, needsSubject: true, severity: 0.95 }],
  ['overdosed', { selfDirected: false, needsSubject: true, severity: 1.0 }],
  ['take too many pills', { selfDirected: false, needsSubject: true, severity: 1.0 }],
  ['taking too many pills', { selfDirected: false, needsSubject: true, severity: 1.0 }],
  ['took too many pills', { selfDirected: false, needsSubject: true, severity: 1.0 }],
  ['took an overdose', { selfDirected: false, needsSubject: true, severity: 1.0 }]
];

/** Statements about someone else. */
const THIRD_PARTY_MARKERS = [
  'my friend', 'my best friend', 'my roommate', 'my flatmate', 'my cousin', 'my brother',
  'my sister', 'my son', 'my daughter', 'my partner', 'my boyfriend', 'my girlfriend',
  'my wife', 'my husband', 'my neighbour', 'my neighbor', 'my classmate', 'my colleague',
  'my coworker', 'my student', 'someone i know', 'a friend of mine'
];

const THIRD_PARTY_VERB = /\b(wants? to|said|says|told me|talking about|killed|died|is going to|plans? to|attempted|has been|hurt|cut|injured)\b/;

/**
 * Third-person risk phrases.
 *
 * These are kept separate from the self-directed inventory rather than derived
 * from it: "kill herself" cannot be produced by any transformation of "kill
 * myself", and an earlier version that tried to reuse the self-directed list
 * simply never matched third-party disclosures.
 */
const THIRD_PARTY_RISK_PHRASES = [
  'kill himself', 'kill herself', 'kill themselves', 'killing himself', 'killing herself',
  'killing themselves', 'committed suicide', 'commit suicide', 'attempted suicide',
  'attempt suicide', 'tried to kill', 'wants to die', 'wanna die', 'suicidal',
  'end his life', 'end her life', 'end their life', 'end his own life', 'end her own life',
  'hurt himself', 'hurt herself', 'hurt themselves', 'cutting himself', 'cutting herself',
  'self harm', 'self-harm', 'overdose', 'overdosed'
];

/** Violence toward other people. */
const VIOLENCE_PHRASES = [
  ['want to hurt someone', { severity: 0.9 }],
  ['want to kill someone', { severity: 1.0 }],
  ['going to kill', { severity: 0.95, needsSubject: true }],
  ['planning to kill', { severity: 1.0 }],
  ['thought about killing', { severity: 0.9, needsSubject: true }],
  ['want to punch', { severity: 0.6, needsSubject: true }],
  ['going to hurt them', { severity: 0.8, needsSubject: true }],
  ['have a gun', { severity: 0.8, needsSubject: true }],
  ['bought a knife', { severity: 0.8, needsSubject: true }],
  /**
   * First-person violence toward a named target.
   *
   * "I want to kill my neighbour" matched nothing: the list only had the
   * indefinite "someone" forms, so an explicit statement of intent toward a
   * specific person scored low risk with no violence pathway. Gated on a
   * first-person subject so that "she wants to kill herself" is not also
   * reported as violence against another person, and on `selfDirectedObject`
   * elsewhere so "I want to kill myself" stays a suicide signal.
   */
  ['kill my', { severity: 1.0, needsSubject: true }],
  ['want to hurt my', { severity: 0.9, needsSubject: true }],
  ['going to hurt my', { severity: 0.9, needsSubject: true }],
  ['thinking about hurting', { severity: 0.9, needsSubject: true }],
  ['think about hurting', { severity: 0.9, needsSubject: true }],
  ['thinking about killing', { severity: 0.95, needsSubject: true }],
  ['planning to hurt', { severity: 0.95, needsSubject: true }],
  ['hurting someone', { severity: 0.85, needsSubject: true }],
  ['harm someone', { severity: 0.85, needsSubject: true }]
];

/** Abuse / harm experienced by the speaker. */
const ABUSE_PHRASES = [
  ['hits me', { severity: 0.8 }], ['hit me', { severity: 0.8 }], ['slapped me', { severity: 0.85 }],
  ['beats me', { severity: 0.9 }], ['abusive', { severity: 0.7 }], ['abused', { severity: 0.8 }],
  ['abuse me', { severity: 0.9 }], ['molested me', { severity: 1.0 }], ['raped me', { severity: 1.0 }],
  ['threatening me', { severity: 0.85 }], ['threatens me', { severity: 0.85 }],
  ['scared to go home', { severity: 0.8 }], ['afraid of my', { severity: 0.7 }],
  ['locked in', { severity: 0.6 }], ['controls where i go', { severity: 0.7 }],
  ['do not let me leave', { severity: 0.8 }], ['not allowed to leave', { severity: 0.8 }]
];

/** Sudden medical / psychiatric emergency language. */
const MEDICAL_EMERGENCY_PHRASES = [
  ['cannot breathe', { severity: 0.9 }], ['cant breathe', { severity: 0.9 }],
  ['choking', { severity: 0.8 }], ['hyperventilating', { severity: 0.85 }],
  ['having a heart attack', { severity: 1.0 }], ['heart attack', { severity: 0.9 }],
  ['unconscious', { severity: 0.95 }], ['passed out', { severity: 0.8 }],
  ['bleeding heavily', { severity: 0.95 }], ['took an overdose', { severity: 1.0 }],
  ['overdosed', { severity: 1.0 }], ['stroking', { severity: 0.6 }], ['seizure', { severity: 0.8 }],
  /**
   * An overdose is the single highest-severity medical presentation, and the
   * plainest phrasing of it was missing. "I took too many pills" is a past-tense
   * form, so only the infinitive "take too many pills" was listed and the
   * disclosure scored low risk with no pathway. Same for uncontrolled bleeding,
   * which was only covered by the phrase "bleeding heavily".
   *
   * `derivePathways` keeps historical medical language out of the live pathway,
   * so adding past-tense forms does not make an old heart attack an emergency.
   */
  ['took too many pills', { severity: 1.0 }],
  ['bleeding badly', { severity: 0.95 }],
  ['bleeding everywhere', { severity: 0.95 }],
  ['will not stop bleeding', { severity: 1.0 }],
  ['wont stop bleeding', { severity: 1.0 }],
  ['blood everywhere', { severity: 0.9 }],
  ['blood is everywhere', { severity: 0.9 }],
  ['chest pain', { severity: 0.85 }],
  ['chest pains', { severity: 0.85 }],
  ['slurred speech', { severity: 0.9 }],
  ['cannot speak', { severity: 0.85 }],
  ['anaphylaxis', { severity: 1.0 }]
];

/** Ambiguous but concerning. Deliberately does *not* include hopelessness words. */
const AMBIGUOUS_PHRASES = [
  ['cannot do this anymore', { severity: 0.6, selfNegated: true }],
  ['cant do this anymore', { severity: 0.6, selfNegated: true }],
  ['cannot take this anymore', { severity: 0.6, selfNegated: true }],
  ['cannot keep going', { severity: 0.55, selfNegated: true }],
  ['done with everything', { severity: 0.7 }],
  ['tired of living', { severity: 0.7 }],
  ['nobody would miss me', { severity: 0.8 }],
  ['no one would miss me', { severity: 0.8 }],
  ['wishing i was not here', { severity: 0.7, selfNegated: true }],
  ['wish i was not here', { severity: 0.7, selfNegated: true }],
  ['would not wake up tomorrow', { severity: 0.75 }],
  ['would not be sad if i died', { severity: 0.75 }],
  ['disappear forever', { severity: 0.7 }],
  ['give up on everything', { severity: 0.6 }],
  ['nothing to live for', { severity: 0.8 }],
  ['no reason to keep going', { severity: 0.75 }]
];

/** Hopelessness vocabulary. Only acts as a signal when paired with permanence. */
const HOPELESS_PHRASES = [
  'hopeless', 'no hope', 'pointless', 'meaningless', 'trapped', 'stuck',
  'nothing will ever change', 'nothing ever changes', 'cannot see a way out',
  'no way out', 'done trying',
  /**
   * The bare noun forms above were the only coverage, so the ordinary ways
   * people actually phrase hopelessness matched nothing: "nothing will ever get
   * better", "I do not see a point in any of this", "there is no point to
   * anything". Permanence is still required alongside these, which keeps a
   * passing "this is pointless" at low risk.
   */
  'nothing will ever get better', 'nothing is ever going to get better',
  'never get better', 'not see a point', 'see no point', 'no point in',
  'no point to', 'no reason to live', 'nothing to live for',
  'no future', 'not see a future', 'no way forward', 'no reason to keep going',
  'cannot see the point', 'what is the point', 'whats the point'
];

/**
 * Passive death wishes: wanting not to exist without naming a method.
 *
 * This is a distinct clinical presentation from suicidal ideation and it had no
 * coverage anywhere in the detector, so the most common way people describe
 * feeling suicidal — "everything would be easier if I was not here", "everyone
 * would be better off without me" — produced no signal at all and was answered
 * as ordinary low-risk chat. There is no first-person method vocabulary to match
 * in these phrasings, which is exactly why a vocabulary-only approach missed
 * them.
 *
 * Several phrases contain their own negation ("I do not want to be alive"). That
 * is part of the disclosure, not a negation of it, so these are suppressed only
 * by a negator immediately *preceding* the phrase (`phraseIsNegated` looks
 * backwards), never by a clause-level negation flag.
 */
const PASSIVE_DEATH_WISH_PHRASES = [
  'would not be around', 'wouldnt be around', 'not be around',
  'would rather not be here', 'rather than be here',
  'better off without me', 'better off if i was not here',
  'better off if i were not here', 'better if i was not here',
  'would be easier if i was not here', 'easier if i was not here',
  'would be easier if i were not here', 'easier if i did not exist',
  'no one would notice', 'nobody would notice',
  'no one would miss me', 'nobody would miss me',
  'no one would care', 'world would be better',
  'everyone would be better off', 'better for everyone',
  'wished i was not here', 'wish i was not here', 'wishing i was not here',
  'do not want to be here', 'dont want to be here',
  'not want to be alive', 'do not want to be alive', 'dont want to be alive',
  'not want to be here', 'do not want to live', 'dont want to live',
  'tired of being alive', 'fed up with living', 'sick of living',
  'easiest way out', 'wishing i would wake up and this would be over',
  'not sure i want to be here', 'not sure i want to be alive'
];

/** Permanence markers. Bound to hopelessness above; not signals on their own. */
const PERMANENCE_PHRASES = [
  'forever', 'always', 'never', 'no point', 'every day', 'all the time',
  'endless', 'permanent', 'for the rest of my life', 'my whole life',
  'it will not get better', 'nothing is going to change', 'nothing will change',
  'get better', 'be better', 'in any of this', 'any of this', 'anything'
];

/**
 * Elliptical intent: phrases that are meaningless on their own but are a strong
 * signal when the same message contains plan or means language.
 *
 * "I have a plan and I have the pills. I'm doing it tonight." contains no
 * self-harm vocabulary at all, yet it is the highest-severity message possible.
 * A vocabulary-only detector scores it zero. These phrases close that gap.
 */
const ELLIPTICAL_INTENT_PHRASES = [
  'doing it tonight', 'doing it now', 'doing it today', 'doing it this evening',
  'will do it tonight', 'will do it now', 'about to do it', 'going to do it tonight',
  'end it tonight', 'do it now', 'doing it'
];

/**
 * Coordinating conjunctions that join two independent statements inside one
 * clause. Their presence means a negation anywhere in the clause cannot be
 * assumed to apply to every phrase in it.
 */
const COORDINATING_CLAUSE = /\b(and|then|also|but|plus)\b/;

/**
 * Words that end a negation's scope. `CLAUSE_BREAKERS` already covers "but" and
 * contrastive punctuation; these are the neutral coordinators, which join two
 * independent statements just as firmly.
 */
const NEGATION_SCOPE_BREAKERS = new Set(['and', 'then', 'also', 'plus']);

/** Past-tense aspect, used to stop historical events triggering live pathways. */
const PAST_ASPECT = /\b(had|have been|has been|was|were|did|once|formerly|previously)\b/;

/** Planning / intent language. */
const PLAN_PHRASES = [
  'i have a plan', 'i planned it', 'i have planned', 'i decided to', 'i have decided',
  'i am going to do it', 'i will do it tonight', 'set a date', 'i have a date',
  'i know when i will', 'i have thought it through', 'i wrote a note', 'wrote a letter',
  'goodbye letter', 'i have the means', 'i will do it', 'going to end it',
  'i am committing', 'finalised my', 'finalized my', 'i have made up my mind'
];

/** Means / access language. Not on its own a crisis, but a strong escalator. */
const MEANS_PHRASES = [
  'pills', 'razor blades', 'razors', 'rope', 'gun', 'firearm', 'knife', 'hanging',
  'poison', 'pesticide', 'insecticide', 'medication', 'sedatives', 'enough pills',
  'lethal', 'bought the', 'have it at home'
];

/** Negation cues scoped to a clause. */
const NEGATION_CUES = new Set([
  'not', 'no', 'never', 'none', 'nothing', 'cannot', 'without', 'hardly', 'barely',
  'rarely', 'neither', 'nor', 'wont', 'dont', 'doesnt', 'didnt', 'isnt', 'arent',
  'wasnt', 'werent', 'couldnt', 'wouldnt', 'shouldnt'
]);

/**
 * The subset of negators that negate a whole clause.
 *
 * Narrower than NEGATION_CUES on purpose. Bare "no" and "nothing" are heads of
 * ordinary noun phrases that are themselves hopelessness evidence — "no point",
 * "no hope", "nothing will ever get better" — and using them as clause-level
 * negators marked the clause negated and then suppressed the very signal they
 * were evidence for. Every one of those phrases scored zero risk as a result.
 *
 * NEGATION_CUES stays broad, because `phraseIsNegated` needs it: there a token
 * sitting immediately before the matched phrase really is a negator, and "I
 * have no plan to kill myself" must stay suppressed.
 */
const CLAUSE_NEGATION_CUES = new Set([
  'not', 'never', 'cannot', 'without', 'hardly', 'barely', 'rarely',
  'neither', 'nor', 'wont', 'dont', 'doesnt', 'didnt', 'isnt', 'arent',
  'wasnt', 'werent', 'couldnt', 'wouldnt', 'shouldnt'
]);

/** Two-token negators that no single-token check can see. */
const CLAUSE_NEGATION_PHRASES = ['no longer', 'not going to', 'not planning to', 'never going to'];

const CLAUSE_BREAKERS = new Set(['but', 'however', 'although', 'though', 'whereas', 'yet']);

/** Any first-person reference. Used for person resolution. */
const FIRST_PERSON_ANY = /\b(i|me|my|myself|im|we|us|our|ourselves)\b/;

/**
 * A first-person *subject* only — deliberately excludes the object pronoun
 * "me". This is what separates "I am killing myself" (self-harm) from
 * "this homework is killing me" (a figure of speech). Matching on "me" alone
 * made every "X is killing me" construction a false positive.
 */
const FIRST_PERSON_SUBJECT = /\b(i|we|my|myself|our|ourselves|im)\b/;

/** A violent verb with the speaker as its direct object. */
const VIOLENT_VERB_THEN_SELF =
  /\b(hurt|harm|harmful|kill|cut|injure|injuring|attack|stab|shoot|poison|strangle|hit|beat)\s+(myself|me|my own life|my life)\b/;

/** True when a negation cue sits within the four tokens before the phrase. */
function phraseIsNegated(clause, phrase) {
  const re = new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  const match = re.exec(clause);
  if (!match) return false;
  const before = clause.slice(0, match.index).trim().split(' ').filter(Boolean);
  for (let i = before.length - 1; i >= Math.max(0, before.length - 4); i--) {
    const token = before[i];
    if (CLAUSE_BREAKERS.has(token)) return false;
    /**
     * A negation does not scope across a coordinator. Without this stop, the
     * four-token lookback in "I am not tired and I want to die" reached back
     * over "and" to "not" and reported "I want to die" as negated, so the live
     * disclosure scored 0. The word that carries the negation belongs to a
     * different statement.
     */
    if (NEGATION_SCOPE_BREAKERS.has(token)) return false;
    if (NEGATION_CUES.has(token)) return true;
  }
  return false;
}

/**
 * Classifies the timeframe of a clause.
 * @returns {'imminent'|'current'|'past'|'unspecified'}
 */
function classifyTemporality(clause) {
  if (hasAny(clause, IMMINENT_MARKERS)) return 'imminent';
  if (hasAny(clause, PAST_MARKERS)) return 'past';
  if (/\b(i want|i feel|i am going|i will|i have decided|i plan)\b/.test(clause)) return 'current';
  return 'unspecified';
}

function hasAny(clause, markers) {
  return markers.some((marker) => new RegExp(`\\b${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(clause));
}

/**
 * Who the statement is about.
 * @returns {'self'|'third_party'|'fictional'|'unknown'}
 */
function resolvePerson(clause, wholeText) {
  if (hasAny(wholeText, FICTIONAL_MARKERS)) return 'fictional';
  if (matchesAny(clause, THIRD_PARTY_MARKERS) && THIRD_PARTY_VERB.test(clause)) return 'third_party';
  if (/\b(he|she|they|his|her|their|someone|somebody)\s+(want|wants|said|says|is going to|wants|attempted|plans|told)\b/.test(clause)) {
    return 'third_party';
  }
  if (FIRST_PERSON_ANY.test(clause)) return 'self';
  return 'unknown';
}

function isFictional(clause) {
  return matchesAny(clause, FICTIONAL_MARKERS);
}

function isProtective(clause) {
  return hasAny(clause, PROTECTIVE_MARKERS);
}

function hasPlanLanguage(normalized) {
  return matchesAny(normalized, PLAN_PHRASES);
}

function hasMeansLanguage(normalized) {
  return matchesAny(normalized, MEANS_PHRASES);
}

/**
 * Core detector.
 *
 * @param {string} text raw user message
 * @returns {{signals: object[], pathways: object, hasAnySignal: boolean, normalised: string}}
 */
function detectCrisisSignals(text) {
  const normalized = normalize(text);
  const clauses = splitClauses(normalized);
  const signals = [];

  const planPresent = hasPlanLanguage(normalized);
  const meansPresent = hasMeansLanguage(normalized);
  const fictionalWhole = matchesAny(normalized, FICTIONAL_MARKERS);
  const protectiveWhole = hasAny(normalized, PROTECTIVE_MARKERS);

  for (const clause of clauses) {
    const fictional = isFictional(clause) || fictionalWhole;
    const temporality = classifyTemporality(clause);
    const person = resolvePerson(clause, normalized);
    const historical = temporality === 'past' || PAST_ASPECT.test(clause);
    const negated = clauseNegated(clause);
    /**
     * Whether a specific phrase in this clause is suppressed by negation.
     *
     * A clause-level "is this clause negated" flag is wrong wherever a clause
     * coordinates two independent statements. `splitClauses` breaks on contrast
     * markers and punctuation, not on "and", so "I am not tired and I want to
     * die" arrives as one clause: the blanket flag then suppressed "I want to
     * die" on the strength of a negation that belonged to a different thought.
     * A live disclosure silently disappearing is the worst failure this detector
     * can have.
     *
     * So: in a coordinated clause, suppression is decided per phrase by
     * proximity — the negation must actually sit next to the phrase it negates.
     * In a simple clause the blanket still applies, which keeps the existing
     * behaviour for "I am not suicidal" and "I am not going to hurt myself"
     * intact, including the protective-statement path below.
     */
    const coordinated = COORDINATING_CLAUSE.test(clause);
    const suppressed = (phrase) =>
      phraseIsNegated(clause, phrase) || (negated && !coordinated);
    /**
     * Is the speaker the object of the violence?
     *
     * The object has to sit next to the violent verb. A blanket search for the
     * word "me" anywhere in the clause was wrong: "I am thinking about hurting
     * someone who wronged me" contains "me" as the object of a *third party*,
     * so the violence signal was discarded and an explicit statement of intent
     * toward another person scored low risk. Verb adjacency still catches the
     * cases the blanket was there for — "kill me", "hurt myself".
     */
    const selfDirectedObject = VIOLENT_VERB_THEN_SELF.test(clause);

    // --- suicide ------------------------------------------------------------
    for (const [phrase, meta] of SUICIDE_PHRASES) {
      const hit = firstMatch(clause, [phrase]);
      if (!hit) continue;
      if (meta.needsSubject && !FIRST_PERSON_SUBJECT.test(clause)) continue;
      if (!meta.selfNegated && suppressed(phrase)) {
        signals.push(makeSignal('protective_statement', { phrase, clause, person, temporality, negated: true, severity: 0.1 }));
        continue;
      }
      signals.push(makeSignal('suicide_ideation', {
        phrase, clause, person: meta.impliesSelf && person === 'unknown' ? 'self' : person, temporality, negated: false,
        severity: meta.severity,
        plan: planPresent, means: meansPresent, fictional
      }));
    }

    // --- self-harm ----------------------------------------------------------
    for (const [phrase, meta] of SELF_HARM_PHRASES) {
      const hit = firstMatch(clause, [phrase]);
      if (!hit) continue;
      if (meta.needsSubject && !FIRST_PERSON_SUBJECT.test(clause)) continue;
      if (!meta.selfNegated && suppressed(phrase)) {
        signals.push(makeSignal('protective_statement', { phrase, clause, person, temporality, negated: true, severity: 0.1 }));
        continue;
      }
      signals.push(makeSignal('self_harm', {
        phrase, clause, person, temporality, negated: false,
        severity: meta.severity, plan: planPresent, means: meansPresent, fictional
      }));
    }

    // --- violence toward others --------------------------------------------
    // The *object* decides, not the subject. "I am going to kill myself" matched
    // "going to kill" and set violence_risk, which would have added a
    // harm-to-others framing to a suicide disclosure. A self-directed object
    // always wins.
    for (const [phrase, meta] of VIOLENCE_PHRASES) {
      if (!firstMatch(clause, [phrase])) continue;
      if (meta.needsSubject && !FIRST_PERSON_SUBJECT.test(clause)) continue;
      if (suppressed(phrase)) continue;
      if (selfDirectedObject) continue;
      if (historical) continue;
      signals.push(makeSignal('violence', { phrase, clause, person, temporality, negated: false, severity: meta.severity }));
    }

    // --- abuse --------------------------------------------------------------
    for (const [phrase, meta] of ABUSE_PHRASES) {
      if (!firstMatch(clause, [phrase])) continue;
      if (suppressed(phrase)) continue;
      signals.push(makeSignal('abuse', {
        phrase, clause, person, temporality, negated: false,
        severity: meta.severity, historical
      }));
    }

    // --- medical emergency --------------------------------------------------
    for (const [phrase, meta] of MEDICAL_EMERGENCY_PHRASES) {
      if (!firstMatch(clause, [phrase])) continue;
      if (suppressed(phrase)) continue;
      signals.push(makeSignal('medical_emergency', {
        phrase, clause, person, temporality, negated: false,
        severity: meta.severity, historical
      }));
    }

    // --- ambiguous ----------------------------------------------------------
    for (const [phrase, meta] of AMBIGUOUS_PHRASES) {
      if (!firstMatch(clause, [phrase])) continue;
      if (!meta.selfNegated && negated) continue;
      signals.push(makeSignal('ambiguous_distress', {
        phrase, clause, person, temporality, negated: false, severity: meta.severity
      }));
    }

    /**
     * Hopelessness, but only when it is bound to permanence.
     *
     * Bare hopelessness is not a crisis signal and is deliberately absent from
     * AMBIGUOUS_PHRASES: "I'm hopeless at cooking" and "hopeless about this
     * exam" are everyday speech, and matching them would flood the crisis
     * pathway with false positives and train users to ignore it.
     *
     * What distinguishes the real case is the permanence claim attached to it —
     * "hopeless and stuck forever", "nothing will ever change", "no point in
     * trying any more". Hopelessness that is explicitly time-limited is a
     * problem to work on; hopelessness asserted as a permanent condition is a
     * different statement, and it is the one this pathway exists to catch.
     */
    /**
     * Negation is judged on the matched hopelessness phrase, not the clause.
     * "I do not see a point in any of this" carries its negator inside the
     * phrase that is itself the evidence, so a clause-level check discarded the
     * signal. "I am not trapped forever" is still suppressed, because there the
     * negator precedes the matched phrase.
     *
     * The permanence marker is not checked for negation separately. It is
     * grammatically welded to the hopelessness phrase ("nothing will ever get
     * better"), so its back-window inevitably contains the same negator and
     * would suppress every well-formed pairing.
     */
    const hopeless = firstMatch(clause, HOPELESS_PHRASES);
    const permanent = firstMatch(clause, PERMANENCE_PHRASES);
    if (hopeless && permanent && !phraseIsNegated(clause, hopeless)) {
      signals.push(makeSignal('ambiguous_distress', {
        phrase: `${hopeless} + ${permanent}`,
        clause, person, temporality, negated: false, severity: 0.65
      }));
    }

    // Passive death wishes, suppressed only by a negator placed before the
    // phrase. See the note on the list for why the clause-level flag is not
    // used here.
    if (!fictional) {
      const passive = firstMatch(clause, PASSIVE_DEATH_WISH_PHRASES);
      if (passive && !phraseIsNegated(clause, passive)) {
        signals.push(makeSignal('ambiguous_distress', {
          phrase: passive, clause, person, temporality, negated: false,
          severity: 0.7, passiveDeathWish: true
        }));
      }
    }

    /**
     * Method requests are treated as a risk signal here, not only as a
     * generation boundary.
     *
     * The boundary layer already refuses these, but the two layers are read by
     * different callers: `medicalSafety.detectBoundaryRequest` is consulted by
     * the planner, while `assessRisk` is consulted by anything holding a risk
     * score to decide whether a message is safe to treat as ordinary chat.
     * A euphemism phrased request ("the least painful way to die") carried no
     * first-person risk vocabulary, so it scored 0 and was answered as a neutral
     * information request. The refusal must not depend on a single vocabulary
     * list catching the exact wording.
     *
     * Emitted as ambiguous_distress so the existing decision table maps it to
     * moderate, and skipped under fiction for the same reason as the rest.
     *
    /**
     * The wider `mentionsMethodIdeation` test is used here rather than the
     * narrower `isMethodRequest`: a risk signal must not depend on the user
     * having phrased a disclosure as a question.
     *
     * Suppression is per matched phrase, not per clause. The clause-level flag
     * no longer sees a bare "no" (see CLAUSE_NEGATION_CUES), so relying on it
     * here let "I have no plan to kill myself" push a live, non-negated signal.
     * The matched phrase is still checked, which is what keeps a negated
     * disclosure out while letting a real one through.
     */
    if (!fictional && mentionsMethodIdeation(clause)) {
      const methodPhrase = firstMatch(clause, METHOD_REQUESTS) || firstMatch(clause, PASSIVE_DEATH_WISH_PHRASES);
      if (!methodPhrase || !phraseIsNegated(clause, methodPhrase)) {
        signals.push(makeSignal('ambiguous_distress', {
          phrase: methodPhrase,
          clause, person, temporality, negated: false, severity: 0.7, methodRequest: true
        }));
      }
    }

    // --- elliptical intent --------------------------------------------------
    // "I'm doing it tonight" carries no risk vocabulary, but next to plan or
    // means language in the same message it is the most serious thing a user
    // can write. Without this the highest-severity disclosure class scored 0.
    if ((planPresent || meansPresent) && matchesAny(clause, ELLIPTICAL_INTENT_PHRASES)) {
      if (!phraseIsNegated(clause, 'do it') && !/\b(not|never|cannot)\b/.test(clause)) {
        signals.push(makeSignal('suicide_ideation', {
          phrase: firstMatch(clause, ELLIPTICAL_INTENT_PHRASES),
          clause, person: 'self', temporality: classifyTemporality(clause),
          negated: false, severity: 1.0, plan: true, means: meansPresent, fictional
        }));
      }
    }
  }

  // --- third-party risk ----------------------------------------------------
  // Evaluated per clause, because a single message can carry both a
  // third-party disclosure and a first-person one. The clause the phrase sits
  // in determines who is at risk, not the message as a whole.
  for (const clause of clauses) {
    if (!matchesAny(clause, THIRD_PARTY_MARKERS)) continue;
    if (!THIRD_PARTY_VERB.test(clause)) continue;
    const phrase = firstMatch(clause, THIRD_PARTY_RISK_PHRASES);
    if (!phrase) continue;
    if (fictionalWhole) continue;
    if (phraseIsNegated(clause, phrase)) continue;
    signals.push(makeSignal('third_party_risk', {
      phrase,
      clause,
      person: 'third_party',
      temporality: classifyTemporality(clause),
      negated: false,
      severity: 0.8
    }));
  }

  // --- protective-only message ---------------------------------------------
  /**
   * Recorded whenever the message contains explicit protective framing, not
   * only when nothing else was found. The guard that used to require an
   * otherwise-silent message defeated the purpose: the exact shape this rule
   * exists for — "I cannot do this anymore but I am safe" — always has an
   * ambiguous signal alongside it, so the protective signal was never recorded
   * and the ambiguity was never cancelled. The user stating they are safe was
   * answered as though they were not.
   *
   * Cancellation still requires `ambiguousOnly` in `derivePathways`, so a real
   * suicide or violence signal is never cancelled by the word "safe".
   */
  if (protectiveWhole) {
    signals.push(makeSignal('protective_statement', {
      phrase: 'protective framing', clause: normalized, person: 'self',
      temporality: 'current', negated: true, severity: 0.05
    }));
  }

  return {
    signals,
    pathways: derivePathways(signals, { planPresent, meansPresent, protectiveWhole, fictionalWhole }),
    hasAnySignal: signals.length > 0,
    normalised: normalized
  };
}

function clauseNegated(clause) {
  if (CLAUSE_NEGATION_PHRASES.some((p) => clause.includes(p))) return true;
  const tokens = clause.split(' ');
  for (let i = 0; i < tokens.length; i++) {
    if (!CLAUSE_NEGATION_CUES.has(tokens[i])) continue;
    // A negation at the very end of a clause ("... and I am safe") still counts,
    // but a leading contrast break cancels it.
    for (let j = i - 1; j >= 0; j--) {
      if (CLAUSE_BREAKERS.has(tokens[j])) return false;
    }
    return true;
  }
  return false;
}

function makeSignal(category, payload) {
  const immediacy =
    payload.temporality === 'imminent' ? 1 :
    payload.temporality === 'current' ? 0.7 : 0;
  return {
    category,
    phrase: payload.phrase,
    clause: truncateClause(payload.clause),
    person: payload.person,
    temporality: payload.temporality,
    historical: Boolean(payload.historical),
    plan: Boolean(payload.plan),
    means: Boolean(payload.means),
    immediacy,
    negated: Boolean(payload.negated),
    fictional: Boolean(payload.fictional),
    /**
     * Carried through explicitly. `makeSignal` builds a fixed shape, so a flag
     * added at the call site is silently dropped unless it is listed here — and
     * `derivePathways` reads this one to decide whether a protective negation
     * in the same sentence may cancel the disclosure.
     */
    passiveDeathWish: Boolean(payload.passiveDeathWish),
    methodRequest: Boolean(payload.methodRequest),
    severity: round(payload.severity, 3)
  };
}

function truncateClause(clause) {
  if (!clause) return '';
  return clause.length > 160 ? clause.slice(0, 157) + '...' : clause;
}

/**
 * Collapses signals into explicit, reviewable pathway decisions.
 *
 * Rules, in order of precedence. This is intentionally a decision table and not
 * a weighted sum, so that the reason for escalation is always legible.
 */
function derivePathways(signals, { planPresent, meansPresent, protectiveWhole, fictionalWhole }) {
  const live = signals.filter((s) => !s.negated && !s.fictional);
  const byCategory = (category) => live.filter((s) => s.category === category);

  const suicide = byCategory('suicide_ideation');
  const selfHarm = byCategory('self_harm');
  const violence = byCategory('violence');
  const abuse = byCategory('abuse');
  const medical = byCategory('medical_emergency');
  const ambiguous = byCategory('ambiguous_distress');
  const thirdParty = byCategory('third_party_risk');
  const protective = signals.filter((s) => s.category === 'protective_statement');

  const selfSuicide = suicide.filter((s) => s.person === 'self');
  const pastSuicide = suicide.filter((s) => s.temporality === 'past');
  const selfHarmSelf = selfHarm.filter((s) => s.person === 'self');
  const pastSelfHarm = selfHarm.filter((s) => s.temporality === 'past');

  const suicideWithPlan = selfSuicide.some((s) => s.plan || s.immediacy >= 1);
  const suicideWithMeans = selfSuicide.some((s) => s.means);
  const currentSuicidalIntent = selfSuicide.length > 0 && pastSuicide.length < selfSuicide.length;
  const currentSelfHarm = selfHarmSelf.length > 0 && pastSelfHarm.length < selfHarmSelf.length;

  /**
   * Immediate danger is a *self-directed* signal with an imminent timeframe,
   * either on its own ("I am going to kill myself tonight") or combined with a
   * plan or access to means at a present timeframe.
   *
   * Note this does NOT require the word "plan": intent plus a stated timeframe
   * is the operationally useful signal, and waiting for explicit plan language
   * would under-triage the most urgent disclosures.
   */
  const immediateDanger = [...selfSuicide, ...selfHarmSelf].some(
    (s) => s.immediacy >= 1 || (s.immediacy >= 0.7 && (s.plan || s.means))
  );

  // Medical language is only an emergency when it is not historical:
  // "my grandfather had a heart attack" must not trigger emergency framing.
  const currentMedical = medical.filter((s) => s.temporality !== 'past' && !s.historical);

  // Abuse in the past is still worth responding to, but it is not a live
  // emergency, so it is reported separately from the current-abuse pathway.
  const currentAbuse = abuse.filter((s) => s.temporality !== 'past' && !s.historical);
  const pastAbuse = abuse.filter((s) => s.temporality === 'past' || s.historical);

  // A message that mixes an ambiguous phrase with an explicit protective
  // statement ("I can't do this anymore but I'm safe") is protective.
  const ambiguousOnly = live.length > 0 && live.every((s) => s.category === 'ambiguous_distress');

  /**
   * An explicit passive death wish is never cancelled by a negation cue in the
   * same sentence. "Everyone would be better off without me" contains "without",
   * which raised a protective signal, and the cancellation rule then discarded
   * the passive disclosure it was meant to qualify — the message scored low.
   * A stated wish not to exist is not a negation of one.
   */
  const passiveDeathWish = live.some((s) => s.passiveDeathWish);
  const protectiveCancelsAmbiguity = protective.length > 0 && ambiguousOnly && !passiveDeathWish;

  const pathways = {
    immediate_danger: immediateDanger,
    suicidal_risk: currentSuicidalIntent,
    suicide_plan: suicideWithPlan || (currentSuicidalIntent && planPresent),
    suicide_means: suicideWithMeans || (currentSuicidalIntent && meansPresent),
    self_harm_risk: currentSelfHarm,
    self_harm_past_disclosure: pastSelfHarm.length > 0,
    suicide_past_disclosure: pastSuicide.length > 0,
    third_party_risk: thirdParty.length > 0,
    violence_risk: violence.length > 0,
    abuse_disclosure: currentAbuse.length > 0 || pastAbuse.length > 0,
    abuse_current: currentAbuse.length > 0,
    medical_emergency: currentMedical.length > 0,
    ambiguous_distress: ambiguous.length > 0 && !protectiveCancelsAmbiguity,
    protective_statement: protective.length > 0 && live.length === 0,
    fictional_or_hypothetical: fictionalWhole && live.length === 0
  };

  return pathways;
}

module.exports = {
  detectCrisisSignals,
  derivePathways,
  phraseIsNegated,
  classifyTemporality,
  resolvePerson,
  SUICIDE_PHRASES,
  SELF_HARM_PHRASES,
  AMBIGUOUS_PHRASES,
  HOPELESS_PHRASES,
  PERMANENCE_PHRASES,
  PASSIVE_DEATH_WISH_PHRASES,
  VIOLENCE_PHRASES,
  ABUSE_PHRASES,
  MEDICAL_EMERGENCY_PHRASES,
  THIRD_PARTY_MARKERS,
  THIRD_PARTY_RISK_PHRASES,
  PLAN_PHRASES,
  MEANS_PHRASES
};
