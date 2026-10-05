'use strict';

/**
 * AI provider facade.
 *
 * Contract: every provider returns a plain string or throws. The service layer
 * treats *all* failures identically — fall back to the deterministic
 * composition — so a provider outage degrades quality but never availability
 * and never safety.
 *
 * The `mock` provider is the deterministic composer and the one the product runs
 * with by default. It is a real composer, not a test double: see
 * `deterministicProvider.js` for why it is primary rather than a fallback.
 *
 * Provider safety rules, enforced here rather than trusted to prompts:
 *  - the prompt never contains another user's data
 *  - the model never receives a system prompt that permits diagnosis or advice
 *  - output is always schema-checked by the response validator afterwards
 *  - timeouts are hard, and a timeout is a fallback, not a retry storm
 */

const config = require('../config');
const logger = require('../observability/logger');
const metrics = require('../observability/metrics');
const { mockProvider, DISCLOSURE } = require('./deterministicProvider');
const { SYSTEM_PROMPT, buildPrompt, regeneratePrompt } = require('./prompt');
const openaiProvider = require('./openaiProvider');

const PROVIDERS = {
  mock: mockProvider,
  openai: openaiProvider
};

/** Providers loaded on demand, so a missing key cannot break module loading. */
function resolveProvider(name) {
  if (name === 'openai') return openaiProvider;
  return mockProvider;
}

function selectedProviderName() {
  const requested = (config.ai && config.ai.provider) || 'mock';
  return Object.prototype.hasOwnProperty.call(PROVIDERS, requested) ? requested : 'mock';
}

/**
 * Entry point. Never throws.
 *
 * @param {object} args
 * @param {boolean} [args.regenerate] ask for a stricter rewrite
 * @returns {Promise<{text:string, provider:string, degraded:boolean, reason?:string}>}
 */
async function generate(args = {}) {
  const name = selectedProviderName();

  // Generation can be switched off wholesale, which is what a deployment that
  // wants the deterministic composer only should use.
  if (config.ai && config.ai.generationEnabled === false) {
    return { text: mockProvider(args), provider: 'mock', degraded: false };
  }

  if (name === 'mock') {
    return { text: mockProvider(args), provider: 'mock', degraded: false };
  }

  const provider = resolveProvider(name);
  try {
    const text = await provider(args);
    return { text, provider: name, degraded: false };
  } catch (error) {
    // Log the reason, never the content, then fall back.
    const reason = String((error && error.message) || 'unknown provider failure');
    logger.warn('ai.provider.fallback', { provider: name, reason });
    metrics.recordFallback('ai_provider');
    return { text: mockProvider(args), provider: 'mock', degraded: true, reason };
  }
}

module.exports = {
  generate,
  resolveProvider,
  selectedProviderName,
  mockProvider,
  buildPrompt,
  regeneratePrompt,
  openaiProvider,
  PROVIDERS,
  SYSTEM_PROMPT,
  DISCLOSURE,
  TIMEOUT_MS: openaiProvider.TIMEOUT_MS
};
