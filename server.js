'use strict';

/**
 * MINDORA - AI Mental Wellbeing Companion
 *
 * Process entry point. Composition lives in `src/app.js`; this file owns only
 * the things that genuinely belong to a process: binding a port, and shutting
 * down without dropping a request or a write.
 */

const config = require('./src/config');
const logger = require('./src/observability/logger');
const { createApp } = require('./src/app');

const { app, close } = createApp();

const server = app.listen(config.server.port, config.server.host, () => {
  const address = server.address();
  logger.info('server.listening', {
    url: `http://${config.server.host}:${address ? address.port : config.server.port}`,
    env: config.env,
    db: config.db.driver,
    ai: config.ai.provider
  });
});

/**
 * Draining shutdown.
 *
 * On SIGTERM the server stops accepting connections and lets in-flight requests
 * finish, then the store is flushed and closed. Without the drain, a container
 * restart kills the process mid-write; without the flush, a queued write to the
 * JSON document is lost. The timeout is a backstop — a wedged request must not
 * keep the process alive indefinitely, because an orchestrator will SIGKILL it
 * anyway and that loses the queued writes the flush was protecting.
 */
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server.shutdown', { signal });

  const forced = setTimeout(() => {
    logger.error('server.shutdown_forced', { signal });
    process.exit(1);
  }, config.server.shutdownTimeoutMs);
  forced.unref();

  server.close(async (error) => {
    if (error) logger.error('server.close_failed', { reason: error.message });
    try {
      await close();
      clearTimeout(forced);
      logger.info('server.stopped');
      process.exit(error ? 1 : 0);
    } catch (closeError) {
      logger.error('server.cleanup_failed', { reason: closeError.message });
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandled_rejection', {
    reason: reason instanceof Error ? reason.message : String(reason)
  });
});

process.on('uncaughtException', (error) => {
  // An uncaught exception leaves the process in an unknown state. Log, drain and
  // exit rather than continuing to serve requests from it.
  logger.error('process.uncaught_exception', { reason: error.message });
  shutdown('uncaughtException');
});

module.exports = { server };
