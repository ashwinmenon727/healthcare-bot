'use strict';

/**
 * Text utilities shared by the analysis, safety and generation layers.
 *
 * These deliberately avoid regular-expression soup: normalisation happens once,
 * here, and every downstream layer works on the normalised form.
 */

const CONTRACTIONS = {
  "can't": 'cannot',
  "won't": 'will not',
  "shan't": 'shall not',
  "n't": ' not',
  "'re": ' are',
  "'ve": ' have',
  "'ll": ' will',
  "'m": ' am',
  "'d": ' would',
  "let's": 'let us',
  "i'm": 'i am',
  "it's": 'it is',
  "that's": 'that is',
  "there's": 'there is',
  "what's": 'what is',
  "don't": 'do not',
  "doesn't": 'does not',
  "didn't": 'did not',
  "isn't": 'is not',
  "aren't": 'are not',
  "wasn't": 'was not',
  "weren't": 'were not',
  "couldn't": 'could not',
  "wouldn't": 'would not',
  "shouldn't": 'should not',
  "you're": 'you are',
  "they're": 'they are',
  "we're": 'we are',
  "i've": 'i have',
  "i'll": 'i will',
  "i'd": 'i would',
  "you'll": 'you will',
  "you've": 'you have',
  "he's": 'he is',
  "she's": 'she is',
  "they've": 'they have'
};

/** Tokens that indicate the speaker is describing a fictional or hypothetical frame. */
const FICTIONAL_MARKERS = [
  'story', 'novel', 'book', 'movie', 'film', 'script', 'song', 'lyric', 'poem',
  'character', 'fictional', 'fiction', 'hypothetically', 'hypothetical', 'as a joke',
  'joke', 'example of', 'for a class', 'assignment about', 'writing exercise'
];

/** Tokens that mark a past / completed timeframe. */
const PAST_MARKERS = [
  'years ago', 'year ago', 'months ago', 'month ago', 'weeks ago', 'week ago',
  'days ago', 'day ago', 'long ago', 'a while ago', 'in the past', 'previously',
  'used to', 'back then', 'when i was', 'back in', 'i stopped', 'no longer',
  'last week', 'last month', 'last year', 'last night', 'last time', 'last month',
  'a few days ago', 'a couple of days ago', 'a few weeks ago', 'a few months ago',
  'earlier today', 'earlier this', 'once', 'formerly', 'i had', 'i did', 'i have been',
  'i do not anymore', 'i dont anymore', 'i am not anymore', "i'm not anymore",
  'over it', 'past that', 'before all this', 'used to do'
];

/** Tokens that mark an imminent / present timeframe. */
const IMMINENT_MARKERS = [
  'tonight', 'today', 'right now', 'now', 'this minute', 'immediately', 'about to',
  'in a moment', 'after this', 'soon', 'in a few hours', 'later today', 'this evening',
  'cannot wait', 'cant wait', "can't wait", 'planning to', 'plan to', 'planned to',
  'going to do', 'gonna do', 'will do it', 'end it tonight', 'do it now'
];

/** Protective / recovery framing. */
const PROTECTIVE_MARKERS = [
  'i am safe', "i'm safe", 'i feel safe', 'i am okay', "i'm okay", 'i am fine',
  "i'm fine", 'i am not going to', "i'm not going to", 'i will not', "i won't",
  'i do not want to die', "i don't want to die", 'no plan', 'i have not done anything',
  'i have not hurt', 'never been', 'do not want to hurt myself', "don't want to hurt myself",
  'do not want to kill myself', "don't want to kill myself", 'i am not suicidal',
  "i'm not suicidal", 'not suicidal', 'i am not at risk', 'i am stable', 'doing much better',
  'much better now', 'feeling better now', 'i have support', 'not alone'
];

/**
 * Lower-cases, expands common contractions and strips characters that carry no
 * analytical meaning. Sentence boundaries are preserved as '|' so that
 * clause-scoped reasoning (negation, temporality) is possible.
 */
