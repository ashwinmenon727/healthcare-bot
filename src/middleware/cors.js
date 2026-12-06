'use strict';

/**
 * CORS.
 *
 * Default posture is **no CORS at all**: the API is same-origin, so a browser on
 * another origin is not allowed to read any response. `ALLOWED_ORIGINS` opens it
 * deliberately, one origin at a time, and never reflects an arbitrary `Origin`
 * header — reflecting it would let any site read authenticated responses.
 *
 * Credentials are permitted only for a configured origin, which is the one case
 * where a cross-origin read is intended.
 */

const config = require('../config');

function cors(req, res, next) {
  const origin = req.headers.origin;
  const allowed = config.security.allowedOrigins;

  if (!origin || allowed.length === 0) return next();

  if (!allowed.includes(origin)) {
    // No headers, no wildcard: the browser enforces the refusal.
    res.status(403).json({ error: 'Origin not allowed' });
    return;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Requested-With'
  );
  res.setHeader('Access-Control-Max-Age', '600');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

module.exports = cors;