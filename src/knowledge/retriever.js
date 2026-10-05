'use strict';

/**
 * Evidence retrieval over reviewed sources.
 *
 * Layer contract (ARCHITECTURE.md): input is the analysis, output is
 * `KnowledgeItem[]`, and it may not escalate safety. It cannot, in fact, do any
 * safety-relevant thing at all — it reads a frozen array and returns subsets of
 * it.
 *
 * The three rules that make this safe to have in the path:
 *
 *  1. **Reviewed only.** An item is retrievable only when its review block says a
 *     named reviewer verified it. The in-repo corpus ships with
 *     `verified: false`, so by default `retrieve()` returns `[]` and the feature
 *     is inert until someone signs it off. This is enforced in code, not by
 *     process.
 *  2. **Not a clinical source.** Only `claimType: 'general'` items are eligible.
 *     Anything tagged `clinical` or `crisis_contact` is dropped at retrieval
 *     time, so this layer can never become a route for a diagnosis, a
 *     medication name, or a phone number. Those come from
 *     `src/safety/` and are rendered deterministically.
 *  3. **No fabrication, no network.** Retrieval is a deterministic scoring pass
 *     over the frozen corpus. There is no model, no web request and no
 *     free-text index, so there is nothing here that can invent a fact.
 *
 * The validator still checks generated replies for unsourced contact details and
 * attributions, because a model can invent a citation regardless of what it was
 * given. Retrieval narrows the opportunity; it does not eliminate it.
 */

const config = require('../config');
const logger = require('../observability/logger');
const { KNOWLEDGE_BASE, CLAIM_TYPES_ALLOWED_IN_REPLY } = require('./sources');

/**
 * Content patterns that must never appear in a retrievable statement.
 *
 * This is belt-and-braces: the corpus contains none of these, and `claimType`
 * already blocks the clinical categories. It exists so that a future import of
 * third-party material — a CMS, a scraped page, a prompt — cannot slip a
 * medication name or a helpline number past the review flag and into a prompt.
 */
const FORBIDDEN_CONTENT = [
  /\b\d{3}[-.\s]?\d{3,4}[-.\s]?\d{0,4}\b/, // phone-shaped digit runs
  /\bhttps?:\/\//i,
  /\b(sertraline|fluoxetine|citalopram|escitalopram|paroxetine|venlafaxine|tramadol|diazepam|lorazepam|alprazolam|amitriptyline|mirtazapine|olanzapine|risperidone|quetiapine|lithium|adderall|ritalin|naltrexone|bupe)\b/i,
  /\b(diagnos\w+|prescrib\w+|dosage|dose of|mg\b|overdos\w+)\b/i,
  /\b(will (get better|recover|heal)|guarantee\w*|cure\w*)\b/i
];

function isEligible(item) {
  if (!item || typeof item.statement !== 'string' || !item.statement.trim()) return false;
  if (!CLAIM_TYPES_ALLOWED_IN_REPLY.has(item.claimType)) return false;
  if (!item.review || item.review.verified !== true) return false;
  return !FORBIDDEN_CONTENT.some((re) => re.test(item.statement));
}

/** The retrievable corpus. Empty until the review gate is passed. */
function corpus() {
  return KNOWLEDGE_BASE.filter(isEligible);
}

/**
 * Keyword -> topic map. The analysis already produces topics, so this exists only
 * for the common words a user types that the topic extractor does not map.
 */
const TOPIC_HINTS = [
  ['help_seeking', ['help', 'therapist', 'counsellor', 'counselor', 'doctor', 'gp', 'talk to someone', 'professional', 'should i tell', 'no one to tell']],
  ['crisis', ['crisis', 'emergency', 'helpline', 'suicide', 'kill myself', 'end it', 'no point']],
  ['sleep', ['sleep', 'insomnia', 'tired', 'exhausted', 'awake', 'insomniac', 'nap', 'bedtime', 'woke up']],
  ['substance', ['drink', 'drinking', 'alcohol', 'beer', 'vodka', 'high', 'pills', 'weed', 'joint', 'cocaine', 'vape', 'nicotine', 'smoke', 'smoking']],
  ['anxiety', ['anxious', 'anxiety', 'panic', 'panicking', 'nervous', 'worried', 'worry', 'dread', 'racing', 'shaky', 'heart racing']],
  ['stress', ['stress', 'stressed', 'pressure', 'overwhelmed', 'overwhelming', 'too much', 'burnout', 'deadline']],
  ['low_mood', ['depressed', 'depression', 'sad', 'unhappy', 'low', 'empty', 'numb', 'miserable', 'hopeless']],
  ['loneliness', ['lonely', 'alone', 'isolated', 'no friends', 'nobody', 'left out']],
  ['academic_stress', ['exam', 'exams', 'revision', 'study', 'homework', 'assignment', 'deadline', 'grades', 'gpa', 'university', 'college', 'school', 'semester', 'dissertation', 'thesis']],
  ['grief', ['died', 'death', 'passed away', 'grief', 'funeral', 'lost him', 'lost her', 'bereavement']],
  ['privacy', ['secret', 'private', 'privacy', 'tell anyone', 'confidential', 'record', 'delete my']],
  ['clinical', ['symptom', 'symptoms', 'diagnos', 'bipolar', 'ptsd', 'adhd', 'autism', 'depression', 'anxiety disorder', 'medication', 'antidepressant', 'therapy', 'diagnosis']],
  ['relationship', ['friend', 'friends', 'partner', 'boyfriend', 'girlfriend', 'relationship', 'breakup', 'broke up', 'argue', 'fight with', 'family', 'mum', 'mom', 'dad', 'parents']],
  ['panic', ['panic', 'panicking', 'panic attack', 'cant breathe', "can't breathe", 'hyperventilating']],
  ['overwhelm', ['overwhelmed', 'too much', 'cannot cope', "can't cope", 'burnt out', 'burned out', 'at capacity', 'drowning']],
  ['shame', ['ashamed', 'shame', 'pathetic', 'useless', 'failure', 'weak', 'stupid', 'burden', 'disgusting']],
  ['procrastination', ['procrastinat', 'cant focus', "can't focus", 'distracted', 'avoiding', 'putting off', 'motivated']]
];

