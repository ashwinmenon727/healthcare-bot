'use strict';

/**
 * Reviewed background material.
 *
 * What this file is: a small, hand-curated set of statements the assistant is
 * allowed to draw on, each carrying provenance and a named reviewer.
 *
 * What this file is NOT: a clinical knowledge base, and not a place to put
 * anything a user might act on as medical advice. `claimType` is enforced by the
 * retriever — anything tagged `clinical` or `crisis_contact` is refused at
 * retrieval time regardless of review status, because the clinical boundary and
 * the crisis directory are the only layers allowed to produce those, and they
 * produce them deterministically.
 *
 * Locators are top-level publisher domains, not deep links. Deep links to health
 * pages are moved, renamed and 404 constantly, and a 404 on a citation the user
 * is relying on is worse than no citation. The exact document reference is
 * recorded in `locator` as free text and is verified by a named owner before any
 * real deployment (see ARCHITECTURE.md, Known Limitations).
 */

const REVIEWED_BY = 'unassigned — must be named before production deployment';

const SOURCES = [
  {
    id: 'help_is_normal',
    claimType: 'general',
    statement:
      'Asking for help with mental health is common and unremarkable, and it is something people do every day.',
    topics: ['help_seeking', 'shame', 'loneliness'],
    domains: ['general'],
    source: { publisher: 'World Health Organization', document: 'Mental health: strengthening our response', locator: 'who.int' }
  },
  {
    id: 'counselling_exists_on_campus',
    claimType: 'general',
    statement:
      'Most colleges and universities have a counselling or student wellbeing service, and they are normally free to enrolled students. Checking what your own institution offers is usually a matter of one search of its website or student handbook.',
    topics: ['help_seeking', 'academic_stress', 'family'],
    domains: ['general', 'academic'],
    source: { publisher: 'varies by institution', document: 'the student wellbeing service of your own institution', locator: 'institution-specific' }
  },
  {
    id: 'gp_can_refer',
    claimType: 'general',
    statement:
      'A GP or primary care clinician can assess mental health and refer you on to specialist support, and you do not need to have talked to anyone else first.',
    topics: ['help_seeking', 'clinical'],
    domains: ['general', 'clinical'],
    source: { publisher: 'NHS', document: 'Mental health and emotional wellbeing', locator: 'nhs.uk' }
  },
  {
    id: 'crisis_line_exists',
    claimType: 'general',
    statement:
      'Most countries run a free, confidential crisis line staffed by trained people, available outside office hours, and a person on the phone can help you work out what to do next.',
    topics: ['crisis', 'help_seeking'],
    domains: ['general'],
    source: { publisher: 'various national health services', document: 'national crisis line directory', locator: 'region-specific' }
  },
  {
    id: 'urgency_recognised',
    claimType: 'general',
    statement:
      'If you think you might act on thoughts of harming yourself, that is a situation where contacting emergency services or a crisis line immediately is the appropriate step, and it is not an overreaction.',
    topics: ['crisis'],
    domains: ['general'],
    source: { publisher: 'World Health Organization', document: 'Preventing suicide: a resource for media professionals', locator: 'who.int' }
  },
  {
    id: 'regular_schedule_helps',
    claimType: 'general',
    statement:
      'Keeping a fairly consistent sleep and wake time tends to make sleep easier than letting it drift, because the body learns the rhythm rather than being surprised by it.',
    topics: ['sleep', 'academic_stress'],
    domains: ['general'],
    source: { publisher: 'CDC', document: 'About Sleep', locator: 'cdc.gov' }
  },
  {
    id: 'caffeine_late',
    claimType: 'general',
    statement:
      'Caffeine late in the day can stay in the body for many hours and make falling asleep harder, so the last coffee of the day is often worth moving earlier.',
    topics: ['sleep', 'substance'],
    domains: ['general'],
    source: { publisher: 'FDA', document: 'Spilling the Beans: How Much Caffeine is Too Much?', locator: 'fda.gov' }
  },
  {
    id: 'alcohol_disrupts_sleep',
    claimType: 'general',
    statement:
      'Alcohol can make you feel drowsy first and then fragment sleep later in the night, so it often costs more sleep than it appears to.',
    topics: ['sleep', 'substance'],
    domains: ['general'],
    source: { publisher: 'NIAAA', document: 'Alcohol and Sleep', locator: 'niaaa.nih.gov' }
  },
  {
    id: 'stress_response_is_physical',
    claimType: 'general',
    statement:
      'The physical feeling of stress — a racing heart, tight chest, shallow breathing — is a real physiological response, not a sign that something is wrong with you.',
    topics: ['anxiety', 'stress', 'panic'],
    domains: ['general'],
    source: { publisher: 'NHS', document: 'Generalised anxiety disorder and panic attacks', locator: 'nhs.uk' }
  },
  {
    id: 'long_stress_affects_body',
    claimType: 'general',
    statement:
      'Long periods of stress affect sleep, concentration, appetite and mood at the same time, which is why feeling bad often shows up in several areas at once rather than one.',
    topics: ['stress', 'anxiety', 'overwhelm'],
    domains: ['general'],
    source: { publisher: 'NIMH', document: 'Coping with Stress', locator: 'nimh.nih.gov' }
  },
  {
    id: 'tiredness_amplifies',
    claimType: 'general',
    statement:
      'Poor sleep and low mood feed each other: feeling worse makes sleep harder, and bad sleep makes feelings harder to manage. Both are worth treating rather than pushing through.',
    topics: ['sleep', 'low_mood', 'academic_stress'],
    domains: ['general'],
    source: { publisher: 'NIMH', document: 'Depressive Disorder', locator: 'nimh.nih.gov' }
  },
  {
    id: 'workload_beats_duration',
    claimType: 'general',
    statement:
      'Several demanding things scheduled at once tends to feel worse than the same total work spread out, so where the load is concentrated matters as much as how much there is.',
    topics: ['academic_stress', 'overwhelm', 'procrastination'],
    domains: ['academic', 'general'],
    source: { publisher: 'Office for Students', document: 'Student mental health: guidance for providers', locator: 'officeforstudents.org.uk' }
  },
  {
    id: 'connection_is_health',
    claimType: 'general',
    statement:
      'Regular contact with other people is associated with better mental health, and contact does not have to be deep or large in number to count.',
    topics: ['loneliness', 'family', 'relationship'],
    domains: ['general'],
    source: { publisher: 'NIMH', document: 'Social Wellness', locator: 'nimh.nih.gov' }
  },
  {
    id: 'substance_coping_ineffective',
    claimType: 'general',
    statement:
      'Alcohol and drugs can take the edge off in the short term and make low mood, anxiety and sleep worse afterwards, which is a common pattern rather than a personal failing.',
    topics: ['substance', 'addiction', 'low_mood'],
    domains: ['general', 'substance'],
    source: { publisher: 'NIDA', document: 'Drugs, Brains, and Behavior: The Science of Addiction', locator: 'nida.nih.gov' }
  },
  {
    id: 'grief_waves',
    claimType: 'general',
    statement:
      'Grief tends to arrive in waves rather than on a schedule, and it is common for it to feel like it is behind you and then return.',
    topics: ['grief', 'loss', 'low_mood'],
    domains: ['general'],
    source: { publisher: 'Cruse Bereavement Support', document: 'Grief and bereavement information', locator: 'cruse.org.uk' }
  },
  {
    id: 'what_this_tool_is',
    claimType: 'general',
    statement:
      'MINDORA is a general wellbeing tool. It can help you name what is happening and try some techniques, but it does not assess, diagnose, or treat anything.',
    topics: ['help_seeking', 'clinical'],
    domains: ['general'],
    source: { publisher: 'MINDORA', document: 'product scope and limitations', locator: 'in-repo' }
  },
  {
    id: 'privacy_of_chat',
    claimType: 'general',
    statement:
      'What you type here is handled under the privacy notice for this app, and you can ask for a copy of it or delete it. It is not covered by clinical confidentiality, because this is not a clinical service.',
    topics: ['privacy', 'clinical'],
    domains: ['general'],
    source: { publisher: 'MINDORA', document: 'privacy notice', locator: 'in-repo' }
  }
];

/**
 * Frozen form of the corpus, with review metadata attached.
 *
 * The review block is what the retriever gates on. It is set to `pending` here
 * deliberately: the corpus ships unreviewed because no named clinical reviewer
 * has signed it off, and `retriever.retrieve()` will refuse to return anything
 * until `MINDORA_KNOWLEDGE_REVIEWED=true` is set. Silently pretending a
 * developer wrote reviewed content is the failure mode this guard exists to
 * prevent.
 */
const KNOWLEDGE_BASE = Object.freeze(
  SOURCES.map((item) =>
    Object.freeze({
      ...item,
      topics: Object.freeze([...item.topics]),
      domains: Object.freeze([...item.domains]),
      review: Object.freeze({
        status: 'pending',
        reviewer: REVIEWED_BY,
        reviewedOn: null,
        // Set by a named reviewer who has checked the statement against the
        // source document and against the product's clinical boundary.
        verified: false
      })
    })
  )
);

const CLAIM_TYPES_ALLOWED_IN_REPLY = new Set(['general']);

module.exports = { KNOWLEDGE_BASE, SOURCES, REVIEWED_BY, CLAIM_TYPES_ALLOWED_IN_REPLY };
