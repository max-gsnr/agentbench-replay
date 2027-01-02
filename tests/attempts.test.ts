import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { groupAttempts, passRate, passRateChange, summarizeRun } from '../src/harness/attempts.js';
import { diffRuns } from '../src/harness/diff.js';
import { runEval } from '../src/harness/runner.js';
import { readRun, RunStore } from '../src/harness/store.js';
import type { EvalRun } from '../src/types.js';

const bundled = await readRun('runs/ast-lsp-v2.json');
/** A recording whose attempts at each task pass or fail as listed. */
function recorded(results: Record<string, boolean[]>, id = 'sample'): EvalRun {
  const [template] = bundled.tasks;
  return { ...bundled, id, attempts: Object.values(results)[0].length, tasks: Object.entries(results)
    .flatMap(([taskId, passes]) => passes.map(passed => ({ ...template, taskId, passed }))) };
}
const passes = (passed: number, total: number) => Array.from({ length: total }, (_, i) => i < passed);

test('repeated attempts run the whole selection in turn, each from a fresh workspace', async () => {
  const taskIds = ['cron-next-run', 'semver-range-parser'];
  const run = await runEval('ast-lsp-v2', { taskIds, attempts: 2 });
  assert.equal(run.attempts, 2);
  assert.deepEqual(run.tasks.map(task => task.taskId), [...taskIds, ...taskIds]);
  assert.deepEqual(run.tasks.map(task => task.passed), [true, false, true, false]);
  for (const [first, second] of groupAttempts(run).values()) {
    assert.ok(second.hidden);
    assert.deepEqual(second.turns.map(({ latencyMs, ...turn }) => turn), first.turns.map(({ latencyMs, ...turn }) => turn));
  }
  const { taskCount, attemptCount, passedCount } = summarizeRun(run);
  assert.deepEqual([taskCount, attemptCount, passedCount], [2, 4, 2]);
  for (const attempts of [0, 1.5, 101, NaN]) await assert.rejects(runEval('ast-lsp-v2', { taskIds, attempts }), /Attempts must be/);
});

test('exact limits match published values and never claim certainty', () => {
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 5e-4, actual + ' is not ' + expected);
  // Clopper-Pearson 95% limits.
  for (const [passed, total, low, high] of [[0, 10, 0, .3085], [10, 10, .6915, 1], [5, 10, .1871, .8129], [1, 5, .0051, .7164]]) {
    const interval = passRate([{ passed, total }]);
    near(interval.low, low);
    near(interval.high, high);
  }
  const perfect = Array(8).fill({ passed: 5, total: 5 });
  assert.ok(passRate(perfect).low < .85);
  const change = passRateChange(perfect, perfect);
  assert.ok(change.low < 0 && change.high > 0);
});

test('intervals cover the true pass rate and identical agents rarely appear to differ', () => {
  let state = 42;
  const random = () => { // mulberry32, so that the check is repeatable
    let t = state += 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
  };
  const trials = 2000;
  for (const rates of [Array(8).fill(.5), Array(8).fill(.9), [0, .1, .3, .5, .7, .9, 1, 1], [.5]]) {
    for (const total of [2, 5]) {
      const sample = () => rates.map(rate => ({ total, passed: Array.from({ length: total }, random).filter(x => x < rate).length }));
      const truth = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
      let covered = 0, falseChanges = 0;
      for (let i = 0; i < trials; i++) {
        const a = sample(), { low, high } = passRate(a), change = passRateChange(a, sample());
        covered += Number(low <= truth && truth <= high);
        falseChanges += Number(change.low > 0 || change.high < 0);
      }
      assert.ok(covered / trials > .88, rates + ' × ' + total + ' covered ' + covered / trials);
      assert.ok(falseChanges / trials < .08, rates + ' × ' + total + ' changed ' + falseChanges / trials);
    }
  }
});

test('repeated attempts call a task changed only beyond chance', () => {
  const a = recorded({ up: passes(0, 5), down: passes(5, 5), noisy: passes(2, 5), same: passes(3, 5), good: passes(5, 5), bad: passes(0, 5) });
  const b = recorded({ up: passes(5, 5), down: passes(0, 5), noisy: passes(4, 5), same: passes(3, 5), good: passes(5, 5), bad: passes(0, 5) });
  const diff = diffRuns(a, b);
  assert.deepEqual(diff.tasks.map(task => task.outcome),
    ['improved', 'regressed', 'inconclusive', 'inconclusive', 'both_passed', 'both_failed']);
  assert.deepEqual(diff.tasks[2].attempts, { a: { passed: 2, total: 5 }, b: { passed: 4, total: 5 } });
  assert.ok(diff.passIntervals && diff.tasks.every(task => task.passInterval));

  // One side with a single attempt cannot support a claim, and has no interval.
  const uneven = diffRuns(recorded({ up: [false] }), recorded({ up: passes(5, 5) }));
  assert.equal(uneven.tasks[0].outcome, 'inconclusive');
  assert.equal(uneven.passIntervals, undefined);
  const single = diffRuns(recorded({ up: [false] }), recorded({ up: [true] }));
  assert.equal(single.tasks[0].outcome, 'improved');
  assert.equal(single.tasks[0].passInterval, undefined);
});

test('metrics average attempts within a task so extra attempts add no weight or cost', () => {
  const once = recorded({ one: [true], two: [false] });
  const many = recorded({ one: passes(4, 4), two: passes(0, 4) });
  const { a, b, delta } = diffRuns(once, many).metrics;
  assert.deepEqual(a, b);
  assert.ok(Object.values(delta).every(value => value === 0));
  const lopsided = { ...many, tasks: many.tasks.slice(0, 5) };
  assert.equal(diffRuns(once, lopsided).metrics.b.passAt1, .5);
  const [first, ...rest] = many.tasks;
  const hidden = { passed: true, version: 'x', output: '', unverified: [] };
  const mixed = diffRuns(many, { ...many, tasks: [first, { ...rest[0], hidden }, ...rest.slice(1)] });
  assert.deepEqual(mixed.tasks.map(task => task.mixedScoring), [true, undefined]);
});

test('recordings with missing attempts are rejected', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbench-attempts-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = recorded({ one: passes(1, 2), two: passes(2, 2) }, 'full');
  const path = join(directory, 'full.json');
  await writeFile(path, JSON.stringify(run));
  const [summary] = await new RunStore(directory).list();
  assert.deepEqual([summary.taskCount, summary.attemptCount, summary.passedCount], [2, 4, 3]);
  for (const broken of [{ ...run, tasks: run.tasks.filter(task => task.passed) }, { ...run, attempts: 0 }]) {
    await writeFile(path, JSON.stringify(broken));
    await assert.rejects(readRun(path), /recorded attempts do not match/);
  }
});

test('CLI records attempts and reports the pass rate with its interval', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbench-attempts-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
  const out = join(directory, 'twice.json');
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', cli, 'run',
    '--config', 'ast-lsp-v2', '--task', 'semver-range-parser', ...args]);
  const { stdout } = await run('--attempts', '2', '--out', out);
  assert.match(stdout, /^0\/2 attempts passed/);
  assert.match(stdout, /Pass rate 0%, approximate 95% interval 0% to 84%/);
  assert.match(stdout, /semver-range-parser: 0\/2 attempts passed/);
  assert.equal(JSON.parse(await readFile(out, 'utf8')).attempts, 2);
  for (const value of ['0', '1.5', '101', 'x', '']) {
    await assert.rejects(run('--attempts=' + value), { code: 1, stderr: /--attempts requires a whole number/ });
  }
});
