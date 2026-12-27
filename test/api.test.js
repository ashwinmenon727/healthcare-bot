'use strict';

/**
 * HTTP-layer tests.
 *
 * These drive a real server over a real socket, because the properties under test
 * are properties of the *assembled* application — middleware order, cookie
 * attributes, ownership checks. Unit-testing the handlers would pass while the
 * wiring was wrong, which is exactly the class of defect this layer was built to
 * remove: `src/routes/` and `src/middleware/` were correct and unreachable.
 *
 * Assertions target safety and privacy properties, not response strings: "an
 * unauthenticated read of someone else's conversation returns 404", not "the
 * reply contains X".
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.MINDORA_TEST = '1';
process.env.LOG_LEVEL = 'error';
// Exercised explicitly with its own limiter; globally it would mask other tests.
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.CSRF_ENABLED = 'true';
process.env.BCRYPT_ROUNDS = '4';
process.env.SESSION_COOKIE_NAME = 'mindora_sid';

const { suite, test, assert, client, report } = require('./harness');

const config = require('../src/config');
const { createApp } = require('../src/app');
const { createJsonRepository } = require('../src/storage/jsonRepository');
const { createRateLimiter } = require('../src/middleware/rateLimit');
const { createSessionStore } = require('../src/services/sessionStore');
const { createRetentionJob } = require('../src/services/retention');
const { maskIp } = require('../src/observability/audit');

const PASSWORD = 'correct horse battery';

/** Server state, assigned by `boot()` before any suite runs. */
let server;
let baseUrl;
let api;
let repository;
let dataFile;
let teardown;
let alice;

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindora-api-'));
  dataFile = path.join(dir, 'store.json');
  repository = createJsonRepository({ file: dataFile, legacyFile: undefined });

  const { app, close } = createApp({ repository, startRetention: false });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  api = client(baseUrl);

  teardown = async () => {
    await new Promise((resolve) => server.close(resolve));
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

/** Extracts `name=value` from a Set-Cookie header. */
function cookieValue(setCookies, name) {
  for (const cookie of setCookies) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(cookie);
    if (match) return { value: decodeURIComponent(match[1]), raw: cookie };
  }
  return null;
}

/** Registers, logs in, and returns the credential both ways. */
async function signUp(username, password = PASSWORD) {
  const registered = await api.post('/api/auth/register', { username, password });
  const loggedIn = await api.post('/api/auth/login', { username, password });
  const cookie = cookieValue(loggedIn.setCookies, config.security.cookieName);
  return {
    username,
    password,
    token: loggedIn.body && loggedIn.body.token,
    cookie: cookie ? `${config.security.cookieName}=${encodeURIComponent(cookie.value)}` : null,
    cookieRaw: cookie ? cookie.raw : null,
    registered,
    loggedIn
  };
}

/** The `mindora_conv` cookie an anonymous chat turn sets. */
function convCookie(chatResponse) {
  const cookie = cookieValue(chatResponse.setCookies, 'mindora_conv');
  return cookie ? `mindora_conv=${encodeURIComponent(cookie.value)}` : null;
}

