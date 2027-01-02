import type { Benchmark, EvalRun, Interval } from '../types.js';
import { groupAttempts, tally, type Tally } from './attempts.js';

export interface RankedRun {
  id: string; label: string; createdAt: string; attempts: number; temperature?: number;
  /** Mean over challenges, with an approximate 95% interval for more challenges of the same kind. */
  passRate: number; interval: Interval;
  score: number; latencyMs: number; tokens: number; turns: number;
  /** Whether the gap to the first row is larger than chance explains. */
  verdict: 'first' | 'behind' | 'unclear';
}
export interface Ranking { benchmark: Benchmark; rows: RankedRun[] }

/** Wilson interval with one observation per challenge. Repeats only make it more cautious. */
function interval(rate: number, size: number): Interval {
  const z = 1.959964, z2 = z * z / size, center = (rate + z2 / 2) / (1 + z2);
  const half = z / (1 + z2) * Math.sqrt(rate * (1 - rate) / size + z2 / 4 / size);
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/**
 * Exact two-sided sign-flip test on paired challenges: how often would a gap this large
 * appear if it were random which model did better on each one? With single attempts this is McNemar's test.
 */
export function pairedChance(a: Tally[], b: Tally[]) {
  const differences = a.map((left, i) => left.passed * b[i].total - b[i].passed * left.total).filter(Boolean);
  let sums = new Map([[0, 1]]);
  for (const difference of differences) {
    const next = new Map<number, number>();
    for (const [sum, chance] of sums) for (const value of [sum + difference, sum - difference]) next.set(value, (next.get(value) ?? 0) + chance / 2);
    sums = next;
  }
  const observed = Math.abs(differences.reduce((sum, value) => sum + value, 0));
  return Math.min(1, [...sums].reduce((total, [sum, chance]) => total + (Math.abs(sum) >= observed ? chance : 0), 0));
}

/** Rank any number of runs of the same benchmark. */
export function rankRuns(runs: EvalRun[]): Ranking {
  const benchmark = runs[0]?.benchmark;
  if (!benchmark) throw new Error('Only benchmark runs can be ranked');
  if (runs.some(run => run.benchmark?.key !== benchmark.key)) throw new Error('These runs did not face the same challenges, so they cannot be ranked together');
  const ids = [...groupAttempts(runs[0]).keys()];
  const entries = runs.map(run => {
    const groups = groupAttempts(run);
    if (groups.size !== ids.length || ids.some(id => !groups.has(id))) throw new Error('Run ' + run.id + ' is missing challenges');
    const tallies = ids.map(id => tally(groups.get(id)!));
    const mean = (value: (task: EvalRun['tasks'][number]) => number) => run.tasks.reduce((sum, task) => sum + value(task), 0) / run.tasks.length;
    const passRate = tallies.reduce((sum, item) => sum + item.passed / item.total, 0) / ids.length;
    return { tallies, row: { id: run.id, label: run.config.label, createdAt: run.createdAt, attempts: run.attempts ?? 1, temperature: run.config.temperature, passRate, interval: interval(passRate, ids.length),
      score: mean(task => task.score ?? Number(task.passed)), latencyMs: mean(task => task.latencyMs), tokens: mean(task => task.tokens), turns: mean(task => task.turns.length) } };
  }).sort((a, b) => b.row.passRate - a.row.passRate || b.row.score - a.row.score || a.row.latencyMs - b.row.latencyMs);
  // The first row was picked for doing best, so correct for every pair it could have come from.
  const pairs = Math.max(1, runs.length * (runs.length - 1) / 2);
  return { benchmark, rows: entries.map(({ row, tallies }, index) => ({ ...row, verdict: !index ? 'first'
    : pairedChance(entries[0].tallies, tallies) * pairs < .05 ? 'behind' : 'unclear' })) };
}
