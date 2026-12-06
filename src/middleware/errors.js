'use strict';

/**
 * Error and not-found handling.
 *
 * Two rules:
 *   * a client mistake is a 4xx with a stable machine-readable `code`, and never
 *     an exception that reaches Express's default handler (which answers HTML);
 *   * an unexpected error is a 500 that says nothing about the internals in
 *     production. The detail goes to the log with the request id, so a user can
 *     quote that id and the cause can still be found.
 */

const config = require('../config');
const logger = require('../observability/logger');
const metrics = require('../observability/metrics');

function notFound(req, res, next) {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Not found', code: 'not_found', requestId: req.requestId });
    return;
  }
  next();
}

/**
 * Body-parser errors arrive here: malformed JSON, a payload over the limit, an
 * unsupported content type. Each has a specific status, and answering 500 for any
 * of them would misreport a client error as an outage.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    // Too late to change the status. Cut the connection rather than appending a
    // second body to a reply already in flight.
    res.end();
    return;
  }

  if (err && err.type === 'entity.too.large') {
    metrics.bump('http.payload_too_large');
    res.status(413).json({ error: 'Request body is too large', code: 'payload_too_large' });
    return;
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    metrics.bump('http.bad_json');
    res.status(400).json({ error: 'Request body is not valid JSON', code: 'invalid_json' });
    return;
  }
  if (err && err.type === 'encoding.unsupported') {
    res.status(415).json({ error: 'Unsupported content encoding', code: 'unsupported_encoding' });
    return;
  }

  const status = Number.isInteger(err && err.status) ? err.status : 500;
  if (status >= 500) {
    metrics.recordError('http.5xx');
    logger.error('request.failed', {
      requestId: req.requestId,
      path: req.path,
      method: req.method,
      name: err && err.name,
      reason: err && err.message
    });
    res.status(500).json({
      error: 'Something went wrong handling that request.',
      code: 'internal_error',
      requestId: req.requestId
    });
    return;
  }

  res.status(status).json({
    error: (err && err.message) || 'Request failed',
    code: (err && err.code) || 'request_failed',
    requestId: req.requestId
  });
}

module.exports = { notFound, errorHandler };