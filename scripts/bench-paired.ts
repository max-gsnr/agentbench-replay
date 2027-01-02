import assert from 'node:assert/strict';
import { availableParallelism, cpus } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffRuns } from '../src/harness/diff.js';
import * as current from '../src/harness/runner.js';
import type { EvalRun } from '../src/types.js';

// Optionally compare the same schedule against a separate trusted checkout.
const checkout = process.argv[2];
const referenceRunner: typeof current = checkout
  ? await import(pathToFileURL(resolve(checkout, 'src/harness/runner.ts')).href)
  : current;
const trials = 25;
for (const key of ['AGENTBENCH_SUBPROCESS_TESTS', 'AGENTBENCH_COLD_TEST_WORKERS', 'AGENTBENCH_WORKER_TYPESCRIPT']) {
  assert.notEqual(process.env[key], '1', 'Unset ' + key + ' before measuring');
}

function evidence({ tasks }: EvalRun) {
  return tasks.map(({ latencyMs, turns, ...task }) => ({
    ...task, turns: turns.map(({ latencyMs, ...turn }) => turn),
  }));
}

async function sample(isReference: boolean, concurrent: boolean) {
  const { runEval, runScriptedPair } = isReference ? referenceRunner : current;
  if (isReference && !checkout) process.env.AGENTBENCH_FIXTURE_WORKERS = '1';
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
    const referenceFirst = i % 2 === 0;
    const first = await sample(referenceFirst, concurrent);
    const second = await sample(!referenceFirst, concurrent);
    assert.deepEqual(first.evidence, control.evidence);
    assert.deepEqual(second.evidence, control.evidence);
    const [reference, candidate] = referenceFirst ? [first.ms, second.ms] : [second.ms, first.ms];
    samples.push({ referenceFirst, reference, candidate });
  }
  return {
    medianMs: { reference: median(samples.map(x => x.reference)), candidate: median(samples.map(x => x.candidate)) },
    medianPairedSpeedup: median(samples.map(x => x.reference / x.candidate)),
    candidateWins: samples.filter(x => x.reference > x.candidate).length,
    samples,
  };
}

console.log(JSON.stringify({ node: process.version, os: process.platform, cpu: cpus()[0].model,
  reference: checkout ? 'checkout' : 'fixture workers', parallelism: availableParallelism(), warmupPairs: 1, trials,
  sequential: await compare(false), concurrent: await compare(true) }, null, 2));
