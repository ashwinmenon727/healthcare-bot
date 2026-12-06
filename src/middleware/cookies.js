'use strict';

/**
 * Minimal cookie handling.
 *
 * Written rather than added as a dependency because the surface needed is three
 * functions, and because the alternative — `cookie-parser` — reads every cookie
 * on every request, including the ones this application does not own.
 */

/**
 * @param {string|undefined} header raw `Cookie` header
 * @returns {Record<string,string>} decoded, percent-decoded cookies
 */
function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch (_) {
      out[name] = value;
    }
  }
  return out;
}

function serialiseCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value === undefined || value === null ? '' : value)}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.expires) parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  /**
   * `Strict` is the important one: it is what makes cookie authentication safe
   * without a separate CSRF token, because the browser will not attach this
   * cookie to a cross-site request at all. `HttpOnly` keeps it away from
   * JavaScript, so one XSS bug cannot read the session.
   */
  parts.push(`SameSite=${options.sameSite || 'Strict'}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  if (options.path) parts.push(`Path=${options.path}`);
  return parts.join('; ');
}

function appendCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) res.setHeader('Set-Cookie', [cookie]);
  else res.setHeader('Set-Cookie', [].concat(existing, cookie));
}

/** Sets an immediately-expired cookie, i.e. deletes it. */
function clearCookie(res, name, options = {}) {
  appendCookie(
    res,
    serialiseCookie(name, '', Object.assign({}, options, { maxAge: 0, expires: new Date(0) }))
  );
}

/**
 * Attributes for a session cookie. Every field is a deliberate choice:
 *   httpOnly   unreachable from JavaScript, so an XSS bug cannot read it
 *   sameSite   Strict, so the browser never attaches it to a cross-site request
 *   secure     TLS-only; `config.security.cookieSecure` refuses to run without it
 *              in production
 *   maxAge     an absolute lifetime, matching the session store's TTL
 */
function sessionCookieOptions({ secure, ttlMs }) {
  return {
    httpOnly: true,
    sameSite: 'Strict',
    secure: Boolean(secure),
    path: '/',
    maxAge: Number.isFinite(ttlMs) ? Math.floor(ttlMs / 1000) : undefined
  };
}

module.exports = {
  parseCookies,
  serialiseCookie,
  appendCookie,
  clearCookie,
  sessionCookieOptions
};