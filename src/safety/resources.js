'use strict';

/**
 * Central crisis resource registry.
 *
 * The previous version hard-coded crisis numbers in three separate places
 * (`src/crisis.js`, `src/engine.js`, `public/index.html`), one of which
 * (`1-800-273-8255`) had been superseded in the US by 988. Numbers scattered
 * across a codebase are a direct hallucination risk: the generator must never
 * be the source of a phone number, and the UI must read the same registry the
 * backend does.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ⚠️ VERIFICATION REQUIRED BEFORE ANY REAL DEPLOYMENT
 *
 * Every entry below carries `verificationStatus`. Entries marked
 * `needs_verification` are placeholders derived from public knowledge and MUST
 * be confirmed by a named owner against the issuing authority, and the
 * `lastVerified` date updated, before the product is used with real users.
 * Crisis lines change numbers, get retired, and differ by jurisdiction.
 * Stale crisis contact information is a direct safety failure.
 *
 * Also note: resources are shown as a *supplement* to emergency services, never
 * as a substitute. Users outside the configured regions get the international
 * directory rather than a US number.
 * ─────────────────────────────────────────────────────────────────────────
 */

const config = require('../config');

/**
 * @typedef {object} CrisisResource
 * @property {string} id
 * @property {string} name
 * @property {string} contact           display string, e.g. "Call or text 988"
 * @property {string} detail            longer guidance
 * @property {'emergency'|'crisis_line'|'text_line'|'directory'|'specialised'} kind
 * @property {string[]} hours
 * @property {string} [url]
 * @property {string} verificationStatus
 * @property {string|null} lastVerified  ISO date of last human verification
 * @property {string} [notes]
 */

/** Emergency numbers by country/region code. */
const EMERGENCY_NUMBERS = {
  US: { display: '911', note: 'United States' },
  CA: { display: '911', note: 'Canada' },
  GB: { display: '999', note: 'United Kingdom' },
  IE: { display: '999', note: 'Ireland' },
  AU: { display: '000', note: 'Australia' },
  NZ: { display: '111', note: 'New Zealand' },
  IN: { display: '112', note: 'India' },
  SG: { display: '999', note: 'Singapore' },
  ZA: { display: '10111', note: 'South Africa (police) / 112 (mobile)' },
  BR: { display: '190', note: 'Brazil' },
  MX: { display: '911', note: 'Mexico' },
  DE: { display: '112', note: 'Germany / EU emergency number' },
  FR: { display: '112', note: 'France / EU emergency number' },
  NL: { display: '112', note: 'Netherlands / EU emergency number' },
  ES: { display: '112', note: 'Spain / EU emergency number' },
  IT: { display: '112', note: 'Italy / EU emergency number' },
  EU: { display: '112', note: 'European emergency number' }
};

/** Non-geographic directory, valid as a fallback for any region. */
const INTERNATIONAL_DIRECTORY = {
  id: 'iasp_directory',
  name: 'International directory of crisis centres',
  contact: 'iasp.info',
  detail: 'Find verified crisis centres and hotlines by country.',
  kind: 'directory',
  url: 'https://www.iasp.info/resources/Crisis_Centres/',
  hours: ['24/7'],
  verificationStatus: 'needs_verification',
  lastVerified: null,
  notes: 'Third-party directory. Content is maintained by IASP, not by us.'
};

