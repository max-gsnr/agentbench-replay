import type { EvalRun, Metrics, Outcome, RunDiff, TaskTrace, TraceTurn } from '../types.js';

function sum(): Metrics {
  return { passAt1: 0, avgTokens: 0, totalCost: 0, avgLatency: 0, avgTurns: 0 };
}

function accumulate(total: Metrics, task: TaskTrace) {
  total.passAt1 += Number(Boolean(task.passed));
  total.avgTokens += task.tokens;
  total.totalCost += task.cost;
  total.avgLatency += task.latencyMs;
  total.avgTurns += task.turns.length;
}

function average(total: Metrics, size: number) {
  total.passAt1 /= size;
  total.avgTokens /= size;
  total.avgLatency /= size;
  total.avgTurns /= size;
}

function signature(turn?: TraceTurn) {
  if (!turn) return null;
  const output = turn.tool.name === 'run_tests'
    ? turn.output.replace(/^\s*#? ?duration_ms:?.*(?:\n|$)/gm, '')
    : turn.output;
  return JSON.stringify([turn.tool.name, Object.entries(turn.tool.args).sort(), turn.exitCode, turn.diff, output, turn.testStatus]);
}

function firstDivergence(a: TraceTurn[], b: TraceTurn[]) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (!left || !right || left.tool.name !== right.tool.name || signature(left) !== signature(right)) return index + 1;
  }
  return null;
}

export function diffRuns(a: EvalRun, b: EvalRun): RunDiff {
  const byTask = new Map(b.tasks.map(task => [task.taskId, task]));
  const left = sum();
  const right = sum();
  const tasks: RunDiff['tasks'] = [];
  for (const task of a.tasks) {
    const compare = byTask.get(task.taskId);
    if (!compare) continue;
    accumulate(left, task);
    accumulate(right, compare);
    const outcome: Outcome = task.passed
      ? (compare.passed ? 'both_passed' : 'regressed')
      : (compare.passed ? 'improved' : 'both_failed');
    tasks.push({
      taskId: task.taskId, title: task.title, outcome, firstDivergence: firstDivergence(task.turns, compare.turns),
      delta: { tokens: compare.tokens - task.tokens, cost: compare.cost - task.cost,
        latencyMs: compare.latencyMs - task.latencyMs, turns: compare.turns.length - task.turns.length },
    });
  }
  average(left, tasks.length || 1);
  average(right, tasks.length || 1);
  return {
    a: a.id, b: b.id,
    metrics: { a: left, b: right, delta: {
      passAt1: right.passAt1 - left.passAt1, avgTokens: right.avgTokens - left.avgTokens,
      totalCost: right.totalCost - left.totalCost, avgLatency: right.avgLatency - left.avgLatency,
      avgTurns: right.avgTurns - left.avgTurns,
    } },
    tasks,
  };
}
