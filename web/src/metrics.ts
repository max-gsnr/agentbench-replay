import type { Metrics } from '../../src/types';

const averageDeltaFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

export function formatAverageDelta(value: number) {
  return averageDeltaFormat.format(value);
}

export function metricDirection(key: keyof Metrics, value: number) {
  return value === 0 ? 'neutral' : (key === 'passAt1' ? value > 0 : value < 0) ? 'positive' : 'negative';
}

export function costDigits(a: number, b: number) {
  let digits = Math.max(a, b) < 0.10 ? 4 : 2;
  while (digits < 12 && a !== b && (a.toFixed(digits) === b.toFixed(digits) || Number(Math.abs(b - a).toFixed(digits)) === 0)) digits++;
  return digits;
}