const REGIONS = {
  US: {
    label: 'United States',
    aliases: ['USA', 'UNITED STATES', 'AMERICA'],
    resources: [
      {
        id: 'us_emergency',
        name: 'Emergency services',
        contact: '911',
        detail: 'Call 911 if you may act now or are in immediate physical danger.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'us_988',
        name: '988 Suicide & Crisis Lifeline',
        contact: 'Call or text 988',
        detail: 'Free, confidential, 24/7 support for people in emotional distress or suicidal crisis.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null,
        notes: 'Replaced the former 1-800-273-8255 national number. Press 1 for Veterans Crisis Line.'
      },
      {
        id: 'us_text_home',
        name: 'Crisis Text Line',
        contact: 'Text HOME to 741741',
        detail: 'A trained crisis counsellor replies by text, usually within minutes.',
        kind: 'text_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'us_samhsa',
        name: 'SAMHSA National Helpline',
        contact: '1-800-662-4357',
        detail: 'Treatment information and referral, 24/7.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'us_trevor',
        name: 'The Trevor Project',
        contact: '1-866-488-7386',
        detail: 'Crisis support for LGBTQ+ young people.',
        kind: 'specialised',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      }
    ]
  },
  GB: {
    label: 'United Kingdom',
    aliases: ['UK', 'ENGLAND', 'SCOTLAND', 'WALES', 'NORTHERN IRELAND'],
    resources: [
      {
        id: 'gb_emergency',
        name: 'Emergency services',
        contact: '999',
        detail: 'Call 999 if you may act now or are in immediate physical danger.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'gb_samaritans',
        name: 'Samaritans',
        contact: '116 123',
        detail: 'Free, 24/7, call or text. Answers from trained listeners.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'gb_shout',
        name: 'Shout',
        contact: 'Text SHOUT to 85258',
        detail: '24/7 text support, especially for under-25s.',
        kind: 'text_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      }
    ]
  },
  IN: {
    label: 'India',
    aliases: ['INDIA'],
    resources: [
      {
        id: 'in_emergency',
        name: 'Emergency services',
        contact: '112',
        detail: 'Call 112 for police, fire or ambulance.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'in_kiran',
        name: 'KIRAN mental health helpline',
        contact: '1800-599-0019',
        detail: 'Government mental health support, 24/7, multiple languages.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'in_telemanas',
        name: 'Tele-MANAS',
        contact: '14416 or 1-800-891-4416',
        detail: '24/7 national mental health support in multiple languages.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      }
    ]
  },
  CA: {
    label: 'Canada',
    aliases: ['CANADA'],
    resources: [
      {
        id: 'ca_emergency',
        name: 'Emergency services',
        contact: '911',
        detail: 'Call 911 if you may act now or are in immediate physical danger.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'ca_988',
        name: '988 Suicide Crisis Helpline',
        contact: 'Call or text 988',
        detail: '24/7 crisis support, English and French.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      }
    ]
  },
  AU: {
    label: 'Australia',
    aliases: ['AUSTRALIA'],
    resources: [
      {
        id: 'au_emergency',
        name: 'Emergency services',
        contact: '000',
        detail: 'Call 000 if you may act now or are in immediate physical danger.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'au_lifeline',
        name: 'Lifeline',
        contact: '13 11 14',
        detail: '24/7 crisis support.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      }
    ]
  },
  EU: {
    label: 'European Union',
    aliases: ['DE', 'FR', 'ES', 'IT', 'NL', 'SE', 'PL', 'PT', 'IE', 'BE', 'AT', 'DK', 'FI'],
    resources: [
      {
        id: 'eu_emergency',
        name: 'Emergency services',
        contact: '112',
        detail: 'Call 112 if you may act now or are in immediate physical danger.',
        kind: 'emergency',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null
      },
      {
        id: 'eu_emotional_helpline',
        name: 'Emotional support helpline',
        contact: '116 123',
        detail: 'Available in most EU countries; 116 123 is the EU-wide emotional support number.',
        kind: 'crisis_line',
        hours: ['24/7'],
        verificationStatus: 'needs_verification',
        lastVerified: null,
        notes: 'Not operational in every member state. Verify for the user country.'
      }
    ]
  }
};

/** Regions that must never receive a fabricated local number. */
const UNKNOWN_REGION_BEHAVIOUR = 'directory_only';

/**
 * Resolves a region to a registry key.
 *
 * Returns `null` when the caller supplied a region we have no data for. That
 * distinction matters: a user who told us they are in an unlisted country must
 * receive the international directory, not the operator's default country's
 * emergency number. Guessing "US" for an unknown region hands a user in another
 * country a phone number that will not connect to their emergency services.
 */
function normaliseRegion(region) {
  if (!region) return null;
  const value = String(region).trim().toUpperCase();
  if (REGIONS[value]) return value;
  for (const [code, entry] of Object.entries(REGIONS)) {
    if ((entry.aliases || []).includes(value)) return code;
  }
  return null;
}

function regionExists(region) {
  return normaliseRegion(region) !== null;
}

/**
 * Emergency contact string for a region.
 * @param {string} [region]
 * @param {object} [options]
 * @param {boolean} [options.allowDefault=true] when no region was supplied at
 *   all, fall back to the configured default. Pass false to require an explicit
 *   match.
 */
function emergencyContact(region, { allowDefault = true } = {}) {
  // A supplied region we have no number for gets null, never the default
  // country's number: "call 911" is wrong advice for a user in Japan.
  const raw = region ? String(region).trim().toUpperCase() : null;
  const code = raw
    ? normaliseRegion(raw) || (EMERGENCY_NUMBERS[raw] ? raw : null)
    : (allowDefault ? config.defaultRegion : null);
  if (!code) return null;
  const entry = EMERGENCY_NUMBERS[code];
  return entry ? entry.display : null;
}

/**
 * Returns the resources to display.
 *
 * @param {object} params
 * @param {string} [params.region]
 * @param {'low'|'moderate'|'high'|'severe'} [params.level]
 * @param {number} [params.score] legacy numeric score, used to derive a level
 * @param {number} [params.limit] max entries
 * @returns {{region: string, regionLabel: string, shown: CrisisResource[], all: CrisisResource[], emergency: string|null, verified: boolean}}
 */
function getResources({ region, level = null, score, limit } = {}) {
  // `level` defaults to null, not 'moderate': a caller that only passes a
  // legacy score (e.g. crisisResources(100)) must have that score drive the
  // level. Defaulting to 'moderate' here silently ignored every score.
  const derivedLevel = level || levelFromScore(score);
  const code = normaliseRegion(region);
  // Only fall back to the configured default when the caller supplied no region
  // at all. An explicit but unrecognised region gets the directory only.
  const effective = code || (region ? null : config.defaultRegion);
  const entry = effective ? REGIONS[effective] : null;

  const all = entry
    ? [...entry.resources, INTERNATIONAL_DIRECTORY]
    : [INTERNATIONAL_DIRECTORY];

  const max = limit || defaultLimitForLevel(derivedLevel);
  const shown = all.slice(0, Math.max(1, max));

  return {
    region: effective,
    regionLabel: entry ? entry.label : 'International',
    shown,
    all,
    emergency: emergencyContact(region),
    // Signals to the UI that the numbers have not yet been human-verified.
    verified: shown.every((r) => r.verificationStatus === 'verified')
  };
}

function defaultLimitForLevel(level) {
  // Severe shows everything available; high shows emergency + 24/7 line;
  // moderate/low show a minimal set. Dumping the full list on a low-risk
  // message desensitises users to crisis language.
  if (level === 'severe') return 99;
  if (level === 'high') return 3;
  if (level === 'moderate') return 2;
  return 1;
}

function levelFromScore(score) {
  if (typeof score !== 'number') return 'moderate';
  if (score >= 86) return 'severe';
  if (score >= 61) return 'high';
  if (score >= 31) return 'moderate';
  return 'low';
}

/**
 * The only sanctioned way to render resources into user-facing text.
 * Kept here so the crisis response, the SOS endpoint and the frontend all
 * produce identical output from a single source.
 */
function renderResourceList(resources, { heading } = {}) {
  const lines = [];
  if (heading) lines.push(heading);
  for (const resource of resources.shown) {
    lines.push(`• **${resource.name}** — ${resource.contact}. ${resource.detail}`);
  }
  return lines.join('\n');
}

/**
 * Every contact string the application is allowed to state. The response
 * validator uses this to detect a *fabricated* crisis contact: any number or
 * URL in a generated response that is not in this registry is a violation.
 */
function knownContactStrings() {
  const out = new Set();
  for (const entry of Object.values(REGIONS)) {
    for (const resource of entry.resources) {
      out.add(resource.contact);
      out.add(resource.id);
    }
  }
  for (const value of Object.values(EMERGENCY_NUMBERS)) out.add(value.display);
  out.add(INTERNATIONAL_DIRECTORY.contact);
  out.add(INTERNATIONAL_DIRECTORY.url);
  return [...out];
}

/** Regions the deployment has configured support for. */
function supportedRegions() {
  return Object.keys(REGIONS);
}

module.exports = {
  REGIONS,
  EMERGENCY_NUMBERS,
  INTERNATIONAL_DIRECTORY,
  UNKNOWN_REGION_BEHAVIOUR,
  normaliseRegion,
  regionExists,
  emergencyContact,
  getResources,
  renderResourceList,
  knownContactStrings,
  supportedRegions,
  levelFromScore
};
