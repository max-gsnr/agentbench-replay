import type { EvalRun, Metrics, Outcome, RunDiff, TaskTrace, TraceTurn } from '../types.js';

function metrics(tasks: TaskTrace[]): Metrics {
  const size = tasks.length || 1;
  return {
    passAt1: tasks.filter(task => task.passed).length / size,
    avgTokens: tasks.reduce((sum, task) => sum + task.tokens, 0) / size,
    totalCost: tasks.reduce((sum, task) => sum + task.cost, 0),
    avgLatency: tasks.reduce((sum, task) => sum + task.latencyMs, 0) / size,
    avgTurns: tasks.reduce((sum, task) => sum + task.turns.length, 0) / size,
  };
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
    if (signature(a[index]) !== signature(b[index])) return index + 1;
  }
  return null;
}

export function diffRuns(a: EvalRun, b: EvalRun): RunDiff {
  const byTask = new Map(b.tasks.map(task => [task.taskId, task]));
  const sharedA = a.tasks.filter(task => byTask.has(task.taskId));
  const sharedB = sharedA.map(task => byTask.get(task.taskId)!);
  const left = metrics(sharedA);
  const right = metrics(sharedB);
  return {
    a: a.id, b: b.id,
    metrics: { a: left, b: right, delta: {
      passAt1: right.passAt1 - left.passAt1, avgTokens: right.avgTokens - left.avgTokens,
      totalCost: right.totalCost - left.totalCost, avgLatency: right.avgLatency - left.avgLatency,
      avgTurns: right.avgTurns - left.avgTurns,
    } },
    tasks: sharedA.map((task, index) => {
      const compare = sharedB[index];
      const outcome: Outcome = task.passed
        ? (compare.passed ? 'both_passed' : 'regressed')
        : (compare.passed ? 'improved' : 'both_failed');
      return {
        taskId: task.taskId, title: task.title, outcome, firstDivergence: firstDivergence(task.turns, compare.turns),
        delta: { tokens: compare.tokens - task.tokens, cost: compare.cost - task.cost,
          latencyMs: compare.latencyMs - task.latencyMs, turns: compare.turns.length - task.turns.length },
      };
    }),
  };
}
