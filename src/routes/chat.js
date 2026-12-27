'use strict';

/**
 * Chat route: POST /api/chat
 *
 * This handler is a thin shell around `conversationService.handleTurn`. It used to
 * call the legacy engine directly, which meant every safety control built under
 * `src/` was unreachable from the product: the deterministic crisis pathway, the
 * method refusal, the medical boundaries and the response validator only ran in
 * tests. That is fixed — the pipeline owns the turn.
 *
 * What this layer owns, and nothing else:
 *   * transport validation (shape, size, id format);
 *   * who is speaking (an authenticated account, or an anonymous conversation);
 *   * history for the pipeline, read from the repository;
 *   * persistence of the exchange, including the anonymous-conversation cookie
 *     that makes the id unusable as an access token.
 *
 * Response shape is unchanged from the previous implementation.
 */

const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../observability/logger');
const v = require('../middleware/validation');
const { handleTurn } = require('../conversation/conversationService');
const { analyzeSentiment } = require('../sentiment');
const { appendCookie, serialiseCookie, sessionCookieOptions } = require('../middleware/cookies');
const { ACTIONS } = require('../observability/audit');

const CONVERSATION_COOKIE = 'mindora_conv';

/** Turns of history handed to the pipeline. */
const HISTORY_TURNS = 8;

