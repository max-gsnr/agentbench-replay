import type { EvalRun, Interval, RunSummary, TaskTrace } from '../types.js';

/** Largest number of attempts per task in one run. */
export const maxAttempts = 100;

export function validAttempts(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= maxAttempts;
}

/** Attempts by task ID, in recorded order. Entries without an ID are skipped. */
export function groupAttempts(run: EvalRun) {
  const groups = new Map<string, TaskTrace[]>();
  for (const task of run.tasks) {
    if (typeof task?.taskId !== 'string') continue;
    const group = groups.get(task.taskId);
    if (group) group.push(task);
    else groups.set(task.taskId, [task]);
  }
  return groups;
}

export function summarizeRun(run: EvalRun): RunSummary {
  return {
    id: run.id, config: run.config, createdAt: run.createdAt, ...(run.benchmark && { benchmark: run.benchmark }),
    taskCount: new Set(run.tasks.map(task => task?.taskId)).size, attemptCount: run.tasks.length,
    passedCount: run.tasks.filter(task => task?.passed === true).length,
  };
}

export interface Tally { passed: number; total: number }

export function tally(attempts: TaskTrace[]): Tally {
  return { passed: attempts.filter(task => task.passed).length, total: attempts.length };
}

/** Exact binomial (Clopper-Pearson) 95% upper limit for a pass rate. */
function upperLimit({ passed, total }: Tally) {
  if (passed >= total) return 1;
  let low = passed / total, high = 1;
  for (let step = 0; step < 50; step++) {
    const rate = (low + high) / 2;
    let term = (1 - rate) ** total, atMost = term;
    for (let i = 0; i < passed; i++) atMost += term *= (total - i) / (i + 1) * rate / (1 - rate);
    if (atMost > .025) low = rate;
    else high = rate;
  }
  return high;
}

/**
 * Mean pass rate over tasks with an approximate 95% interval. It describes how much
 * the result could move if the same tasks were attempted again, not how the agent
 * would do on other tasks. Per-task exact limits are combined as independent errors.
 */
export function passRate(tasks: Tally[]): Interval & { rate: number } {
  let rate = 0, below = 0, above = 0;
  for (const task of tasks) {
    const observed = task.passed / task.total;
    rate += observed / tasks.length;
    below += (observed - (1 - upperLimit({ passed: task.total - task.passed, total: task.total }))) ** 2;
    above += (upperLimit(task) - observed) ** 2;
  }
  return { rate, low: Math.max(0, rate - Math.sqrt(below) / tasks.length), high: Math.min(1, rate + Math.sqrt(above) / tasks.length) };
}

/** Approximate 95% interval for the change in pass rate from a to b. */
export function passRateChange(a: Tally[], b: Tally[]): Interval {
  const left = passRate(a), right = passRate(b), delta = right.rate - left.rate;
  return { low: Math.max(-1, delta - Math.hypot(right.rate - right.low, left.high - left.rate)),
    high: Math.min(1, delta + Math.hypot(right.high - right.rate, left.rate - left.low)) };
}
