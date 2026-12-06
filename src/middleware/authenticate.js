'use strict';

/**
 * Authentication middleware.
 *
 * Two credentials are accepted:
 *
 *   * `mindora_sid`, an HttpOnly SameSite=Strict cookie set at login. Preferred:
 *     it is unreachable from JavaScript, so an XSS bug cannot exfiltrate it.
 *   * `Authorization: Bearer <token>`, the legacy path the current frontend
 *     uses, kept working behind `ALLOWED_BEARER_TOKENS` so the client can migrate
 *     without a coordinated release. A token in localStorage is readable by any
 *     injected script, which is why it is the fallback and not the default.
 *
 * The middleware never fails on its own: `optionalAuth` only populates `req.user`
 * when a valid credential is present, and `requireAuth` is what returns 401.
 */

const config = require('../config');
const { parseCookies, clearCookie } = require('./cookies');
const logger = require('../observability/logger');

function extractToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[config.security.cookieName];
  if (cookieToken) return { token: cookieToken, via: 'cookie' };

  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    if (!config.security.allowBearerTokens) return { token: null, via: null, rejected: 'bearer_disabled' };
    const token = header.slice('Bearer '.length).trim();
    if (token) return { token, via: 'bearer' };
  }

  return { token: null, via: null };
}

/**
 * @param {object} deps
 * @param {{resolveSession: Function}} deps.authService
 */
function createAuthentication({ authService }) {
  function load(req, res, next) {
    const { token, via, rejected } = extractToken(req);
    if (rejected) {
      // Not an error worth a stack trace: a client still on the legacy header
      // after bearer support is switched off.
      logger.debug('auth.bearer_disabled', { path: req.path });
    }
    if (!token) {
      req.user = null;
      req.session = null;
      return next();
    }

    const resolved = authService.resolveSession(token);
    if (!resolved) {
      req.user = null;
      req.session = null;
      // An expired session must not be silently treated as anonymous on a route
      // that requires one; `requireAuth` handles that. Here the cookie is cleared
      // so a browser stops presenting a dead credential.
      if (via === 'cookie') clearCookie(res, config.security.cookieName, { path: '/' });
      return next();
    }

    req.token = token;
    req.via = via;
    req.user = { username: resolved.username };
    req.session = resolved.session;
    return next();
  }

  function requireAuth(req, res, next) {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  }

  return { load, requireAuth };
}

module.exports = { createAuthentication, extractToken };