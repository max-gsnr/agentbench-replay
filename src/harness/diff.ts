import type { Comparison, EvalRun, Interval, Metrics, Outcome, RunDiff, TaskDiff, TaskTrace, TraceTurn } from '../types.js';
import { groupAttempts, passRate, passRateChange, tally, type Tally } from './attempts.js';
import { stableTap } from './tap.js';

/** Mean of each metric over the attempts at one task. */
function attemptMean(attempts: TaskTrace[]): Metrics {
  const mean = (value: (task: TaskTrace) => number) => attempts.reduce((sum, task) => sum + value(task), 0) / attempts.length;
  return { passAt1: mean(task => Number(Boolean(task.passed))), avgTokens: mean(task => task.tokens),
    totalCost: mean(task => task.cost), avgLatency: mean(task => task.latencyMs),
    avgTurns: mean(task => recordedTurns(task)?.length ?? 0) };
}

function suiteMetrics(tasks: Metrics[]): Metrics {
  const total = (key: keyof Metrics) => tasks.reduce((sum, task) => sum + task[key], 0);
  const size = tasks.length || 1;
  return { passAt1: total('passAt1') / size, avgTokens: total('avgTokens') / size, totalCost: total('totalCost'),
    avgLatency: total('avgLatency') / size, avgTurns: total('avgTurns') / size };
}

function compareOutcomes(a: Tally, b: Tally, interval?: Interval): Outcome {
  if (a.passed === a.total && b.passed === b.total) return 'both_passed';
  if (!a.passed && !b.passed) return 'both_failed';
  // A single attempt on both sides reports what was observed, as it always has.
  if (a.total === 1 && b.total === 1) return b.passed ? 'improved' : 'regressed';
  return interval && interval.low > 0 ? 'improved' : interval && interval.high < 0 ? 'regressed' : 'inconclusive';
}

const legacyTestOutput = new WeakMap<TraceTurn, { raw: string; normalized: string }>();
const immutableTurns = new WeakMap<unknown[], RecordedTurn[]>();
const immutableRuns = new WeakSet<EvalRun>();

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

function consistentGrepOutput(context: TraceTurn['context'], output: string) {
  if (!context.length) return output === 'No matches';
  let offset = 0;
  for (const { file, label, content } of context) {
    const line = (offset ? '\n' : '') + file + ':' + label + ': ' + content.trim();
    if (!output.startsWith(line, offset)) return false;
    offset += line.length;
  }
  return offset === output.length;
}

