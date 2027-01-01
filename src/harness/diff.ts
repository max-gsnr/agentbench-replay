import type { Comparison, EvalRun, Metrics, Outcome, RunDiff, TaskTrace, TraceTurn } from '../types.js';
import { stableTap } from './tap.js';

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

const legacyTestOutput = new WeakMap<TraceTurn, { raw: string; normalized: string }>();

function normalizedTestOutput(turn: TraceTurn, raw: string) {
  const cached = legacyTestOutput.get(turn);
  if (cached?.raw === raw) return cached.normalized;
  const normalized = stableTap(raw);
  if (Object.isFrozen(turn)) legacyTestOutput.set(turn, { raw, normalized });
  return normalized;
}

function sameStrings(a: unknown, b: unknown) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (typeof a[i] !== 'string' || a[i] !== b[i]) return false;
  return true;
}

function validStrings(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (typeof value[i] !== 'string') return false;
  return true;
}

function sameOptionalStrings(a: string[] | undefined, b: string[] | undefined) {
  return a === undefined && b === undefined || sameStrings(a, b);
}

export function validContextItem(item: unknown): item is TraceTurn['context'][number] {
  if (!item || typeof item !== 'object') return false;
  const entry = item as Partial<TraceTurn['context'][number]>;
  return typeof entry.file === 'string' && typeof entry.label === 'string' && typeof entry.content === 'string';
}

function validContext(value: unknown): value is TraceTurn['context'] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (!validContextItem(value[i])) return false;
  return true;
}

function sameTestOutput(left: TraceTurn, right: TraceTurn) {
  const a = left.testOutput;
  const b = right.testOutput;
  if (a && b) return a.report === b.report && a.stdout === b.stdout && a.stderr === b.stderr && a.incomplete === b.incomplete &&
    a.stdoutBytes === b.stdoutBytes && a.stderrBytes === b.stderrBytes &&
    (a.canonical === undefined || b.canonical === undefined || sameStrings(a.canonical, b.canonical)) &&
    sameOptionalStrings(a.stderrSegments, b.stderrSegments) &&
    (a.results === undefined || b.results === undefined || a.results === b.results);
  if (a || b) {
    const structured = (a ?? b)!;
    const legacy = a ? right : left;
    return !structured.stdout && !structured.stderr && !structured.incomplete &&
      structured.report === normalizedTestOutput(legacy, legacy.output);
  }
  const leftRaw = left.output, rightRaw = right.output;
  return leftRaw === rightRaw || normalizedTestOutput(left, leftRaw) === normalizedTestOutput(right, rightRaw);
}

function sameTurn(left: TraceTurn, right: TraceTurn) {
  if (left.tool.name !== right.tool.name || left.exitCode !== right.exitCode ||
      left.diff !== right.diff || left.testStatus !== right.testStatus) return false;
  const args = Object.keys(left.tool.args);
  if (args.length !== Object.keys(right.tool.args).length ||
      args.some(key => !Object.hasOwn(right.tool.args, key) || left.tool.args[key] !== right.tool.args[key])) return false;
  const a = left.context, b = right.context;
  if (validContext(a) && validContext(b) && (a.length !== b.length || a.some(({ file, label, content }, i) =>
    file !== b[i].file || label !== b[i].label || content !== b[i].content))) return false;
  return left.tool.name === 'run_tests' ? sameTestOutput(left, right) :
    left.output === right.output && sameOptionalStrings(left.outputSegments, right.outputSegments);
}

export function turnUnverifiedReasons(turn: TraceTurn): string[] {
  const result = validStrings(turn.unverifiedReasons) ? [...turn.unverifiedReasons] :
    turn.unverifiedReasons === undefined ? [] : ['invalid tool completeness metadata'];
  if (!validContext(turn.context)) result.push('missing or invalid retrieved context');
  if (turn.tool.name === 'lsp_diagnostics' && turn.exitCode !== 0 &&
      (!validStrings(turn.outputSegments) || !turn.outputSegments.length) && !result.length) {
    result.push('syntax diagnostic lacks complete capture metadata');
  }
  if (turn.tool.name === 'run_tests') {
    const output = turn.testOutput;
    if (!validStrings(output?.canonical) || !output.canonical.length || output.canonical.some(line => !line.length)) {
      result.push('missing or invalid canonical test records');
    }
    if (typeof output?.results !== 'string' || !output.results.trim()) result.push('missing or invalid retained test results');
    if (typeof output?.report !== 'string' || typeof output.stdout !== 'string' ||
        typeof output.stderr !== 'string' || typeof output.incomplete !== 'string') result.push('invalid test output capture');
    if (validStrings(output?.unverified)) result.push(...output.unverified);
    else result.push('missing or invalid test completeness metadata');
    if ((output?.incomplete || output?.authored || output?.stdoutBytes || output?.stderrBytes) && !result.length) {
      result.push('test capture includes incomplete or unauthenticated data');
    }
    if (output?.stderrSegments !== undefined && !validStrings(output.stderrSegments)) result.push('invalid stderr segments');
  }
  if (turn.outputSegments !== undefined && (!validStrings(turn.outputSegments) || !turn.outputSegments.length)) {
    result.push('invalid output segments');
  }
  return result;
}

function compareTurns(a: TraceTurn[], b: TraceTurn[]) {
  let firstDivergence: number | null = null;
  let firstUnverified: number | null = null;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index];
    const right = b[index];
    if (!left || !right || !sameTurn(left, right)) firstDivergence ??= index + 1;
    if (firstUnverified === null && (left && turnUnverifiedReasons(left).length || right && turnUnverifiedReasons(right).length)) {
      firstUnverified ??= index + 1;
    }
  }
  const comparison: Comparison = firstUnverified !== null ? 'unverified' : firstDivergence !== null ? 'different' : 'equal';
  return { comparison, firstDivergence, firstUnverified };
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
      taskId: task.taskId, title: task.title, outcome, ...compareTurns(task.turns, compare.turns),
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
