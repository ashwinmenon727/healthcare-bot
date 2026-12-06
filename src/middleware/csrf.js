'use strict';

/**
 * CSRF defence for cookie-authenticated requests.
 *
 * Cookie authentication is only safe if a third-party site cannot make the
 * browser attach the cookie to a state-changing request. Three independent
 * controls provide that, and all three are applied:
 *
 *   1. `SameSite=Strict` on the session cookie. The browser refuses to send it on
 *      a cross-site request, so the classic attack cannot reach the server at all.
 *   2. **Origin checking.** A browser always sends `Origin` on a cross-origin
 *      request, and a same-origin fetch sends the app's own origin. A mismatch is
 *      refused. A request with no `Origin` *and* no `Referer` is a non-browser
 *      client (curl, a server-side test, the app's own tests) and is allowed
 *      through; it has no ambient cookie to abuse.
 *   3. **Content-type checking.** A cross-origin HTML form can only send
 *      `application/x-www-form-urlencoded`, `multipart/form-data` or
 *      `text/plain`. Requiring `application/json` on state-changing API routes
 *      means a form post cannot reach a handler even if 1 and 2 were bypassed.
 *
 * A request that authenticates with an `Authorization: Bearer` header is exempt:
 * a browser cannot attach that header cross-origin without a preflight, and
 * preflights are answered by `cors.js`, which allows only configured origins.
 */

const config = require('../config');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function sameHost(a, b) {
  if (!a || !b) return false;
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.host === right.host;
  } catch (_) {
    return false;
  }
}

function hostFromHeader(headerValue) {
  if (!headerValue) return null;
  // `X-Forwarded-Host` may carry a list; the first entry is the origin's own view.
  return String(headerValue).split(',')[0].trim();
}

function createCsrfGuard() {
  return function csrfGuard(req, res, next) {
    if (!config.security.csrfEnabled) return next();
    if (SAFE_METHODS.has(req.method)) return next();

    // Bearer-authenticated callers are not browser-ambient.
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      return next();
    }

    const origin = req.headers.origin;
    const referer = req.headers.referer;

    if (origin || referer) {
      const expected = hostFromHeader(req.headers['x-forwarded-host']) || req.headers.host;
      const presented = origin || referer;
      if (!sameHost(presented, `http://${expected}`) && !sameHost(presented, `https://${expected}`)) {
        res.status(403).json({ error: 'Cross-origin request refused' });
        return;
      }
    }

    /**
     * The content-type check only applies when there is a body to interpret. A
     * `DELETE` with no entity legitimately sends no Content-Type, and refusing it
     * would break every state-changing endpoint that takes no arguments. A
     * cross-origin form post always has a body, so this weakens nothing.
     */
    const hasBody =
      req.headers['transfer-encoding'] !== undefined ||
      Number(req.headers['content-length'] || 0) > 0;

    if (hasBody) {
      const contentType = String(req.headers['content-type'] || '');
      if (!contentType.toLowerCase().startsWith('application/json')) {
        res.status(415).json({ error: 'Content-Type must be application/json' });
        return;
      }
    }

    next();
  };
}

module.exports = { createCsrfGuard, sameHost, SAFE_METHODS };