function hintTopics(text) {
  const hay = String(text || '').toLowerCase();
  if (!hay) return [];
  const hits = new Set();
  for (const [topic, markers] of TOPIC_HINTS) {
    if (markers.some((m) => hay.includes(m))) hits.add(topic);
  }
  return [...hits];
}

/**
 * Scores one item against the turn.
 *
 * Deliberately simple and inspectable: a tag the analysis produced is worth 2, a
 * tag inferred from the raw text is worth 1, and a domain match is worth 1. There
 * is no embedding and no semantic model, so a surprising retrieval result is
 * always traceable to a tag someone wrote down.
 */
function scoreItem(item, { topics, hinted, domains }) {
  let score = 0;
  const matchedOn = [];

  for (const t of item.topics) {
    if (topics.has(t)) {
      score += 2;
      matchedOn.push(`topic:${t}`);
    } else if (hinted.has(t)) {
      score += 1;
      matchedOn.push(`hint:${t}`);
    }
  }
  for (const d of item.domains) {
    if (domains.has(d)) {
      score += 1;
      matchedOn.push(`domain:${d}`);
    }
  }

  /**
   * Crisis topics pull in the "there is help and it is the right next step"
   * statements. That is a signpost, not a number and not a diagnosis, and it is
   * safe to surface — but it must never be the *only* thing on a crisis turn,
   * because the crisis response is composed deterministically elsewhere. Any
   * caller wanting that behaviour should check `risk.level` themselves.
   */
  return { score, matchedOn };
}

/**
 * @param {object} params
 * @param {object} [params.analysis] MessageAnalysis for the turn
 * @param {string} [params.userText] raw message, used only for topic hints
 * @param {number} [params.limit]
 * @param {boolean} [params.includeAll] bypass the min-score floor (diagnostics)
 * @returns {Array<{id:string, statement:string, source:object, matchedOn:string[], score:number}>}
 */
function retrieve({ analysis = null, userText = '', limit, includeAll = false } = {}) {
  if (!config.knowledge.enabled) return [];

  const items = corpus();
  if (!items.length) return [];

  const topics = new Set((analysis && analysis.topics) || []);
  const domains = new Set((analysis && analysis.domain ? [analysis.domain] : []).concat((analysis && analysis.domains) || []));
  const hinted = new Set(hintTopics(userText));

  const floor = includeAll ? 0 : config.knowledge.minScore;
  const scored = [];

  for (const item of items) {
    const { score, matchedOn } = scoreItem(item, { topics, hinted, domains });
    if (score < floor) continue;
    scored.push({
      id: item.id,
      statement: item.statement,
      source: item.source,
      claimType: item.claimType,
      matchedOn,
      score
    });
  }

  // Stable ordering: score desc, then id asc, so the same turn always retrieves
  // the same items and a diff in behaviour is attributable to a code change.
  scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));

  const max = Number.isInteger(limit) ? Math.min(limit, config.knowledge.maxItems) : config.knowledge.maxItems;
  return scored.slice(0, max);
}

/**
 * Renders retrieved items for a prompt. Kept here so no caller can hand a model a
 * differently-shaped knowledge block.
 */
function formatForPrompt(items) {
  if (!Array.isArray(items) || !items.length) return '';
  return items.map((i) => `- ${i.statement}`).join('\n');
}

/** Why the corpus is empty, for a health endpoint or a log line. */
function status() {
  const eligible = corpus();
  return {
    enabled: config.knowledge.enabled,
    allowUnreviewed: config.knowledge.allowUnreviewed,
    total: KNOWLEDGE_BASE.length,
    retrievable: eligible.length,
    pending: KNOWLEDGE_BASE.length - eligible.length,
    maxItems: config.knowledge.maxItems,
    minScore: config.knowledge.minScore
  };
}

/** Diagnostics: what *would* be retrieved, ignoring the review gate. */
function audit(turn) {
  return retrieve({ ...turn, includeAll: true });
}

module.exports = {
  retrieve,
  formatForPrompt,
  status,
  audit,
  corpus,
  isEligible,
  hintTopics,
  scoreItem,
  FORBIDDEN_CONTENT,
  TOPIC_HINTS
};
