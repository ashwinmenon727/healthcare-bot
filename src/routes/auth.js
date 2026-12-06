'use strict';

/**
 * Authentication routes: /api/auth/*
 *
 * Response shapes are unchanged from the previous implementation, because
 * `public/app.js` reads `success`, `message`, `token` and `user` from these
 * responses. What changed is everything behind them: hashing cost, lockout,
 * timing, audit, and a cookie that a browser attaches automatically so the client
 * no longer has to hold the token in localStorage.
 */

const express = require('express');
const config = require('../config');
const v = require('../middleware/validation');
const { appendCookie, clearCookie, serialiseCookie, sessionCookieOptions } = require('../middleware/cookies');
const { ACTIONS } = require('../observability/audit');
const logger = require('../observability/logger');

function createAuthRouter({ authService, requireAuth, limiters }) {
  const router = express.Router();

  const cookieOptions = sessionCookieOptions({
    secure: config.security.cookieSecure,
    ttlMs: config.security.sessionTtlMs
  });

  /** Answers a service result, preserving whatever status it chose. */
  function send(res, result) {
    res.status(result.status).json(result.body);
  }

  router.post('/register', limiters.register, async (req, res, next) => {
    try {
      const check = v.validate(req.body, {
        username: (value) => v.string(value, { label: 'username', max: config.limits.usernameMax }),
        password: (value) => v.string(value, { label: 'password', trim: false })
      });
      if (!check.ok) {
        return res.status(400).json({ success: false, message: check.message });
      }

      const result = await authService.register({
        username: check.value.username,
        password: check.value.password,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
      if (result.status === 500) return next(new Error(result.body.message));
      return send(res, result);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/login', limiters.auth, async (req, res, next) => {
    try {
      const check = v.validate(req.body, {
        username: (value) => v.string(value, { label: 'username', max: config.limits.usernameMax }),
        password: (value) => v.string(value, { label: 'password', trim: false })
      });
      if (!check.ok) {
        // Deliberately the same wording as a credential failure: this endpoint
        // must not become an account-existence oracle.
        return res.status(401).json({ success: false, message: 'Invalid username or password.' });
      }

      const result = await authService.login({
        username: check.value.username,
        password: check.value.password,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });

      if (result.ok) {
        appendCookie(
          res,
          serialiseCookie(config.security.cookieName, result.token, cookieOptions)
        );
      }
      return send(res, result);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/logout', (req, res, next) => {
    Promise.resolve()
      .then(() => {
        if (req.token) authService.logout({ token: req.token });
        clearCookie(res, config.security.cookieName, { path: '/', secure: config.security.cookieSecure });
        res.json({ success: true, message: 'Logged out.' });
      })
      .catch(next);
  });

  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      const user = await authService.currentUser(req.user.username);
      if (!user) return res.status(401).json({ error: 'Session no longer valid' });
      return res.json({ success: true, user });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/preferences', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const check = v.plainObject(req.body ? req.body.preferences : undefined, {
        label: 'preferences',
        required: true
      });
      if (!check.ok) return res.status(400).json({ success: false, message: check.message });
      const result = await authService.updatePreferences(req.user.username, check.value);
      return send(res, result);
    } catch (error) {
      return next(error);
    }
  });

  /** Sign-out-everywhere, for a user who suspects the token leaked. */
  router.post('/logout-all', requireAuth, async (req, res, next) => {
    try {
      const { sessionStore } = req.app.locals;
      const removed = sessionStore.destroyForUser(req.user.username);
      await req.app.locals.audit.record({
        action: ACTIONS.LOGOUT,
        actor: req.user.username,
        target: 'all',
        ip: req.ip
      });
      clearCookie(res, config.security.cookieName, { path: '/', secure: config.security.cookieSecure });
      logger.info('auth.logout_all', { sessions: removed });
      res.json({ success: true, message: 'Signed out everywhere.', sessions: removed });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createAuthRouter };