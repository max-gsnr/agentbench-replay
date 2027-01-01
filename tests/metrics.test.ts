import assert from 'node:assert/strict';
import test from 'node:test';
import { costDigits, formatAverageDelta, metricDirection } from '../web/src/metrics.js';

test('metric deltas distinguish gains, regressions, and no change', () => {
  assert.equal(metricDirection('passAt1', 0.25), 'positive');
  assert.equal(metricDirection('passAt1', -0.25), 'negative');
  assert.equal(metricDirection('avgTokens', -10), 'positive');
  assert.equal(metricDirection('avgLatency', 10), 'negative');
  assert.equal(metricDirection('totalCost', 0), 'neutral');
});

test('cost precision distinguishes values and deltas even below the base precision', () => {
  assert.equal(costDigits(0, 0), 4);
  assert.equal(costDigits(0.021, 0.022), 4);
  assert.equal(costDigits(0.2, 0.3), 2);
  const [a, b] = [0.001111, 0.001113];
  const precision = costDigits(a, b);
  assert.notEqual(a.toFixed(precision), b.toFixed(precision));
  assert.notEqual(Number((b - a).toFixed(precision)), 0);
});

test('average deltas retain one fractional digit without padding whole values', () => {
  assert.equal(formatAverageDelta(16.625), '16.6');
  assert.equal(formatAverageDelta(-4.5), '-4.5');
  assert.equal(formatAverageDelta(16), '16');
  assert.equal(formatAverageDelta(0), '0');
});
