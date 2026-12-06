'use strict';

/**
 * Hosted model provider (OpenAI-compatible chat completions).
 *
 * Reached over plain `fetch` so the project needs no SDK dependency, and loaded
 * lazily so that a deployment which never selects it pays nothing for it.
 *
 * Reliability properties this file is responsible for:
 *  - a hard timeout, after which the call is abandoned rather than left hanging
 *  - a bounded retry count with backoff, and no retry on 4xx (a 400 will not fix
 *    itself; retrying it is just load)
 *  - a circuit breaker, so a provider outage stops being paid for on every turn
 *  - *failure is always a fallback, never an error surfaced to the user*
 *
 * Safety properties:
 *  - the system prompt forbids diagnosis, medication advice, and stating any
 *    contact number, so a model cannot become a source of an unverified helpline
 *  - output is returned as untrusted text; the response validator is the only
 *    thing that decides whether a user sees it
 */

const config = require('../config');
const logger = require('../observability/logger');
const metrics = require('../observability/metrics');
const { SYSTEM_PROMPT, buildPrompt } = require('./prompt');

const TIMEOUT_MS = (config.ai && config.ai.timeoutMs) || 8000;
const BACKOFF_BASE_MS = 250;

/**
 * Circuit breaker. Counts consecutive failures and opens after `threshold`, so a
 * provider that is down stops absorbing the request timeout on every single turn.
 */
const breaker = {
  threshold: 5,
  resetAfterMs: 30000,
  failures: 0,
  openedAt: 0,

  get open() {
    if (!this.openedAt) return false;
    if (Date.now() - this.openedAt > this.resetAfterMs) {
      this.openedAt = 0;
      this.failures = 0;
      return false;
    }
    return true;
  },

  recordSuccess() {
    this.failures = 0;
    this.openedAt = 0;
  },

  recordFailure() {
    this.failures += 1;
    if (this.failures >= this.threshold && !this.openedAt) {
      this.openedAt = Date.now();
      logger.warn('ai.circuit_open', { failures: this.failures });
    }
  },

  reset() {
    this.failures = 0;
    this.openedAt = 0;
  }
};

class ProviderError extends Error {
  constructor(message, { retryable = false, status = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
    this.status = status;
  }
}

async function callOnce({ userText, analysis, plan, history, knowledge, temperature, maxTokens, regenerate }) {
  const apiKey = config.ai && config.ai.apiKey;
  if (!apiKey) throw new ProviderError('no API key configured');
  if (typeof fetch !== 'function') throw new ProviderError('global fetch is unavailable on this runtime');

  const rawBase = (config.ai && config.ai.baseUrl) || 'https://api.openai.com/v1';
  const baseUrl = rawBase.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: (config.ai && config.ai.model) || 'gpt-4o-mini',
        temperature: typeof temperature === 'number' ? temperature : 0.7,
        max_tokens: maxTokens || 400,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildPrompt({ userText, analysis, plan, history, knowledge, regenerate }) }
        ]
      })
    });

    if (!response.ok) {
      // 429 and 5xx are worth one more attempt; 4xx are not.
      const retryable = response.status === 429 || response.status >= 500;
      throw new ProviderError(`provider responded ${response.status}`, { retryable, status: response.status });
    }

    const payload = await response.json();
    const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new ProviderError('provider returned an empty completion');
    }
    return content.trim();
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    // An abort is a timeout. A TypeError from fetch is a network fault. Both are
    // retryable once, and both must eventually become a fallback.
    const timedOut = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
    throw new ProviderError(timedOut ? `provider timed out after ${TIMEOUT_MS}ms` : `provider unreachable: ${error && error.message}`, {
      retryable: true
    });
  } finally {
    clearTimeout(timer);
    metrics.recordAiLatency(Date.now() - startedAt, 'openai.chat');
  }
}

/**
 * @param {object} args
 * @returns {Promise<string>} completion text
 * @throws {ProviderError} always; the caller turns this into a fallback
 */
async function openaiProvider(args = {}) {
  if (breaker.open) {
    throw new ProviderError('provider circuit open', { retryable: false });
  }

  const maxAttempts = 1 + Math.max(0, (config.ai && config.ai.maxRetries) || 0);
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const text = await callOnce(args);
      breaker.recordSuccess();
      return text;
    } catch (error) {
      lastError = error;
      metrics.recordAiFailure(error.retryable ? 'retryable' : 'fatal');
      if (!error.retryable || attempt === maxAttempts - 1) break;
      await sleep(BACKOFF_BASE_MS * Math.pow(2, attempt));
    }
  }

  breaker.recordFailure();
  throw lastError || new ProviderError('provider failed');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = openaiProvider;
module.exports.openaiProvider = openaiProvider;
module.exports.callOnce = callOnce;
module.exports.ProviderError = ProviderError;
module.exports.breaker = breaker;
module.exports.TIMEOUT_MS = TIMEOUT_MS;
