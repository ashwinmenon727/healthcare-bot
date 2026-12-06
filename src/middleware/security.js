'use strict';

/**
 * Security response headers.
 *
 * The application previously set none. Everything here is a header the browser
 * needs in order to *not* do the thing that would turn a bug in this codebase
 * into a compromise of a user's account or their data.
 *
 *   Content-Security-Policy
 *     The strongest control here. `script-src 'self'` means an injected
 *     <script> cannot execute, so a token in localStorage cannot be exfiltrated
 *     and the response cannot be rewritten by stored content. The only external
 *     origin permitted is Google Fonts, which the UI already loads.
 *   Strict-Transport-Security / X-Content-Type-Options / Referrer-Policy
 *   X-Frame-Options + frame-ancestors
 *   Permissions-Policy — this app needs no camera, microphone or geolocation, and
 *     a mental-health product should not be asking for them.
 *   Cross-Origin-Opener-Policy / Resource-Policy — limit cross-origin exposure.
 */

const config = require('../config');

function buildDirectives({ upgradeInsecureRequests = false } = {}) {
  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    // public/ contains no inline styles and no inline event handlers, so neither
    // 'unsafe-inline' nor a nonce is needed for style-src or script-src.
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'"
  ];
  // Only safe once the app is actually served over TLS: on a plain-http
  // development host this directive upgrades same-origin subresource requests to
  // https and the page stops loading.
  if (upgradeInsecureRequests) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}

function securityHeaders(req, res, next) {
  // Express advertises itself in X-Powered-By; nothing here benefits from that.
  res.removeHeader('X-Powered-By');

  res.setHeader(
    'Content-Security-Policy',
    buildDirectives({ upgradeInsecureRequests: config.isProduction })
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()'
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Origin-Agent-Cluster', '?1');
  // This API returns a user's own data; it must never be cached by a shared proxy.
  res.setHeader('Cache-Control', 'no-store');
  if (config.isProduction || config.server.trustProxy) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  next();
}

module.exports = securityHeaders;
module.exports.buildDirectives = buildDirectives;