const toolNames = new Set(['list_files', 'read_file', 'grep_search', 'ast_chunk_search', 'lsp_diagnostics', 'apply_edit', 'run_tests',
  'move_files', 'submit', 'invalid_reply']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function recordedTurns(task: TaskTrace | undefined): unknown[] | undefined {
  return Array.isArray(task?.turns) ? task.turns : undefined;
}

export function validTurn(value: unknown): value is TraceTurn {
  if (!record(value) || !record(value.tool) || typeof value.tool.name !== 'string' ||
      !toolNames.has(value.tool.name) || !record(value.tool.args) ||
      Object.values(value.tool.args).some(arg => typeof arg !== 'string')) return false;
  return Number.isInteger(value.step) && Number(value.step) > 0 &&
    typeof value.thought === 'string' && typeof value.output === 'string' &&
    Number.isInteger(value.exitCode) && Number(value.exitCode) >= 0 &&
    Number.isFinite(value.tokens) && Number.isFinite(value.cost) && Number.isFinite(value.latencyMs) &&
    (value.diff === undefined || typeof value.diff === 'string') &&
    (value.testStatus === undefined || value.testStatus === 'passed' || value.testStatus === 'failed') &&
    (value.testOutput === undefined || record(value.testOutput));
}

function sameTestOutput(left: TraceTurn, right: TraceTurn) {
  const a = left.testOutput;
  const b = right.testOutput;
  if (a && b) return a.report === b.report && a.stdout === b.stdout && a.stderr === b.stderr && a.incomplete === b.incomplete &&
    a.stdoutBytes === b.stdoutBytes && a.stderrBytes === b.stderrBytes &&
    (a.canonical === undefined || b.canonical === undefined || sameStrings(a.canonical, b.canonical)) &&
    sameOptionalStrings(a.stdoutSegments, b.stdoutSegments) && sameOptionalStrings(a.stderrSegments, b.stderrSegments) &&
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

function sameTurn(left: TraceTurn, right: TraceTurn, leftRecord?: ValidRecordedTurn, rightRecord?: ValidRecordedTurn) {
  if (left.tool.name !== right.tool.name || left.exitCode !== right.exitCode ||
      left.diff !== right.diff || left.testStatus !== right.testStatus) return false;
  const args = leftRecord?.args ?? Object.keys(left.tool.args);
  if (args.length !== (rightRecord?.args ?? Object.keys(right.tool.args)).length ||
      args.some(key => !Object.hasOwn(right.tool.args, key) || left.tool.args[key] !== right.tool.args[key])) return false;
  const a = left.context, b = right.context;
  if ((leftRecord?.context ?? validContext(a)) && (rightRecord?.context ?? validContext(b)) &&
    (a.length !== b.length || a.some(({ file, label, content }, i) =>
    file !== b[i].file || label !== b[i].label || content !== b[i].content))) return false;
  return left.tool.name === 'run_tests' ? sameTestOutput(left, right) :
    left.output === right.output && sameOptionalStrings(left.outputSegments, right.outputSegments);
}

export function turnUnverifiedReasons(turn: unknown): string[] {
  return validTurn(turn) ? captureUnverifiedReasons(turn) : ['missing or invalid recorded turn'];
}

function captureUnverifiedReasons(turn: TraceTurn, contextValid = validContext(turn.context)): string[] {
  const result = validStrings(turn.unverifiedReasons) ? [...turn.unverifiedReasons] :
    turn.unverifiedReasons === undefined ? [] : ['invalid tool completeness metadata'];
  if (!contextValid) result.push('missing or invalid retrieved context');
  else if (turn.exitCode === 0 && !turn.context.length &&
      (turn.tool.name === 'read_file' ||
       turn.tool.name === 'grep_search' && turn.output !== 'No matches' ||
       turn.tool.name === 'ast_chunk_search' && turn.output !== 'No matching declarations')) {
    result.push('retrieved context is missing from a successful retrieval');
  } else if (turn.exitCode === 0 && (
    turn.tool.name === 'read_file' && (turn.context.length !== 1 ||
      turn.context[0].file !== turn.tool.args.file || turn.context[0].label !== 'full file' ||
      turn.context[0].content !== turn.output) ||
    turn.tool.name === 'grep_search' && !consistentGrepOutput(turn.context, turn.output))) {
    result.push('retrieved context does not match recorded output');
  }
  if (turn.tool.name === 'apply_edit' && turn.exitCode === 0 && !turn.diff) result.push('missing edit patch');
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
        typeof output.stderr !== 'string' || typeof output.incomplete !== 'string' ||
        output.authored !== undefined && typeof output.authored !== 'string' ||
        output.stdoutBytes !== undefined && typeof output.stdoutBytes !== 'string' ||
        output.stderrBytes !== undefined && typeof output.stderrBytes !== 'string') result.push('invalid test output capture');
    if (validStrings(output?.unverified)) result.push(...output.unverified);
    else result.push('missing or invalid test completeness metadata');
    if ((output?.incomplete || output?.authored || output?.stdoutBytes || output?.stderrBytes) && !result.length) {
      result.push('test capture includes incomplete or unauthenticated data');
    }
    if (output?.stdoutSegments !== undefined && !validStrings(output.stdoutSegments)) result.push('invalid stdout segments');
    if (output?.stderrSegments !== undefined && !validStrings(output.stderrSegments)) result.push('invalid stderr segments');
  } else if (turn.testOutput !== undefined) result.push('unexpected test output capture');
  if (turn.outputSegments !== undefined && (!validStrings(turn.outputSegments) || !turn.outputSegments.length)) {
    result.push('invalid output segments');
  }
  return result;
}

type ValidRecordedTurn = { context: boolean; args: string[]; unverified: boolean };
type RecordedTurn = ValidRecordedTurn | null;

function validRecordedTurn(turn: unknown, recorded: RecordedTurn | undefined): turn is TraceTurn {
  return recorded === undefined ? validTurn(turn) : recorded !== null;
}

// Only call with a recording produced by JSON.parse, before returning it to callers.
export function freezeLoadedRecording(run: EvalRun): EvalRun {
  const pending: object[] = [run];
  while (pending.length) {
    const value = pending.pop()!;
    for (const child of Object.values(value)) if (child && typeof child === 'object') pending.push(child);
    Object.freeze(value);
  }
  immutableRuns.add(run);
  return run;
}