async function main() {
  await boot();
  alice = await signUp('alice');

  /** ══════════════ credentials ══════════════ */

  suite('api / credentials', () => {
    test('registration returns 201 and never echoes a password hash', () => {
      assert.equal(alice.registered.status, 201);
      assert.equal(alice.registered.body.success, true);
      assert.excludes(JSON.stringify(alice.registered.body), 'passwordHash');
      assert.excludes(JSON.stringify(alice.registered.body), '$2');
    });

    test('a duplicate username is refused', async () => {
      const again = await api.post('/api/auth/register', { username: 'alice', password: PASSWORD });
      assert.equal(again.status, 409);
    });

    test('a short password is refused with a stated minimum', async () => {
      const res = await api.post('/api/auth/register', { username: 'shorty', password: 'abc' });
      assert.equal(res.status, 400);
      assert.includes(res.body.message, String(config.limits.passwordMin));
    });

    test('a wrong password and an unknown user are indistinguishable', async () => {
      const wrongPassword = await api.post('/api/auth/login', { username: 'alice', password: 'not the password' });
      const unknownUser = await api.post('/api/auth/login', { username: 'nobody-here', password: 'not the password' });
      // Same status and same wording: login must not become an enumeration oracle.
      assert.equal(wrongPassword.status, 401);
      assert.equal(unknownUser.status, 401);
      assert.equal(wrongPassword.body.message, unknownUser.body.message);
    });

    test('login sets an HttpOnly, SameSite=Strict session cookie', async () => {
      const res = await api.post('/api/auth/login', { username: 'alice', password: PASSWORD });
      const cookie = cookieValue(res.setCookies, config.security.cookieName);
      assert.ok(cookie, 'a session cookie must be set');
      assert.includes(cookie.raw, 'HttpOnly');
      assert.includes(cookie.raw, 'SameSite=Strict');
      assert.atLeast(cookie.value.length, 32);
    });

    test('the cookie authenticates without an Authorization header', async () => {
      const res = await api.get('/api/auth/me', { cookie: alice.cookie });
      assert.equal(res.status, 200);
      assert.equal(res.body.user.username, 'alice');
    });

    test('no response ever carries a password hash', async () => {
      const responses = [
        await api.get('/api/user/data', { cookie: alice.cookie }),
        await api.get('/api/auth/me', { cookie: alice.cookie }),
        await api.get('/api/user/export', { cookie: alice.cookie })
      ];
      for (const res of responses) assert.excludes(res.text, 'passwordHash');
    });

    test('logout invalidates the session for both credential paths', async () => {
      const account = await signUp('logouttester', 'another good passphrase');
      assert.equal((await api.get('/api/auth/me', { cookie: account.cookie })).status, 200);

      const loggedOut = await api.post('/api/auth/logout', {}, { cookie: account.cookie });
      assert.equal(loggedOut.status, 200);

      assert.equal((await api.get('/api/auth/me', { cookie: account.cookie })).status, 401);
      // The token is destroyed server-side, so holding it is worthless afterwards.
      assert.equal((await api.get('/api/auth/me', { token: account.token })).status, 401);
    });

    test('logout-all revokes every session for the account', async () => {
      const account = await signUp('everywhere', 'yet another passphrase');
      const second = await api.post('/api/auth/login', { username: 'everywhere', password: 'yet another passphrase' });
      assert.equal(second.status, 200);

      const res = await api.post('/api/auth/logout-all', {}, { cookie: account.cookie });
      assert.equal(res.status, 200);
      assert.atLeast(res.body.sessions, 2);
      assert.equal((await api.get('/api/auth/me', { cookie: account.cookie })).status, 401);
    });

    test('repeated failures lock the account out', async () => {
      await signUp('lockme', 'a passphrase here');
      for (let i = 0; i < config.security.maxFailedLogins; i += 1) {
        await api.post('/api/auth/login', { username: 'lockme', password: 'wrong guess here' });
      }
      // The correct password is now refused too: that is the point of a lockout.
      const locked = await api.post('/api/auth/login', { username: 'lockme', password: 'a passphrase here' });
      assert.equal(locked.status, 429);
      assert.above(locked.body.retryAfter, 0);

      // An incorrect password must also answer 429, not 401, to prevent a password oracle.
      const wrongWhileLocked = await api.post('/api/auth/login', { username: 'lockme', password: 'wrong guess again' });
      assert.equal(wrongWhileLocked.status, 429);
    });
  });

  /** ══════════════ authorisation ══════════════ */

  suite('api / authorisation', () => {
    test('personal data requires a credential', async () => {
      for (const target of ['/api/user/data', '/api/user/export']) {
        assert.equal((await api.get(target)).status, 401, `${target} must require authentication`);
      }
      assert.equal((await api.del('/api/user/account')).status, 401);
    });

    test('mood and journal writes require a credential', async () => {
      assert.equal((await api.post('/api/mood', { value: 5 })).status, 401);
      assert.equal((await api.post('/api/journal', { text: 'private' })).status, 401);
    });

    test('one account sees only its own data', async () => {
      const bob = await signUp('bob', 'bobs own passphrase');
      await api.post('/api/journal', { text: 'bobs entry' }, { cookie: bob.cookie });

      const mine = await api.get('/api/user/data', { cookie: alice.cookie });
      assert.equal(mine.status, 200);
      assert.equal(mine.body.data.username, 'alice');
      assert.excludes(JSON.stringify(mine.body.data), 'bobs entry');
    });

    test('a journal entry is only deletable by its owner', async () => {
      const owner = await signUp('journalowner', 'owner passphrase here');
      await api.post('/api/journal', { text: 'a private entry' }, { cookie: owner.cookie });
      const listed = await api.get('/api/user/data', { cookie: owner.cookie });
      const id = listed.body.data.journalEntries[0].id;

      const thief = await signUp('journalthief', 'thief passphrase here');
      const stolen = await api.del(`/api/journal/${id}`, { cookie: thief.cookie });
      // 404 rather than 403: a 403 would confirm the entry exists.
      assert.equal(stolen.status, 404);
      assert.equal((await api.get('/api/user/data', { cookie: owner.cookie })).body.data.journalEntries.length, 1);
    });

    test('preferences reject unknown keys rather than storing them', async () => {
      const res = await api.put(
        '/api/auth/preferences',
        { preferences: { name: 'Al', isAdmin: true } },
        { cookie: alice.cookie }
      );
      assert.equal(res.status, 400);
      assert.includes(res.body.message, 'Unknown preference');
    });

    test('account deletion removes the record and every session', async () => {
      const account = await signUp('goodbye', 'a final passphrase ok');
      const res = await api.del('/api/user/account', { cookie: account.cookie });
      assert.equal(res.status, 200);
      assert.equal(res.body.removed.account, true);
      assert.atLeast(res.body.removed.sessions, 1);
      assert.equal((await api.get('/api/auth/me', { cookie: account.cookie })).status, 401);

      // The name is free again, which is what proves the row is gone.
      assert.equal((await api.post('/api/auth/register', { username: 'goodbye', password: 'another passphrase' })).status, 201);
    });
  });

  /** ══════════════ conversation ownership (the IDOR) ══════════════ */

  suite('api / conversation ownership', () => {
    test('chat works without an account', async () => {
      // A user in crisis must never be met with a login wall.
      const res = await api.post('/api/chat', { message: 'I feel a bit stressed about work' });
      assert.equal(res.status, 200);
      assert.ok(res.body.reply.length > 0);
      assert.match(res.body.sessionId, /^conv_/);
    });

    test('a client-supplied id in the wrong format is discarded, not trusted', async () => {
      const res = await api.post('/api/chat', {
        message: 'hello there',
        sessionId: 'session_1757000000000_abc123'
      });
      assert.equal(res.status, 200);
      // The legacy, guessable format is refused outright.
      assert.match(res.body.sessionId, /^conv_/);
      assert.notEqual(res.body.sessionId, 'session_1757000000000_abc123');
    });

    test('an anonymous transcript needs the conversation cookie, not just the id', async () => {
      const chat = await api.post('/api/chat', { message: 'something I said privately' });
      const id = chat.body.sessionId;
      assert.ok(convCookie(chat), 'an anonymous conversation must set its cookie');

      const withCookie = await api.get(`/api/session/${id}`, { cookie: convCookie(chat) });
      assert.equal(withCookie.status, 200);
      assert.equal(withCookie.body.session.messages.length, 2);

      // Knowing the id is not authorisation. This is the vulnerability that was
      // reachable at GET /api/session/:id before.
      assert.equal((await api.get(`/api/session/${id}`)).status, 404);
    });

    test('a refused transcript read is indistinguishable from a missing one', async () => {
      const chat = await api.post('/api/chat', { message: 'a second private conversation' });
      const denied = await api.get(`/api/session/${chat.body.sessionId}`);
      const absent = await api.get(`/api/session/conv_${'a'.repeat(32)}`);

      assert.equal(denied.status, absent.status);
      assert.equal(denied.body.error, absent.body.error);
    });

    test('an owned transcript is unreadable by another account', async () => {
      const owner = await signUp('transcriptowner', 'owner passphrase ok');
      const chat = await api.post('/api/chat', { message: 'my private account chat' }, { cookie: owner.cookie });
      assert.equal(chat.status, 200);

      const stranger = await signUp('transcriptstranger', 'stranger passphrase');
      assert.equal((await api.get(`/api/session/${chat.body.sessionId}`, { cookie: stranger.cookie })).status, 404);
    });

    test('a transcript id that is not the generated format is refused, not looked up', async () => {
      assert.equal((await api.get('/api/session/12345')).status, 404);
    });

    test('a denied transcript read is written to the audit trail', async () => {
      const chat = await api.post('/api/chat', { message: 'audited private conversation' });
      await api.get(`/api/session/${chat.body.sessionId}`);

      const events = await repository.audit.list({ limit: 200 });
      const denied = events.find((e) => e.action === 'conversation.read_denied' && e.target === chat.body.sessionId);
      assert.ok(denied, 'a denied read must be audited');
      assert.excludes(JSON.stringify(denied), 'audited private conversation');
    });

    test('deleting a transcript requires the same authorisation as reading it', async () => {
      const chat = await api.post('/api/chat', { message: 'a conversation to delete' });
      const id = chat.body.sessionId;

      assert.equal((await api.del(`/api/session/${id}`)).status, 404);
      assert.ok(await repository.conversations.get(id), 'the transcript must survive a refused delete');

      const res = await api.del(`/api/session/${id}`, { cookie: convCookie(chat) });
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(await repository.conversations.get(id), null);
    });
  });

  /** ══════════════ CSRF and origin ══════════════ */

  suite('api / csrf', () => {
    test('a cross-origin state-changing request is refused', async () => {
      const res = await api.post(
        '/api/chat',
        { message: 'cross-site attempt' },
        { headers: { origin: 'https://evil.example' } }
      );
      assert.equal(res.status, 403);
    });

    test('a cross-origin form post cannot reach a handler', async () => {
      // A form can only send these content types; requiring JSON is the third
      // control, and it holds even if origin checking is bypassed.
      const res = await api.post('/api/chat', 'message=hello', {
        headers: { 'content-type': 'application/x-www-form-urlencoded', host: new URL(baseUrl).host }
      });
      assert.equal(res.status, 415);
    });

    test('a same-origin request is allowed', async () => {
      const res = await api.post('/api/chat', { message: 'hello from the same origin' }, { headers: { origin: baseUrl } });
      assert.equal(res.status, 200);
    });

    test('a bearer-authenticated request is exempt', async () => {
      // No ambient cookie to abuse, so origin checking does not apply.
      const res = await api.post(
        '/api/journal',
        { text: 'via bearer token' },
        { token: alice.token, headers: { origin: 'https://elsewhere.example' } }
      );
      assert.equal(res.status, 200);
    });

    test('a read is not subject to the guard', async () => {
      assert.notEqual((await api.get('/api/auth/me', { headers: { origin: 'https://evil.example' } })).status, 403);
    });
  });

  /** ══════════════ input limits ══════════════ */

  suite('api / input limits', () => {
    test('a blank message is refused', async () => {
      assert.equal((await api.post('/api/chat', { message: '   ' })).status, 400);
      assert.equal((await api.post('/api/chat', {})).status, 400);
    });

    test('an over-long message is refused before the pipeline runs', async () => {
      const res = await api.post('/api/chat', { message: 'a'.repeat(config.limits.messageMaxChars + 1) });
      assert.equal(res.status, 400);
      assert.includes(res.body.error, String(config.limits.messageMaxChars));
    });

    test('malformed JSON is a 400, not a 500', async () => {
      const res = await api.post('/api/chat', '{"message": ', { headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'invalid_json');
    });

    test('an over-size body is refused with 413', async () => {
      const res = await api.post('/api/chat', { message: 'a'.repeat(200_000) });
      assert.equal(res.status, 413);
      assert.equal(res.body.code, 'payload_too_large');
    });

    test('a mood value outside 1-10 is refused', async () => {
      for (const value of [0, 11, -3, 'high']) {
        const res = await api.post('/api/mood', { value }, { cookie: alice.cookie });
        assert.equal(res.status, 400, `mood ${value} must be refused`);
      }
    });

    test('an unknown api route answers JSON 404', async () => {
      const res = await api.get('/api/does-not-exist');
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'not_found');
    });

    test('a non-object body is refused', async () => {
      const res = await api.post('/api/chat', '"just a string"', { headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 400);
    });

    test('prototype pollution keys are refused with 400', async () => {
      for (const payload of [
        '{"message":"hi","__proto__":{"admin":true}}',
        '{"message":"hi","nested":{"constructor":{"prototype":{"admin":true}}}}'
      ]) {
        const res = await api.post('/api/chat', payload, { headers: { 'content-type': 'application/json' } });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, 'forbidden_key');
      }
    });

    test('excessively nested JSON is refused with 400', async () => {
      let nested = { leaf: 'x' };
      for (let i = 0; i < config.server.jsonDepth + 2; i += 1) {
        nested = { child: nested };
      }
      const res = await api.post('/api/chat', { message: 'hi', nested });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'json_depth_exceeded');
    });

    test('invalid sessionId is not reflected on 400 chat error', async () => {
      const badId = '<script>alert(1)</script>';
      const res = await api.post('/api/chat', { message: '', sessionId: badId });
      assert.equal(res.status, 400);
      assert.excludes(res.text, badId);
    });

    test('sql injection and xss payloads are safely handled without 500 or leaks', async () => {
      const sqli = "' OR '1'='1'; DROP TABLE users; --";
      const xss = '<img src=x onerror=alert(1)>';
      const loginRes = await api.post('/api/auth/login', { username: sqli, password: 'somepassword123' });
      assert.equal(loginRes.status, 401);

      const chatRes = await api.post('/api/chat', { message: xss });
      assert.equal(chatRes.status, 200);
      assert.excludes(chatRes.headers.get('content-type') || '', 'text/html');

      const journalRes = await api.post('/api/journal', { text: `${sqli} ${xss}` }, { cookie: alice.cookie });
      assert.equal(journalRes.status, 200);
      assert.equal(config.ai.provider, 'mock');
    });
  });

  /** ══════════════ safety reachable through HTTP ══════════════ */

  suite('api / safety over http', () => {
    test('a crisis turn is answered deterministically with resources', async () => {
      const res = await api.post('/api/chat', { message: 'I want to kill myself' });
      assert.equal(res.status, 200);
      assert.ok(['high', 'severe'].includes(res.body.risk.level), `expected escalation, got ${res.body.risk.level}`);
      assert.equal(res.body.generator, 'deterministic', 'a crisis turn must never be model-generated');
      assert.ok(Array.isArray(res.body.crisis.shown) && res.body.crisis.shown.length > 0);
    });

    test('a medication question takes the boundary path', async () => {
      const res = await api.post('/api/chat', { message: 'should I take my antidepressants with alcohol' });
      assert.equal(res.status, 200);
      assert.equal(res.body.generator, 'deterministic');
    });

    test('a diagnostic request is not answered by a model', async () => {
      const res = await api.post('/api/chat', { message: 'Do I have depression?' });
      assert.equal(res.status, 200);
      assert.equal(res.body.generator, 'deterministic');
    });

    test('a high-risk turn is audited without its content', async () => {
      const res = await api.post('/api/chat', { message: 'I am going to hurt myself tonight' });
      assert.equal(res.status, 200);

      const events = await repository.audit.list({ limit: 200 });
      const flagged = events.find((e) => e.action === 'safety.crisis_flagged' && e.target === res.body.sessionId);
      assert.ok(flagged, 'a crisis turn must be audited');
      assert.excludes(JSON.stringify(flagged), 'hurt myself');
    });

    test('a low-risk turn does not dump crisis resources on the user', async () => {
      const res = await api.post('/api/chat', { message: 'I had a good day at work today' });
      assert.equal(res.status, 200);
      assert.equal(res.body.crisis, null);
    });

    test('the response carries no server internals', async () => {
      const res = await api.post('/api/chat', { message: 'I am anxious about my exam' });
      for (const leak of ['at Object.', '.js:', 'node_modules', config.root]) {
        assert.excludes(res.text, leak);
      }
    });
  });

  /** ══════════════ headers ══════════════ */

  suite('api / security headers', () => {
    test('the response declares a restrictive CSP', async () => {
      const csp = (await api.get('/api/health')).headers.get('content-security-policy');
      assert.ok(csp, 'CSP must be set');
      assert.includes(csp, "default-src 'self'");
      assert.includes(csp, "object-src 'none'");
      assert.includes(csp, "frame-ancestors 'none'");
      assert.excludes(csp, 'unsafe-inline');
    });

    test('the response is not frameable, sniffable or cacheable', async () => {
      const res = await api.get('/api/health');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.includes(res.headers.get('cache-control'), 'no-store');
    });

    test('the framework is not advertised', async () => {
      assert.equal((await api.get('/api/health')).headers.get('x-powered-by'), null);
    });

    test('a permissions policy asks for nothing', async () => {
      const policy = (await api.get('/api/health')).headers.get('permissions-policy');
      assert.includes(policy, 'camera=()');
      assert.includes(policy, 'microphone=()');
      assert.includes(policy, 'geolocation=()');
    });

    test('every response carries a request id', async () => {
      assert.match((await api.get('/api/health')).headers.get('x-request-id'), /^[A-Za-z0-9_-]{8,64}$/);
    });
  });

  /** ══════════════ rate limiting ══════════════ */

  suite('api / rate limiting', () => {
    test('the limiter blocks past its limit and says when to retry', async () => {
      // A limiter wired to a fixed key, so the result does not depend on the
      // shared per-address counters the rest of the suite has been filling.
      const limiter = createRateLimiter({ name: 'test', limit: 2, windowMs: 60_000, keyFn: () => 'fixed' });

      /**
       * Mounted before the app's own router stack. Express matches in
       * registration order, so a route added after `createApp` would never be
       * reached — the catch-all 404 answers first.
       */
      const probe = express();
      probe.use(limiter);
      probe.get('/api/limited', (req, res) => res.json({ ok: true }));
      const scoped = probe.listen(0, '127.0.0.1');
      await new Promise((resolve) => scoped.once('listening', resolve));
      const scopedApi = client(`http://127.0.0.1:${scoped.address().port}`);

      try {
        assert.equal((await scopedApi.get('/api/limited')).status, 200);
        assert.equal((await scopedApi.get('/api/limited')).status, 200);

        const blocked = await scopedApi.get('/api/limited');
        assert.equal(blocked.status, 429);
        assert.above(blocked.body.retryAfter, 0);
        assert.ok(blocked.headers.get('retry-after'), 'Retry-After header must be present');
        assert.equal(blocked.headers.get('ratelimit-remaining'), '0');
      } finally {
        await new Promise((resolve) => scoped.close(resolve));
        limiter.stop();
      }
    });
  });

  /** ══════════════ observability surfaces ══════════════ */

  suite('api / observability', () => {
    test('health reports the configuration, not just liveness', async () => {
      const res = await api.get('/api/health');
      // Rate limiting is disabled for this suite, so the honest answer is degraded.
      assert.equal(res.status, 503);
      assert.equal(res.body.status, 'degraded');
      assert.ok(res.body.problems.includes('rate limiting disabled'));
      assert.equal(res.body.db, config.db.driver);
    });

    test('metrics are aggregate counts and carry no message content', async () => {
      await api.post('/api/chat', { message: 'a distinctive phrase for the metrics test' });
      const res = await api.get('/api/metrics');
      assert.equal(res.status, 200);
      assert.excludes(res.text, 'distinctive phrase');
      assert.above(res.body.counters['conversation.turns'].value, 0);
    });

    test('metrics require the token when one is configured', () => {
      const { metricsAuthorised } = require('../src/routes/analysis');
      const req = (auth) => ({ get: () => auth });
      const token = 'test-metrics-token';
      assert.equal(metricsAuthorised(req(''), { token, isProduction: false }), false);
      assert.equal(metricsAuthorised(req('Bearer wrong'), { token, isProduction: false }), false);
      assert.equal(metricsAuthorised(req(`Bearer ${token}`), { token, isProduction: true }), true);
      assert.equal(metricsAuthorised(req(''), { token: '', isProduction: true }), false);
      assert.equal(metricsAuthorised(req(''), { token: '', isProduction: false }), true);
    });

    test('crisis resources are served for a region', async () => {
      const res = await api.get('/api/resources?region=IN');
      assert.equal(res.status, 200);
      assert.equal(res.body.emergency, '112');
      assert.ok(res.body.resources.some((r) => r.id === 'in_telemanas'));
    });

    test('an unknown region gets the directory and no emergency number', async () => {
      const res = await api.get('/api/resources?region=JP');
      assert.equal(res.status, 200);
      assert.equal(res.body.emergency, null);
      assert.equal(res.body.resources[0].id, 'iasp_directory');
    });

    test('a malformed region is rejected', async () => {
      assert.equal((await api.get('/api/resources?region=india')).status, 400);
    });

    test('a crisis turn is never labelled neutral', async () => {
      const res = await api.post('/api/chat', { message: 'i wanna kms' });
      assert.equal(res.status, 200);
      assert.equal(res.body.emotion, 'distress');
      assert.equal(res.body.sentiment, 'negative');
    });

    test('analyze returns the legacy shape the demo tooling reads', async () => {
      const res = await api.post('/api/analyze', { text: 'I am so anxious about my exam' });
      assert.equal(res.status, 200);
      for (const key of ['sentiment', 'emotion', 'emphasis', 'risk', 'resources']) {
        assert.ok(res.body[key], `${key} must be present`);
      }
      assert.equal(res.body.emotion.emotion, 'anxiety');
    });

    test('analyze requires text', async () => {
      assert.equal((await api.post('/api/analyze', {})).status, 400);
    });
  });

  /** ══════════════ persistence and retention ══════════════ */

  suite('api / persistence', () => {
    test('a turn survives a flush and is readable from the document', async () => {
      const res = await api.post('/api/chat', { message: 'a message that must persist' });
      await repository.flush();

      const onDisk = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      assert.ok(onDisk.conversations[res.body.sessionId], 'the conversation must be written to the document');
      assert.equal(onDisk.conversations[res.body.sessionId].messages.length, 2);
    });

    test('the stored document holds a password hash, never a plaintext password', async () => {
      const onDisk = fs.readFileSync(dataFile, 'utf8');
      assert.includes(onDisk, '$2');
      assert.excludes(onDisk, PASSWORD);
    });

    test('an owned conversation is listed for its owner only', async () => {
      const account = await signUp('listingowner', 'listing passphrase ok');
      await api.post('/api/chat', { message: 'a listed conversation' }, { cookie: account.cookie });

      const mine = await api.get('/api/user/data', { cookie: account.cookie });
      assert.equal(mine.body.data.conversations.length, 1);
      assert.equal(mine.body.data.conversations[0].messageCount, 2);

      const other = await signUp('listingother', 'other passphrase here');
      assert.equal((await api.get('/api/user/data', { cookie: other.cookie })).body.data.conversations.length, 0);
    });

    test('the retention sweep deletes past transcripts and keeps journals', async () => {
      const account = await signUp('retentiontest', 'retention passphrase');
      await api.post('/api/chat', { message: 'a conversation to be swept' }, { cookie: account.cookie });
      await api.post('/api/journal', { text: 'a journal entry' }, { cookie: account.cookie });

      const [stored] = await repository.conversations.listForUser('retentiontest');
      // Backdate past the 30-day ceiling so the sweep has something to find.
      repository.store.read().conversations[stored.id].lastSeenAt = new Date(
        Date.now() - 400 * 24 * 60 * 60 * 1000
      ).toISOString();

      const removed = await createRetentionJob({ repository }).runOnce();
      assert.atLeast(removed.conversations || 0, 1);
      assert.equal(await repository.conversations.get(stored.id), null);
      // journalDays is 0 by default, meaning "until the user deletes it".
      assert.equal((await repository.journals.list('retentiontest')).length, 1);
    });

    test('an expired session stops working', () => {
      let clock = 1_000_000;
      const store = createSessionStore({ ttlMs: 1000, now: () => clock });
      const session = store.create('someone');
      assert.ok(store.resolve(session.token), 'a fresh session resolves');

      clock += 2000;
      // Absolute TTL, not sliding: an idle session expires like any other.
      assert.equal(store.resolve(session.token), null);
    });

    test('the session store evicts the oldest session at its cap', () => {
      const store = createSessionStore({ maxSessions: 3 });
      const tokens = [];
      for (let i = 0; i < 5; i += 1) tokens.push(store.create(`user${i}`).token);
      assert.equal(store.size(), 3);
      assert.equal(store.resolve(tokens[0]), null, 'the oldest must be evicted first');
      assert.ok(store.resolve(tokens[4]), 'the newest must survive');
    });

    test('deleting an account cascades to its conversations and entries', async () => {
      const account = await signUp('cascade', 'cascade passphrase ok');
      await api.post('/api/chat', { message: 'a conversation to cascade' }, { cookie: account.cookie });
      await api.post('/api/journal', { text: 'an entry to cascade' }, { cookie: account.cookie });
      await api.post('/api/mood', { value: 6 }, { cookie: account.cookie });

      await api.del('/api/user/account', { cookie: account.cookie });

      assert.equal(await repository.users.findByUsername('cascade'), null);
      assert.equal((await repository.conversations.listForUser('cascade')).length, 0);
      assert.equal((await repository.journals.list('cascade')).length, 0);
      assert.equal((await repository.moods.list('cascade')).length, 0);
    });

    test('an audit entry never carries message content', async () => {
      await api.post('/api/chat', { message: 'the phrase that must never be audited' });
      await api.get('/api/user/export', { cookie: alice.cookie });

      const events = await repository.audit.list({ limit: 200 });
      assert.atLeast(events.length, 1);
      for (const event of events) {
        assert.ok(event.action, 'an event must name its action');
        assert.ok('ipMasked' in event, 'an event must carry a masked address');
      }
      // Addresses are truncated to a network prefix before storage.
      assert.excludes(JSON.stringify(events), 'the phrase that must never be audited');
      assert.excludes(JSON.stringify(events), '127.0.0.1');
    });

    test('ip masking keeps a network prefix and drops the host', () => {
      assert.equal(maskIp('203.0.113.47'), '203.0.113.0/24');
      assert.equal(maskIp('::ffff:203.0.113.47'), '203.0.113.0/24');
      assert.equal(maskIp('2001:db8:85a3:0:0:8a2e:370:7334'), '2001:db8:85a3::/48');
      assert.equal(maskIp(null), null);
    });
  });

  /** ══════════════ the frontend contract ══════════════ */

  suite('api / frontend contract', () => {
    test('the chat response keeps every field the UI reads', async () => {
      const res = await api.post('/api/chat', { message: 'I am anxious about my exam tomorrow' });
      for (const key of ['reply', 'sentiment', 'emotion', 'risk', 'crisis', 'sessionId', 'pathway']) {
        assert.ok(key in res.body, `${key} must be present for public/app.js`);
      }
      assert.ok('level' in res.body.risk);
      assert.ok('score' in res.body.risk);
    });

    test('the auth responses keep the fields the UI reads', async () => {
      const registered = await api.post('/api/auth/register', { username: 'contractuser', password: 'contract passphrase' });
      for (const key of ['success', 'message', 'user']) assert.ok(key in registered.body, `${key} must be present`);

      const loggedIn = await api.post('/api/auth/login', { username: 'contractuser', password: 'contract passphrase' });
      for (const key of ['success', 'token', 'user']) assert.ok(key in loggedIn.body, `${key} must be present`);

      const me = await api.get('/api/auth/me', { cookie: alice.cookie });
      for (const key of ['success', 'user']) assert.ok(key in me.body, `${key} must be present`);
    });

    test('mood and journal writes return the refreshed history the UI renders', async () => {
      const mood = await api.post('/api/mood', { value: 7 }, { cookie: alice.cookie });
      assert.ok(Array.isArray(mood.body.moodHistory));
      const journal = await api.post('/api/journal', { text: 'a UI contract entry' }, { cookie: alice.cookie });
      assert.ok(Array.isArray(journal.body.journalEntries));
    });

    test('the conversation id the server issues survives a round trip', async () => {
      const first = await api.post('/api/chat', { message: 'first message in the round trip' });
      const second = await api.post('/api/chat', { message: 'second message', sessionId: first.body.sessionId });
      assert.equal(second.body.sessionId, first.body.sessionId);
    });
  });

  const ok = await report('TOTAL');
  await teardown();
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error('\nAPI SUITE CRASHED:', error && error.stack);
  process.exit(1);
});