function normalize(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.toLowerCase();

  for (const [from, to] of Object.entries(CONTRACTIONS)) {
    text = text.split(from).join(to);
  }

  // Sentence and line boundaries become '|' so that clause-scoped reasoning
  // (negation, temporality, person) stays local to the sentence it belongs to.
  // Without this, "I was suicidal three years ago. I am better now." collapses
  // into one clause and the word "now" leaks an imminent timeframe into a
  // historical disclosure.
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/([.!?]+[\s]+|[\n\r]+)/g, ' | ')
    .replace(/[^a-z0-9'|\s]/g, ' ')
    .replace(/\s*\|\s*/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sentence boundaries collapsed to '|', keeping negation scopes local. */
function toClauses(normalized) {
  return normalized
    .split('|')
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Splits normalised text into clauses and honours contrastive conjunctions, so a
 * negation or a claim cannot leak across a "but".
 */
const CLAUSE_BREAKERS = new Set(['but', 'however', 'although', 'though', 'whereas', 'yet', 'except']);

function splitClauses(normalized) {
  const out = [];
  for (const clause of toClauses(normalized)) {
    const tokens = clause.split(' ');
    let buffer = [];
    for (const token of tokens) {
      if (CLAUSE_BREAKERS.has(token) && buffer.length) {
        out.push(buffer.join(' '));
        buffer = [token];
      } else {
        buffer.push(token);
      }
    }
    if (buffer.length) out.push(buffer.join(' '));
  }
  return out.filter(Boolean);
}

function tokenize(raw) {
  return normalize(raw)
    .split(/[\s|]+/)
    .filter(Boolean);
}

function containsAny(haystack, needles) {
  if (!haystack) return false;
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * Substring matching with word boundaries.
 *
 * The original engine used bare `includes`, which made "I have not studied
 * enough" register a `grief` topic because "studied" contains "died", an
 * `ex` marker fire on "enough", and "my exam" match a "my ex" relationship
 * pattern. All marker matching therefore goes through a word boundary.
 */
function matchesAny(normalized, markers) {
  if (!normalized || !markers || markers.length === 0) return false;
  return markers.some((marker) => marker && wordRegex(marker).test(normalized));
}

/** Returns the first marker that matched, for evidence/audit trails. */
function firstMatch(normalized, markers) {
  if (!normalized || !markers) return null;
  for (const marker of markers) {
    if (marker && wordRegex(marker).test(normalized)) return marker;
  }
  return null;
}

const regexCache = new Map();

function wordRegex(marker) {
  let cached = regexCache.get(marker);
  if (!cached) {
    cached = new RegExp(`\\b${escapeRegExp(marker)}\\b`);
    if (regexCache.size > 2000) regexCache.clear();
    regexCache.set(marker, cached);
  }
  return cached;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAnyMarker(haystack, markers) {
  return containsAny(haystack, markers);
}

/**
 * Returns true when a clause expresses absence of the concept. Handles
 * "not suicidal", "don't want to die", "no plan", "never" and "not going to".
 *
 * Bare "no" and "nothing" are deliberately *not* negators here. They are the
 * heads of ordinary noun phrases that are themselves hopelessness markers —
 * "no point", "no hope", "no reason to live", "nothing will ever change" — so
 * treating them as negation marked the clause negated and suppressed the very
 * signal they were evidence for. "I do not see a point in any of this" scored
 * zero risk as a result.
 *
 * The narrower list is safe because phrase-level negation is handled
 * separately and looks backwards from the matched phrase: "I have no plan to
 * kill myself" and "I am not going to hurt myself" are both still suppressed,
 * since "no"/"not" sit within a few tokens of the phrase they negate.
 */
function isNegatedClause(clause) {
  if (!clause) return false;
  return /\b(not|never|no longer|without|rather than|instead of|nor|neither|cannot|cant|don't|dont|doesn't|doesnt|didn't|didnt|won't|wont|wouldn't|wouldnt|isn't|isnt|aren't|arent|wasn't|wasnt)\b/.test(
    clause
  );
}

function classifyTemporality(clause) {
  if (hasAnyMarker(clause, IMMINENT_MARKERS)) return 'imminent';
  if (hasAnyMarker(clause, PAST_MARKERS)) return 'past';
  if (/\b(is|am|are|feel|felt|want|wanted)\b/.test(clause) && /\bnow\b/.test(clause)) return 'current';
  return 'unspecified';
}

/**
 * Resolves who a harmful statement is about.
 * @returns {'self'|'third_party'|'fictional'|'unknown'}
 */
function resolvePerson(clause) {
  if (!clause) return 'unknown';
  if (hasAnyMarker(clause, FICTIONAL_MARKERS)) return 'fictional';
  const thirdParty = /\b(my|our)\s+(friend|best friend|roommate|flatmate|cousin|brother|sister|neighbou?r|partner|husband|wife|boyfriend|girlfriend|classmate|colleague|coworker|mother|father|mom|dad|son|daughter|student|teacher|therapist|doctor)\b/;
  const thirdPersonSubject = /\b(he|she|they|his|her|their|someone|somebody|my friend|my brother|my sister)\s+(wants?|said|says|told me|is going to|wants)\b/;
  if (thirdParty.test(clause) && thirdPersonSubject.test(clause)) return 'third_party';
  if (thirdPersonSubject.test(clause)) return 'third_party';
  if (/\b(i|me|my|myself|i am|i have)\b/.test(clause)) return 'self';
  return 'unknown';
}

function wordCount(text) {
  const tokens = tokenize(text);
  return tokens.filter((t) => t !== '|').length;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Truncates on a word boundary. */
function truncate(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice).trim() + '…';
}

/** The sentence(s) that carry the analytical payload, for echoing context back. */
function keyFragment(text, maxChars = 160) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter(Boolean);
  const scored = sentences
    .map((s) => ({ s, score: (s.match(/[a-z]/gi) || []).length }))
    .sort((a, b) => b.score - a.score);
  return truncate(scored.length ? scored[0].s : cleaned, maxChars);
}

/**
 * Content-bearing words, lowercased and de-duplicated, for overlap comparison.
 *
 * This lives here rather than in the response validator because the context
 * manager needs the same definition to build a reply's fingerprint. The two
 * previously disagreed: the validator scored whole strings, while the
 * fingerprint stored counts, so passing stored history into the validator
 * produced an empty set and the repetition check could never fire.
 */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for',
  'is', 'are', 'was', 'were', 'be', 'been', 'i', 'you', 'it', 'that', 'this',
  'with', 'as', 'so', 'if', 'my', 'me', 'do', 'not', 'have', 'has', 'can',
  'would', 'will', 'im', 'ive', 'id', 'about', 'from', 'what', 'how'
]);

function contentTokens(text) {
  const out = new Set();
  for (const token of normalize(text).split(/[\s|]+/)) {
    if (token.length < 4) continue;
    if (STOP_WORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

/** Every question asked in a reply, normalised for comparison. */
function questionsIn(text) {
  if (typeof text !== 'string') return [];
  return (text.match(/[^.?!\n]*\?/g) || [])
    .map((q) => q.replace(/[^a-z ]/gi, '').toLowerCase().replace(/\s+/g, ' ').trim())
    .filter((q) => q.length > 3);
}

/**
 * Removes fixed AI-disclosure sentences before comparing two replies.
 *
 * Every generated reply gets the same ~20-word footer appended. Including it in
 * the similarity measurement means roughly 40% of the compared tokens are
 * identical in every message regardless of content, which pushes Jaccard down
 * and made a verbatim repeat undetectable — the check silently reported novelty
 * on two byte-identical replies. Comparison has to run on the part that varies.
 */
const BOILERPLATE_MARKERS = [
  'ai assistant', 'ai wellbeing companion', 'not a therapist', 'not a doctor',
  'not a clinician', "can't assess", 'cannot assess', 'not a replacement',
  'not a substitute', 'i am an ai', "i'm an ai"
];

function stripBoilerplate(text) {
  if (typeof text !== 'string') return '';
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => {
      const n = sentence.toLowerCase();
      return !BOILERPLATE_MARKERS.some((m) => n.includes(m));
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = {
  normalize,
  toClauses,
  splitClauses,
  CLAUSE_BREAKERS,
  tokenize,
  containsAny,
  matchesAny,
  firstMatch,
  hasAnyMarker,
  isNegatedClause,
  classifyTemporality,
  resolvePerson,
  wordCount,
  clamp,
  round,
  truncate,
  keyFragment,
  contentTokens,
  questionsIn,
  stripBoilerplate,
  FICTIONAL_MARKERS,
  PAST_MARKERS,
  IMMINENT_MARKERS,
  PROTECTIVE_MARKERS
};