function validateImmutableTurns(turns: unknown[] | undefined, run: EvalRun) {
  if (!turns || !immutableRuns.has(run)) return;
  let cached = immutableTurns.get(turns);
  if (!cached) {
    cached = turns.map((turn): RecordedTurn => {
      if (!validTurn(turn)) return null;
      const context = validContext(turn.context);
      return { context, args: Object.keys(turn.tool.args),
        unverified: captureUnverifiedReasons(turn, context).length !== 0 };
    });
    immutableTurns.set(turns, cached);
  }
  return cached;
}

function compareTurns(leftTurns: unknown[] | undefined, rightTurns: unknown[] | undefined,
  leftRecords?: RecordedTurn[], rightRecords?: RecordedTurn[]) {
  let firstDivergence: number | null = null;
  let firstUnverified: number | null = leftTurns && rightTurns ? null : 1;
  const a = leftTurns ?? [], b = rightTurns ?? [];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index];
    const right = b[index];
    const l = leftRecords?.[index], r = rightRecords?.[index];
    const leftValid = validRecordedTurn(left, l), rightValid = validRecordedTurn(right, r);
    if ((!leftValid && index < a.length) || (!rightValid && index < b.length)) {
      firstUnverified ??= index + 1;
      continue;
    }
    if (leftValid && rightValid
      ? !(left === right && l && !l.unverified) && !sameTurn(left, right, l ?? undefined, r ?? undefined) :
      !!leftTurns && !!rightTurns) firstDivergence ??= index + 1;
    if (firstUnverified === null &&
        (leftValid && (l ? l.unverified : captureUnverifiedReasons(left).length) ||
         left !== right && rightValid && (r ? r.unverified : captureUnverifiedReasons(right).length))) {
      firstUnverified = index + 1;
    }
  }
  const comparison: Comparison = firstUnverified !== null ? 'unverified' : firstDivergence !== null ? 'different' : 'equal';
  return { comparison, firstDivergence, firstUnverified };
}

export function diffRuns(a: EvalRun, b: EvalRun): RunDiff {
  const others = groupAttempts(b);
  const pairs = [...groupAttempts(a)].flatMap(([taskId, left]) => {
    const right = others.get(taskId);
    return right ? [{ taskId, left, right, a: tally(left), b: tally(right), before: attemptMean(left), after: attemptMean(right) }] : [];
  });
  const tasks = pairs.map(({ taskId, left, right, a: passedA, b: passedB, before, after }): TaskDiff => {
    const passInterval = passedA.total > 1 && passedB.total > 1 ? passRateChange([passedA], [passedB]) : undefined;
    const mixedScoring = new Set([...left, ...right].map(task => task.hidden?.version)).size > 1;
    const aTurns = recordedTurns(left[0]), bTurns = recordedTurns(right[0]);
    return {
      taskId, title: left[0].title, outcome: compareOutcomes(passedA, passedB, passInterval),
      attempts: { a: passedA, b: passedB }, ...(passInterval && { passInterval }), ...(mixedScoring && { mixedScoring }),
      ...compareTurns(aTurns, bTurns, validateImmutableTurns(aTurns, a), validateImmutableTurns(bTurns, b)),
      delta: { tokens: after.avgTokens - before.avgTokens, cost: after.totalCost - before.totalCost,
        latencyMs: after.avgLatency - before.avgLatency, turns: after.avgTurns - before.avgTurns },
    };
  });
  const left = suiteMetrics(pairs.map(pair => pair.before)), right = suiteMetrics(pairs.map(pair => pair.after));
  const repeated = pairs.length > 0 && pairs.every(pair => pair.a.total > 1 && pair.b.total > 1);
  const talliesA = pairs.map(pair => pair.a), talliesB = pairs.map(pair => pair.b);
  const limits = ({ low, high }: Interval): Interval => ({ low, high });
  return {
    a: a.id, b: b.id,
    metrics: { a: left, b: right, delta: {
      passAt1: right.passAt1 - left.passAt1, avgTokens: right.avgTokens - left.avgTokens,
      totalCost: right.totalCost - left.totalCost, avgLatency: right.avgLatency - left.avgLatency,
      avgTurns: right.avgTurns - left.avgTurns,
    } },
    ...(repeated && { passIntervals: { a: limits(passRate(talliesA)), b: limits(passRate(talliesB)),
      delta: passRateChange(talliesA, talliesB) } }),
    tasks,
  };
}