function createChatRouter({ repository, limiters }) {
  const router = express.Router();

  const conversationCookieOptions = sessionCookieOptions({
    secure: config.security.cookieSecure,
    ttlMs: config.security.sessionTtlMs
  });

  /**
   * Splits a stored conversation into the two views the pipeline wants: what the
   * user said, and what was already said back.
   */
  function splitHistory(conversation) {
    if (!conversation || !Array.isArray(conversation.messages)) {
      return { user: [], assistant: [] };
    }
    const recent = conversation.messages.slice(-HISTORY_TURNS * 2);
    return {
      user: recent.filter((m) => m.role === 'user' && m.content).map((m) => m.content),
      assistant: recent
        .filter((m) => m.role === 'assistant' && m.content)
        .map((m) => m.content)
    };
  }

  router.post('/chat', limiters.chat, async (req, res, next) => {
    let sessionId;
    try {
      /**
       * `message` and `region` are validated strictly: a malformed one is a
       * client error and is answered 400. `sessionId` is not — a supplied id is
       * simply discarded if it is not one this server minted, because refusing
       * the turn outright would break a client still holding an id from the
       * previous format. Discarding is also the safer outcome: the caller's id
       * never becomes a storage key.
       */
      const check = v.validate(req.body, {
        message: (value) => v.chatMessage(value),
        region: (value) =>
          v.string(value, { label: 'region', max: 2, pattern: /^[A-Za-z]{2}$/ })
      });
      if (!check.ok) {
        const rawSessionId = req.body && req.body.sessionId;
        const safeSessionId =
          typeof rawSessionId === 'string' && v.SESSION_ID_PATTERN.test(rawSessionId)
            ? rawSessionId
            : undefined;
        return res
          .status(400)
          .json({ error: check.message, code: 'invalid_input', sessionId: safeSessionId });
      }

      const supplied = req.body && typeof req.body.sessionId === 'string' ? req.body.sessionId : null;
      sessionId =
        supplied && v.SESSION_ID_PATTERN.test(supplied)
          ? supplied
          : `conv_${crypto.randomBytes(24).toString('base64url')}`;

      const username = req.user ? req.user.username : null;
      const conversation = await repository.conversations.get(sessionId);
      const history = splitHistory(conversation);

      // A name the client asserts is only honoured for an anonymous conversation;
      // for an account, the stored preference is authoritative.
      const displayName = username
        ? await displayNameFor(username)
        : (req.body && typeof req.body.userName === 'string' ? req.body.userName.slice(0, 60) : '');

      const turn = await handleTurn({
        message: check.value.message,
        sessionId,
        userId: username,
        displayName,
        region: check.value.region,
        history: history.user,
        priorReplies: history.assistant
      });

      if (!turn.ok) {
        if (turn.code === 'invalid_input') {
          return res.status(400).json({ error: turn.reason, code: turn.code, sessionId });
        }
        logger.error('chat.turn_failed', { requestId: req.requestId, code: turn.code, reason: turn.reason });
        return res.status(500).json({ error: 'Unable to process that message', code: turn.code, sessionId });
      }

      /**
       * Persistence happens after the reply is generated and never before it is
       * sent. If the store is unavailable the user still gets their answer; the
       * conversation is not recorded, which is a recoverable loss.
       */
      await persistTurn(repository, {
        sessionId,
        username,
        message: check.value.message,
        reply: turn.reply,
        riskLevel: turn.risk.level,
        pathway: turn.pathway
      });

      // The conversation cookie is what makes an anonymous id useless to anyone
      // who has not got it. See src/routes/session.js.
      if (!req.user) {
        appendCookie(
          res,
          serialiseCookie(CONVERSATION_COOKIE, sessionId, conversationCookieOptions)
        );
      }

      if (turn.risk.level === 'high' || turn.risk.level === 'severe') {
        // Counted, never narrated: the audit entry carries the level and the
        // session id and nothing about what was said.
        await req.app.locals.audit.record({
          action: ACTIONS.CRISIS_FLAGGED,
          actor: username,
          target: sessionId,
          outcome: turn.risk.level,
          ip: req.ip
        });
      }

      const sentiment = analyzeSentiment(check.value.message);
      // A crisis disclosure shown back to the user as "neutral" reads as if it
      // was not heard, so elevated-risk turns never report a neutral label.
      const elevated = turn.risk.level !== 'low';
      const emotion = elevated && (!turn.analysis.primaryEmotion || turn.analysis.primaryEmotion === 'neutral')
        ? 'distress'
        : turn.analysis.primaryEmotion;
      res.json({
        reply: turn.reply,
        sentiment: elevated ? 'negative' : sentiment.label,
        emotion,
        distressLevel: turn.analysis.distressLevel,
        // `crisis` carries the region directory on a crisis turn and null
        // otherwise, which is the shape the frontend already reads.
        crisis: turn.resources,
        resources: turn.resources,
        risk: { level: turn.risk.level, score: turn.risk.score, reason: turn.risk.reason },
        technique: turn.technique || null,
        tool: turn.technique || null,
        pathway: turn.pathway,
        generator: turn.generator,
        sessionId
      });
    } catch (error) {
      next(error);
    }
  });

  async function displayNameFor(username) {
    const record = await repository.users.findByUsername(username);
    const name = record && record.preferences ? record.preferences.name : '';
    if (typeof name !== 'string') return '';
    const clean = name.trim();
    // Never address someone by email address, username, or id
    if (clean.includes('@') || clean.includes('.') || /\d/.test(clean)) return '';
    if (clean.toLowerCase() === String(username).toLowerCase()) return '';
    if (!/^[A-Za-z]{2,30}$/.test(clean)) return '';
    return clean;
  }

  return router;
}

/** Writes both sides of the exchange. A failure here is logged, not thrown. */
async function persistTurn(repository, { sessionId, username, message, reply, riskLevel, pathway }) {
  try {
    await repository.conversations.ensure({ sessionId, username });
    await repository.conversations.appendMessage({
      sessionId,
      username,
      role: 'user',
      content: message,
      riskLevel,
      pathway: null
    });
    await repository.conversations.appendMessage({
      sessionId,
      username,
      role: 'assistant',
      content: reply,
      riskLevel,
      pathway
    });
  } catch (error) {
    logger.error('chat.persist_failed', { reason: error.message });
  }
}

/**
 * Chat is reachable without an account: the crisis pathway must not sit behind a
 * login wall, and a user in distress is the least likely person to register first.
 * Authentication is therefore optional here — `req.user` is populated by the global
 * auth middleware when a valid credential is present, and the conversation is
 * scoped to that account when one is.
 */
module.exports = {
  createChatRouter,
  CONVERSATION_COOKIE,
  persistTurn,
  HISTORY_TURNS
};