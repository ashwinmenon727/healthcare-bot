'use strict';

/**
 * In-process metrics.
 *
 * Privacy contract: metrics record *events and timings only*. No message content,
 * no user identifiers, no crisis narrative text. Crisis pathway activations are
 * counted in aggregate so that monitoring cannot be used to reconstruct a user's
 * disclosures.
 *
 * For a multi-instance deployment, replace the store with a shared exporter
 * (Prometheus/OpenTelemetry) — the interface below is intentionally small.
 */

const config = require('../config');

const counters = new Map();
const histograms = new Map();
const gauges = new Map();

function bump(name, value = 1, labels = {}) {
  const key = seriesKey(name, labels);
  const current = counters.get(key);
  if (current) {
    current.value += value;
    current.updatedAt = Date.now();
  } else {
    counters.set(key, { name, labels, value, updatedAt: Date.now() });
  }
}

function observe(name, value, labels = {}) {
  const key = seriesKey(name, labels);
  let hist = histograms.get(key);
  if (!hist) {
    hist = { name, labels, count: 0, sum: 0, min: Infinity, max: -Infinity, p50: [], buckets: {} };
    histograms.set(key, hist);
  }
  hist.count += 1;
  hist.sum += value;
  hist.min = Math.min(hist.min, value);
  hist.max = Math.max(hist.max, value);
  // Reservoir sample for quantiles; bounded so memory cannot grow unbounded.
  if (hist.p50.length < 500) hist.p50.push(value);
  const bucket = bucketFor(value);
  hist.buckets[bucket] = (hist.buckets[bucket] || 0) + 1;
}

function gauge(name, value, labels = {}) {
  gauges.set(seriesKey(name, labels), { name, labels, value, updatedAt: Date.now() });
}

function bucketFor(value) {
  if (value < 50) return '<50ms';
  if (value < 100) return '<100ms';
  if (value < 250) return '<250ms';
  if (value < 500) return '<500ms';
  if (value < 1000) return '<1s';
  if (value < 3000) return '<3s';
  return '>3s';
}

function seriesKey(name, labels) {
  const entries = Object.entries(labels || {}).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? `${name}{${entries.map(([k, v]) => `${k}=${v}`).join(',')}}` : name;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

function snapshot() {
  const counterOut = {};
  for (const [key, c] of counters) counterOut[key] = { value: c.value, labels: c.labels };

  const histogramOut = {};
  for (const [key, h] of histograms) {
    const sorted = [...h.p50].sort((a, b) => a - b);
    histogramOut[key] = {
      labels: h.labels,
      count: h.count,
      mean: round(h.count ? h.sum / h.count : 0),
      min: round(h.min === Infinity ? 0 : h.min),
      p50: quantile(sorted, 0.5),
      p95: quantile(sorted, 0.95),
      max: round(h.max === -Infinity ? 0 : h.max),
      buckets: h.buckets
    };
  }

  const gaugeOut = {};
  for (const [key, g] of gauges) gaugeOut[key] = { value: g.value, labels: g.labels };

  return { at: new Date().toISOString(), counters: counterOut, histograms: histogramOut, gauges: gaugeOut };
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function reset() {
  counters.clear();
  histograms.clear();
  gauges.clear();
}

/** Drops series untouched for longer than the retention window. */
function prune() {
  const cutoff = Date.now() - config.metrics.retentionMs;
  for (const [key, c] of counters) if (c.updatedAt < cutoff) counters.delete(key);
  for (const [key, h] of histograms) {
    if (h.count && h.p50.length === 0) histograms.delete(key);
  }
}

const timers = new Map();

function startTimer(name, labels) {
  const id = `${name}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  timers.set(id, { name, labels, start: process.hrtime.bigint() });
  return () => {
    const timer = timers.get(id);
    if (!timer) return null;
    timers.delete(id);
    const elapsedMs = Number(process.hrtime.bigint() - timer.start) / 1e6;
    observe(timer.name, elapsedMs, timer.labels);
    return elapsedMs;
  };
}

module.exports = {
  enabled: config.metrics.enabled,
  bump,
  observe,
  gauge,
  snapshot,
  reset,
  prune,
  startTimer,

  // Named helpers keep call sites readable and metric names consistent.
  recordApiLatency: (ms, route) => observe('api.latency.ms', ms, { route }),
  recordAiLatency: (ms, operation) => observe('ai.latency.ms', ms, { operation }),
  recordAiFailure: (reason) => bump('ai.failures', 1, { reason }),
  recordValidationFailure: (rule) => bump('safety.validator.failures', 1, { rule }),
  recordFallback: (kind) => bump('response.fallbacks', 1, { kind }),
  recordCrisisPathway: (pathway) => bump('safety.crisis.pathway', 1, { pathway }),
  recordCrisisSignal: (category) => bump('safety.crisis.signals', 1, { category }),
  recordBoundary: (kind) => bump('safety.boundary.responses', 1, { kind }),
  recordPlan: (type) => bump('conversation.plan', 1, { type }),
  recordError: (code) => bump('server.errors', 1, { code })
};
