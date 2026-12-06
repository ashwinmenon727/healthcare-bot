'use strict';

/**
 * User data routes: /api/mood, /api/journal, /api/user/*
 *
 * Every handler here reads or writes personal data, so each one is authenticated,
 * scoped to the caller's own account, and — where the action is irreversible or
 * discloses everything — audited.
 *
 * `GET /api/user/data` previously returned the record with no audit entry at all,
 * which made routine dashboard loads indistinguishable from a bulk export.
 */

const express = require('express');
const config = require('../config');
const v = require('../middleware/validation');
const { ACTIONS } = require('../observability/audit');

function createUserRouter({ authService, requireAuth, limiters }) {
  const router = express.Router();

  /**
   * `requireAuth` is applied per route rather than with `router.use`.
   *
   * A blanket `router.use(requireAuth)` would authenticate *every* request that
   * reached this router, and because the router is mounted at `/api` it would
   * swallow `/api/chat` too — putting the crisis pathway behind a login wall,
   * which is the one thing that must never happen. Scoping the guard to the
   * paths this router actually owns keeps the two concerns separate.
   */
  router.post('/mood', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const check = v.validate(req.body, {
        value: (value) => v.integer(value, { label: 'Mood value', min: 1, max: 10, required: true }),
        energy: (value) => v.integer(value, { label: 'energy', min: 1, max: 10 }),
        stress: (value) => v.integer(value, { label: 'stress', min: 1, max: 10 }),
        sleepQuality: (value) => v.integer(value, { label: 'sleepQuality', min: 1, max: 10 })
      });
      if (!check.ok) return res.status(400).json({ success: false, message: check.message, error: check.message });

      const result = await authService.saveMood(req.user.username, check.value);
      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/journal', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const check = v.validate(req.body, {
        text: (value) => v.string(value, { label: 'Journal text', max: config.limits.journalMaxChars, required: true }),
        prompt: (value) => v.string(value, { label: 'prompt', max: 200 }),
        mood: (value) => v.integer(value, { label: 'mood', min: 1, max: 10 })
      });
      if (!check.ok) return res.status(400).json({ success: false, message: check.message, error: check.message });

      const result = await authService.saveJournal(req.user.username, check.value);
      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/journal/:id', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const id = v.string(req.params.id, { label: 'id', max: 64, pattern: /^[A-Za-z0-9_-]+$/ });
      if (!id.ok) return res.status(400).json({ success: false, message: id.message, error: id.message });

      const result = await authService.deleteJournal(req.user.username, id.value, { ip: req.ip });
      if (result.status === 404) {
        // A missing entry and someone else's entry are the same answer, so the
        // endpoint cannot be used to test for the existence of another user's id.
        return res.status(404).json({ success: false, message: 'Entry not found.', error: 'Entry not found.' });
      }
      return res.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/user/data', requireAuth, async (req, res, next) => {
    try {
      const data = await authService.getUserData(req.user.username);
      if (!data) return res.status(401).json({ error: 'Session no longer valid' });
      await req.app.locals.audit.record({
        action: ACTIONS.DATA_READ,
        actor: req.user.username,
        ip: req.ip
      });
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  router.get('/user/export', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const data = await authService.exportUserData(req.user.username, { ip: req.ip });
      if (!data) return res.status(401).json({ error: 'Session no longer valid' });
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/user/account', requireAuth, limiters.sensitive, async (req, res, next) => {
    try {
      const { removed, sessions } = await authService.deleteAccount(req.user.username, { ip: req.ip });
      res.json({
        success: true,
        message: 'Account deleted.',
        // Reported so the user can be told exactly what went, rather than being
        // asked to trust the word "deleted".
        removed: { account: removed, sessions }
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createUserRouter };