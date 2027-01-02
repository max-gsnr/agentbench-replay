import assert from 'node:assert/strict';
import { availableParallelism, cpus } from 'node:os';
import { diffRuns } from '../src/harness/diff.js';
import { runEval, runScriptedPair } from '../src/harness/runner.js';
import type { EvalRun } from '../src/types.js';

const trials = 25;
for (const key of ['AGENTBENCH_SUBPROCESS_TESTS', 'AGENTBENCH_COLD_TEST_WORKERS', 'AGENTBENCH_WORKER_TYPESCRIPT']) {
  assert.notEqual(process.env[key], '1', 'Unset ' + key + ' before measuring');
}

function evidence({ tasks }: EvalRun) {
  return tasks.map(({ latencyMs, turns, ...task }) => ({
    ...task, turns: turns.map(({ latencyMs, ...turn }) => turn),
  }));
}

async function sample(workers: boolean, concurrent: boolean) {
  if (workers) process.env.AGENTBENCH_FIXTURE_WORKERS = '1';
  else delete process.env.AGENTBENCH_FIXTURE_WORKERS;
  const start = performance.now();
  const runs = concurrent ? await runScriptedPair() :
    [await runEval('baseline-grep-v1'), await runEval('ast-lsp-v2')] as const;
  const ms = performance.now() - start;
  assert.deepEqual(runs.map(run => run.tasks.filter(task => task.passed).length), [5, 7]);
  const diff = diffRuns(...runs);
  assert.equal(diff.tasks.length, 8);
  assert.ok(diff.tasks.every(task => task.comparison === 'different' && task.firstDivergence === 2));
  return { ms, evidence: runs.map(evidence) };
}

function median(xs: number[]) {
  return xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
}

async function compare(concurrent: boolean) {
  const samples = [];
  const control = await sample(true, concurrent);
  assert.deepEqual((await sample(false, concurrent)).evidence, control.evidence);
  for (let i = 0; i < trials; i++) {
    const workersFirst = i % 2 === 0;
    const first = await sample(workersFirst, concurrent);
    const second = await sample(!workersFirst, concurrent);
    assert.deepEqual(first.evidence, control.evidence);
    assert.deepEqual(second.evidence, control.evidence);
    const [workers, vm] = workersFirst ? [first.ms, second.ms] : [second.ms, first.ms];
    samples.push({ workersFirst, workers, vm });
  }
  return {
    medianMs: { workers: median(samples.map(x => x.workers)), vm: median(samples.map(x => x.vm)) },
    medianPairedSpeedup: median(samples.map(x => x.workers / x.vm)),
    vmWins: samples.filter(x => x.workers > x.vm).length,
    samples,
  };
}

console.log(JSON.stringify({ node: process.version, os: process.platform, cpu: cpus()[0].model,
  parallelism: availableParallelism(), warmupPairs: 1, trials,
  sequential: await compare(false), concurrent: await compare(true) }, null, 2));
