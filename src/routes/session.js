'use strict';

/**
 * Conversation routes: /api/session/:sessionId
 *
 * **The IDOR fix.** This endpoint previously returned a full transcript to anyone
 * who presented a session id, with no ownership check at all, and the ids were
 * guessable (`session_<milliseconds>_<6 base36 chars>` — a timestamp plus ~31 bits).
 * An id in a URL fragment or a shared link was therefore a disclosure waiting to
 * happen.
 *
 * Two changes close it:
 *   1. ids are 192 bits of `crypto.randomBytes` and are generated server-side;
 *      an id that is not in that format is refused rather than looked up;
 *   2. reading requires *authorisation*, not possession:
 *        - a conversation owned by an account is readable only by that account;
 *        - an anonymous conversation is readable only by a request that presents
 *          the matching HttpOnly conversation cookie, so knowing the id is not
 *          enough.
 *
 * A denied attempt is audited. An anonymous reader who gets a 404 learns nothing
 * about whether the id exists.
 */

const express = require('express');
const v = require('../middleware/validation');
const { parseCookies } = require('../middleware/cookies');
const { ACTIONS } = require('../observability/audit');
const { CONVERSATION_COOKIE } = require('./chat');

function createSessionRouter({ repository, limiters }) {
  const router = express.Router();

  /** @returns {{ok: boolean, reason?: string}} */
  function mayRead(req, conversation) {
    if (!conversation) return { ok: false, reason: 'missing' };
    if (conversation.username) {
      if (!req.user || req.user.username !== conversation.username) return { ok: false, reason: 'owner' };
      return { ok: true };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[CONVERSATION_COOKIE] !== conversation.id) return { ok: false, reason: 'anonymous' };
    return { ok: true };
  }

  router.get('/:sessionId', limiters.analysis, async (req, res, next) => {
    try {
      const id = v.conversationId(req.params.sessionId);
      if (!id.ok) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const conversation = await repository.conversations.get(id.value);
      const decision = mayRead(req, conversation);

      if (!decision.ok) {
        if (decision.reason !== 'missing') {
          await req.app.locals.audit.record({
            action: ACTIONS.CONVERSATION_READ_DENIED,
            actor: req.user ? req.user.username : null,
            target: id.value,
            outcome: 'denied',
            ip: req.ip
          });
        }
        // 404, not 403: a 403 would confirm that the id exists.
        return res.status(404).json({ error: 'Session not found' });
      }

      res.json({
        session: {
          id: conversation.id,
          createdAt: conversation.createdAt,
          lastSeenAt: conversation.lastSeenAt,
          messages: conversation.messages
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:sessionId', limiters.sensitive, async (req, res, next) => {
    try {
      const id = v.conversationId(req.params.sessionId);
      if (!id.ok) return res.status(404).json({ error: 'Session not found' });

      const conversation = await repository.conversations.get(id.value);
      const decision = mayRead(req, conversation);
      if (!decision.ok) return res.status(404).json({ error: 'Session not found' });

      // An anonymous conversation is deleted by presenting the cookie; an owned
      // one only by its account.
      const removed = await repository.conversations.remove(
        id.value,
        conversation.username ? conversation.username : undefined
      );
      await req.app.locals.audit.record({
        action: ACTIONS.CONVERSATION_DELETE,
        actor: conversation.username,
        target: id.value,
        ip: req.ip
      });
      res.json({ success: removed });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createSessionRouter };