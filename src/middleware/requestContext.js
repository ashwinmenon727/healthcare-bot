'use strict';

/**
 * Per-request identity and timing.
 *
 * Two jobs: give every request an id so a log line can be tied to a request a user
 * can quote, and record how long each request took. Neither the id nor the log
 * line contains anything from the request body.
 */

const crypto = require('crypto');
const logger = require('../observability/logger');
const metrics = require('../observability/metrics');

function requestContext(req, res, next) {
  // Honour an upstream id when a proxy sets one, so ids survive a hop.
  const incoming = req.headers['x-request-id'];
  req.requestId =
    typeof incoming === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incoming)
      ? incoming
      : crypto.randomBytes(8).toString('hex');
  res.setHeader('X-Request-Id', req.requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    metrics.recordApiLatency(durationMs, `http.${req.route ? req.route.path : req.path}`);
    logger.info('http.request', {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: durationMs
    });
  });

  next();
}

module.exports = requestContext;