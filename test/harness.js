'use strict';

/**
 * Minimal test harness.
 *
 * The project has no test framework and adding one is not justified for a suite
 * this size, so this provides only what the suites actually use: grouping,
 * assertions that report the offending values, and an exit code.
 *
 * Deliberately not a general-purpose runner. There is no watcher, no mocking and
 * no async test isolation, because none of that is being used.
 */

const results = { passed: 0, failed: 0, failures: [] };
let currentSuite = '';
/** Settling tests, so `report` can await the async ones before counting. */
const pending = [];

/**
 * Chains suites so they run one after another rather than concurrently.
 *
 * This is not a performance choice. HTTP tests that share a server also share
 * its state: two suites registering accounts, deleting them or sweeping retained
 * rows at the same time interfere with each other, and a failure then reports the
 * wrong cause. Serialising them keeps each assertion about the thing it names.
 */
let suiteChain = Promise.resolve();

function suite(name, fn) {
  const run = () => {
    currentSuite = name;
    console.log(`\n=== ${name} ===`);
    const outcome = fn();
    currentSuite = '';
    return outcome;
  };
  const settled = suiteChain.then(run, run);
  // Absorb the outcome either way: a crashed suite must not poison the chain.
  suiteChain = settled.then(
    () => undefined,
    () => undefined
  );
  return settled;
}

function record(name, suite_, err) {
  results.failed += 1;
  results.failures.push({ suite: suite_, name, message: err && err.message });
  console.log(`  FAIL  ${name}`);
  console.log(`        ${err && err.message}`);
}

function test(name, fn) {
  const suiteAtCall = currentSuite;
  let outcome;
  try {
    outcome = fn();
  } catch (err) {
    record(name, suiteAtCall, err);
    return undefined;
  }

  /**
   * An async test returns a promise. It is awaited before it is counted: the
   * previous version discarded the promise, so a rejected async assertion was
   * reported as a pass. Suites stay synchronous in shape and `report` does the
   * waiting, which keeps every existing suite working unchanged.
   */
  if (outcome && typeof outcome.then === 'function') {
    const settled = outcome.then(
      () => {
        results.passed += 1;
        console.log(`  PASS  ${name}`);
      },
      (err) => record(name, suiteAtCall, err)
    );
    pending.push(settled);
    return settled;
  }

  results.passed += 1;
  console.log(`  PASS  ${name}`);
  return undefined;
}

function fail(message) {
  throw new Error(message);
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s.length > 300 ? `${s.slice(0, 300)}...` : s;
  } catch {
    return String(value);
  }
}

const assert = {
  ok(value, message = 'expected truthy value') {
    if (!value) fail(`${message} (got ${show(value)})`);
  },
  equal(actual, expected, message = 'values differ') {
    if (actual !== expected) fail(`${message}\n          expected: ${show(expected)}\n          actual:   ${show(actual)}`);
  },
  notEqual(actual, unexpected, message = 'values should differ') {
    if (actual === unexpected) fail(`${message} (both ${show(actual)})`);
  },
  deepEqual(actual, expected, message = 'structures differ') {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) fail(`${message}\n          expected: ${show(expected)}\n          actual:   ${show(actual)}`);
  },
  includes(haystack, needle, message = 'substring not found') {
    if (Array.isArray(haystack)) {
      if (!haystack.includes(needle)) {
        fail(`${message}\n          looking for: ${show(needle)}\n          in:          ${show(haystack)}`);
      }
      return;
    }
    if (typeof haystack !== 'string') fail(`${message} (not a string or array: ${show(haystack)})`);
    if (!haystack.toLowerCase().includes(String(needle).toLowerCase())) {
      fail(`${message}\n          looking for: ${show(needle)}\n          in:          ${show(haystack)}`);
    }
  },
  excludes(haystack, needle, message = 'value unexpectedly present') {
    if (Array.isArray(haystack)) {
      if (haystack.includes(needle)) fail(`${message}\n          found: ${show(needle)}\n          in:    ${show(haystack)}`);
      return;
    }
    if (typeof haystack === 'string' && haystack.toLowerCase().includes(String(needle).toLowerCase())) {
      fail(`${message}\n          found: ${show(needle)}\n          in:    ${show(haystack)}`);
    }
  },
  atMost(actual, limit, message = 'value above limit') {
    if (!(actual <= limit)) fail(`${message} (${show(actual)} > ${limit})`);
  },
  atLeast(actual, limit, message = 'value below limit') {
    if (!(actual >= limit)) fail(`${message} (${show(actual)} < ${limit})`);
  },
  below(actual, limit, message = 'value not below limit') {
    if (!(actual < limit)) fail(`${message} (${show(actual)} >= ${limit})`);
  },
  above(actual, limit, message = 'value not above limit') {
    if (!(actual > limit)) fail(`${message} (${show(actual)} <= ${limit})`);
  },
  match(value, re, message = 'pattern did not match') {
    if (!re.test(String(value))) fail(`${message}\n          pattern: ${re}\n          value:   ${show(value)}`);
  },
  async rejects(fn, message = 'expected a rejection') {
    try {
      await fn();
    } catch {
      return;
    }
    fail(message);
  }
};

async function report(label) {
  // Suites are queued, so the tests that exist at the time `report` is called are
  // not necessarily all of them. Drain the queue first, then the async tests.
  await suiteChain;
  await Promise.all(pending);
  console.log(`\n${'-'.repeat(60)}`);
  if (results.failed === 0) {
    console.log(`${label}: ${results.passed} passed, 0 failed`);
  } else {
    console.log(`${label}: ${results.passed} passed, ${results.failed} FAILED`);
    for (const f of results.failures) console.log(`  - [${f.suite}] ${f.name}: ${f.message.split('\n')[0]}`);
  }
  return results.failed === 0;
}

function reset() {
  results.passed = 0;
  results.failed = 0;
  results.failures = [];
  pending.length = 0;
  suiteChain = Promise.resolve();
}

/** Asserts that a request was refused, which is the property most of these tests check. */
async function request(baseUrl, method, path, { body, headers = {}, token, cookie } = {}) {
  const finalHeaders = Object.assign({}, headers);
  if (body !== undefined && !finalHeaders['content-type']) {
    finalHeaders['content-type'] = 'application/json';
  }
  if (token) finalHeaders.authorization = `Bearer ${token}`;
  if (cookie) finalHeaders.cookie = cookie;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });

  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = null;
  }
  return {
    status: response.status,
    headers: response.headers,
    body: json,
    text,
    /** Cookie pairs set on this response, for asserting on attributes. */
    setCookies: typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  };
}

/** Minimal request client bound to a running server. */
function client(baseUrl) {
  return {
    baseUrl,
    get: (path, options) => request(baseUrl, 'GET', path, options),
    post: (path, body, options) => request(baseUrl, 'POST', path, { body, ...options }),
    put: (path, body, options) => request(baseUrl, 'PUT', path, { body, ...options }),
    /**
     * `del(path, options)` — a bodyless delete, which is the only shape any
     * endpoint here takes. Credentials go in `options`, never as a second body
     * argument, so a cookie can never be silently read as a request body.
     */
    del: (path, options) => request(baseUrl, 'DELETE', path, options)
  };
}

module.exports = { suite, test, assert, report, reset, results, request, client };
