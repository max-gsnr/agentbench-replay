import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { availableParallelism, cpus } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffRuns } from '../src/harness/diff.js';
import * as current from '../src/harness/runner.js';
import type { EvalRun } from '../src/types.js';

// Compare evidence, elapsed time and recorded agent latency with a separate
// trusted checkout. A faster harness must not change what it says about agents.
const checkout = process.argv[2];
const original = process.argv[3] === '--original';
assert.ok(checkout && (process.argv.length === 3 || process.argv.length === 4 && original), 'Expected <checkout> [--original]');
const revision = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (original) assert.equal(revision, '2e727bce78c57ce82a1a50476d77c30dea2e8cea', 'Expected the original harness');
const reference: typeof current = await import(pathToFileURL(resolve(checkout, 'src/harness/runner.ts')).href);
const trials = 11;

function evidence({ tasks }: EvalRun) {
  // The original native reporter included timings in TAP, changing output,
  // token estimates and cost. Compare shared evidence only in this explicit mode.
  if (original) return tasks.map(({ taskId, title, passed, turns }) => ({
    taskId, title, passed, turns: turns.map(({ step, thought, context, tool, exitCode, diff, testStatus, output }) => {
      const result = tool.name === 'run_tests' ? output.match(/^(?:not )?ok \d+ - .*$/gm) : output;
      if (tool.name === 'run_tests') assert.equal(result?.length, 2);
      return { step, thought, context, tool, exitCode, diff, testStatus, result };
    }),
  }));
  // Hidden results are not agent evidence, and older references lack them.
  return tasks.map(({ latencyMs, hidden, turns, ...task }) => ({
    ...task, turns: turns.map(({ latencyMs, ...turn }) => turn),
  }));
}

async function sample(isReference: boolean) {
  const { runEval } = isReference ? reference : current;
  const start = performance.now();
  const runs = [await runEval('baseline-grep-v1'), await runEval('ast-lsp-v2')] as const;
  const ms = performance.now() - start;
  assert.deepEqual(runs.map(run => run.tasks.filter(task => task.passed).length), [5, 7]);
  const diff = diffRuns(...runs);
  assert.equal(diff.tasks.length, 8);
  const expected = original && isReference ? 'unverified' : 'different';
  assert.ok(diff.tasks.every(task => task.comparison === expected && task.firstDivergence === 2));
  const [grep, ast] = [diff.metrics.a.avgLatency, diff.metrics.b.avgLatency];
  return { ms, agentLatencyMs: { grep, ast, delta: ast - grep }, evidence: runs.map(evidence) };
}

function median(xs: number[]) {
  return xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
}

const control = await sample(true);
assert.deepEqual((await sample(false)).evidence, control.evidence);
type Sample = Awaited<ReturnType<typeof sample>>;
const samples: { referenceFirst: boolean; reference: number; candidate: number;
  agentLatencyMs: { reference: Sample['agentLatencyMs']; candidate: Sample['agentLatencyMs'] } }[] = [];
for (let i = 0; i < trials; i++) {
  const referenceFirst = i % 2 === 0;
  const first = await sample(referenceFirst);
  const second = await sample(!referenceFirst);
  assert.deepEqual(first.evidence, control.evidence);
  assert.deepEqual(second.evidence, control.evidence);
  const [a, b] = referenceFirst ? [first, second] : [second, first];
  samples.push({ referenceFirst, reference: a.ms, candidate: b.ms,
    agentLatencyMs: { reference: a.agentLatencyMs, candidate: b.agentLatencyMs } });
}
const latency = (side: 'reference' | 'candidate') => Object.fromEntries((['grep', 'ast', 'delta'] as const)
  .map(key => [key, median(samples.map(item => item.agentLatencyMs[side][key]))]));

console.log(JSON.stringify({ node: process.version, os: process.platform, cpu: cpus()[0].model,
  reference: revision, evidence: original ? 'historical shared fields' : 'all task fields except latency',
  parallelism: availableParallelism(), warmupPairs: 1, trials,
  medianMs: { reference: median(samples.map(x => x.reference)), candidate: median(samples.map(x => x.candidate)) },
  medianPairedSpeedup: median(samples.map(x => x.reference / x.candidate)),
  candidateWins: samples.filter(x => x.reference > x.candidate).length,
  medianAgentLatencyPerTaskMs: { reference: latency('reference'), candidate: latency('candidate') },
  samples }, null, 2));
