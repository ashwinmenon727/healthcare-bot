'use strict';

/**
 * Application composition root.
 *
 * `server.js` used to be this file: transport, authentication, business logic and
 * storage in one 300-line module, with the request body reaching the safety
 * pipeline unvalidated and every credential check written inline. This is where
 * those pieces are wired together instead, in one place, so the middleware order
 * is reviewable.
 *
 * ## Middleware order
 *
 * The order is load-bearing, not a style preference:
 *
 *   1. `requestContext`      assigns an id and timing before anything can fail
 *   2. `securityHeaders`     headers must be on the response even for a 404
 *   3. `cors`                a refused origin must be refused before any work
 *   4. `express.json`        bounded parse; over-size and malformed bodies die here
 *   5. `csrfGuard`           checks origin and content type on state-changing verbs
 *   6. `authentication.load` populates `req.user` when a credential is present
 *   7. static                the UI, so it is same-origin with the API
 *   8. routers
 *   9. `notFound`, `errorHandler`
 *
 * CSRF sits *after* the body parser deliberately: the guard reasons about
 * `Content-Type`, and it must refuse a cross-site form post whether or not that
 * body parsed successfully.
 */

const path = require('path');
const express = require('express');

const config = require('./config');
const logger = require('./observability/logger');
const { createRepository } = require('./storage');
const { createAudit } = require('./observability/audit');
const { createSessionStore } = require('./services/sessionStore');
const { createAuthService } = require('./services/authService');
const { createRetentionJob } = require('./services/retention');
const { createLimiters } = require('./middleware/rateLimit');
const { createAuthentication } = require('./middleware/authenticate');
const { createCsrfGuard } = require('./middleware/csrf');
const { inspectJsonStructure } = require('./middleware/validation');
const { notFound, errorHandler } = require('./middleware/errors');
const requestContext = require('./middleware/requestContext');
const securityHeaders = require('./middleware/security');
const cors = require('./middleware/cors');
const { createAuthRouter } = require('./routes/auth');
const { createUserRouter } = require('./routes/user');
const { createChatRouter } = require('./routes/chat');
const { createSessionRouter } = require('./routes/session');
const { createAnalysisRouter } = require('./routes/analysis');

/**
 * @param {object} [options]
 * @param {object} [options.repository] repository override, for tests
 * @param {boolean} [options.startRetention] schedule the sweep (default true)
 * @returns {{app: import('express').Express, close: () => Promise<void>, locals: object}}
 */
function createApp(options = {}) {
  const problems = config.validateConfig();
  if (problems.length) {
    // Refusing to boot on a known-unsafe configuration is the point of
    // `validateConfig`; a warning here would be the same as not having it.
    for (const problem of problems) logger.error('config.invalid', { reason: problem });
    if (config.isProduction) {
      throw new Error(`Refusing to start: ${problems.join(' ')}`);
    }
  }

  const repository = options.repository || createRepository();
  const audit = createAudit(repository);
  const sessionStore = createSessionStore();
  const authService = createAuthService({ repository, sessionStore, audit });
  const limiters = createLimiters(config.rateLimits);
  const { load, requireAuth } = createAuthentication({ authService });

  const app = express();
  app.disable('x-powered-by');
  if (config.server.trustProxy) app.set('trust proxy', true);

  /**
   * Route handlers reach these through `req.app.locals` rather than through
   * imports, which is what keeps them testable against a stub repository.
   */
  const locals = { repository, audit, sessionStore, authService, config };
  app.locals = Object.assign(app.locals || {}, locals);

  app.use(requestContext);
  app.use(securityHeaders);
  app.use(cors);
  app.use(
    express.json({
      limit: config.server.bodyLimit,
      // `strict: true` (the default) refuses a bare string or number as a body,
      // so a misconfigured client cannot smuggle one past the validators.
      strict: true
    })
  );
  app.use((req, res, next) => {
    if (req.body !== undefined) {
      const structure = inspectJsonStructure(req.body, config.server.jsonDepth);
      if (!structure.ok) {
        return res.status(400).json({ error: structure.message, code: structure.code });
      }
    }
    return next();
  });
  app.use(createCsrfGuard());
  app.use(load);

  app.use(express.static(path.join(config.root, 'public')));

  /**
   * `createUserRouter` declares its own full paths (`/mood`, `/user/data`), so it
   * is mounted at the API root. Mounting it under `/api/user` as well would put
   * the data routes at `/api/user/user/data` and silently 404 the dashboard.
   */
  app.use('/api/auth', createAuthRouter({ authService, requireAuth, limiters }));
  app.use('/api', createUserRouter({ authService, requireAuth, limiters }));
  app.use('/api', createAnalysisRouter({ limiters }));
  app.use('/api', createChatRouter({ repository, limiters }));
  app.use('/api/session', createSessionRouter({ repository, limiters }));

  app.use(notFound);
  app.use(errorHandler);

  const retention = createRetentionJob({ repository, sessionStore });
  if (options.startRetention !== false) retention.start();

  /**
   * Order matters on the way out too: stop accepting work, drain the listeners,
   * flush the store, then release the store handle. Flushing before closing is
   * what makes the last write durable.
   */
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    retention.stop();
    limiters.stopAll();
    await repository.flush();
    await repository.close();
    logger.info('app.closed');
  }

  return { app, close, locals, retention };
}

module.exports = { createApp };
