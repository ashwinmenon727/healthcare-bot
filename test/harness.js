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

function suite(name, fn) {
  currentSuite = name;
  console.log(`\n=== ${name} ===`);
  fn();
  currentSuite = '';
}

function test(name, fn) {
  try {
    fn();
    results.passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.failed += 1;
    results.failures.push({ suite: currentSuite, name, message: err.message });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
  }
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

function report(label) {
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
}

module.exports = { suite, test, assert, report, reset, results };
