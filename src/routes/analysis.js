'use strict';

/**
 * Analysis, health and metrics routes.
 *
 * These three sit together because they share one property: they are the surfaces
 * a monitor or the demo tooling reads, and none of them discloses user data.
 *
 *   GET /api/analyze     raw sentiment/emotion/risk breakdown of one text
 *   GET /api/health      liveness, plus which optional subsystems are wired
 *   GET /api/metrics     in-process counters and latency histograms
 *
 * `/api/analyze` runs the *legacy-compatible* scoring, kept because `test.js`
 * and the demo UI assert on its shape. It is deliberately not the safety
 * decision: `handleTurn` uses the deterministic detector in `src/safety`, which
 * is a different and stricter computation. A discrepancy between the two is a
 * known limitation of this endpoint, not of the chat path.
 *
 * `/api/metrics` exposes aggregate counts only. Metrics never contain message
 * content, user ids or crisis narrative text, but they still reveal traffic
 * volume, so when `METRICS_TOKEN` is set the endpoint requires it as a bearer
 * token, and in production it is not served at all without one.
 *
 *   GET /api/resources   crisis resources for a two-letter region, read by the
 *                        SOS panel so the UI and the crisis replies share one
 *                        registry
 */

const crypto = require('crypto');
const express = require('express');
const v = require('../middleware/validation');
const metrics = require('../observability/metrics');
const { analyzeSentiment, classifyEmotion, detectEmphasis } = require('../sentiment');
const { calculateRiskScore } = require('../crisis');
const { resourcesFor } = require('../conversation/conversationService');
const config = require('../config');
const { getResources } = require('../safety/resources');

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

function metricsAuthorised(req, { token = config.metrics.token, isProduction = config.isProduction } = {}) {
  if (!token) return !isProduction;
  const header = req.get('authorization') || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  return crypto.timingSafeEqual(sha256(supplied), sha256(token));
}

function createAnalysisRouter({ limiters }) {
  const router = express.Router();

  router.post('/analyze', limiters.analysis, (req, res, next) => {
    try {
      const check = v.validate(req.body, {
        text: (value) => v.string(value, { label: 'text', max: config.limits.messageMaxChars, required: true })
      });
      if (!check.ok) {
        return res.status(400).json({ error: check.message, code: 'invalid_input' });
      }

      const risk = calculateRiskScore(check.value.text);
      return res.json({
        text: check.value.text,
        sentiment: analyzeSentiment(check.value.text),
        emotion: classifyEmotion(check.value.text),
        emphasis: detectEmphasis(check.value.text),
        risk,
        resources: resourcesFor(config.defaultRegion, risk.level)
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * Reports configuration that matters, not just "the process is up". A server
   * answering `ok` with rate limiting off and no CSRF guard is not healthy, and
   * saying so here is what makes that visible before a deployment rather than
   * during an incident.
   */
  router.get('/health', (req, res) => {
    /**
     * Only settings that are unsafe *here* are reported. A development host on
     * plain http is a legitimate configuration, and the unreviewed knowledge
     * corpus is the system working as designed — flagging either as a fault
     * trains everyone to ignore this endpoint, which defeats its purpose.
     * Production is held to the stricter standard.
     */
    const problems = [];
    if (!config.rateLimits.enabled) problems.push('rate limiting disabled');
    if (!config.security.csrfEnabled) problems.push('csrf guard disabled');
    if (config.isProduction && !config.security.cookieSecure) {
      problems.push('session cookie is not secure-only');
    }

    // Reported, but not a fault: the corpus is unreviewed, so retrieval is
    // switched off and no unreviewed text reaches a user.
    const notes = [];
    if (config.knowledge.enabled && !config.knowledge.allowUnreviewed) {
      notes.push('knowledge retrieval disabled: corpus is not signed off');
    }

    res.status(problems.length ? 503 : 200).json({
      status: problems.length ? 'degraded' : 'ok',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      env: config.env,
      db: config.db.driver,
      ai: config.ai.provider,
      problems,
      notes
    });
  });

  router.get('/resources', limiters.analysis, (req, res) => {
    const region = typeof req.query.region === 'string' ? req.query.region.trim() : '';
    if (region && !/^[A-Za-z]{2}$/.test(region)) {
      return res.status(400).json({ error: 'region must be a two-letter country code', code: 'invalid_input' });
    }
    const result = getResources({ region: region || undefined, level: 'severe' });
    return res.json({
      region: result.region,
      regionLabel: result.regionLabel,
      emergency: result.emergency,
      resources: result.all
    });
  });

  router.get('/metrics', limiters.sensitive, (req, res) => {
    if (!config.metrics.enabled || (config.isProduction && !config.metrics.token)) {
      return res.status(404).json({ error: 'Not found', code: 'not_found' });
    }
    if (!metricsAuthorised(req)) {
      return res.status(401).json({ error: 'Unauthorized', code: 'unauthorized' });
    }
    metrics.gauge('process.memory.rss', process.memoryUsage().rss, { unit: 'bytes' });
    return res.json(metrics.snapshot());
  });

  return router;
}

module.exports = { createAnalysisRouter, metricsAuthorised };
