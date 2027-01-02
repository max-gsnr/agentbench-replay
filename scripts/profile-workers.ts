// Diagnostic run only. Time the bundled workers inside real suites, without shipping
// instrumentation in the reporter or sending telemetry through its record channel.
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { availableParallelism, cpus } from 'node:os';
import threads, { Worker, type WorkerOptions } from 'node:worker_threads';
import { runEval } from '../src/harness/runner.js';
import { reporterSource } from '../src/harness/test-reporter.js';
import type { EvalRun } from '../src/types.js';

const configs = ['baseline-grep-v1', 'ast-lsp-v2'] as const;
const phases = ['bootstrap', 'wait', 'testsAndReport', 'failure', 'projection', 'brand', 'headers',
  'authentication', 'encoding', 'parserWait', 'failures', 'brandChecks', 'resolver', 'wall'] as const;
const prefix = 'data:text/javascript,';
let instrumented: URL | undefined;
const readings: Float64Array[] = [];

function instrument(entry: URL) {
  const script = decodeURIComponent(entry.href.slice(prefix.length));
  assert.ok(script.startsWith(reporterSource));
  let source = script;
  function replace(anchor: string, replacement: string) {
    assert.equal(source.split(anchor).length, 2, 'Expected one timing anchor: ' + anchor);
    source = source.replace(anchor, () => replacement);
  }
  const receive = "const [{ file, parser }] = await once(parentPort, 'message');";
  replace(receive, `
    const m = workerData;
    const time = (fn, slot, count) => (...args) => {
      if (count) m[count]++;
      const start = performance.now();
      try { return fn(...args); } finally { m[slot] += performance.now() - start; }
    };
    describeFailure = time(describeFailure, 3, 10);
    unsupportedBrand = time(unsupportedBrand, 5, 11);
    captureHeadersProbe = time(captureHeadersProbe, 6);
    matchesGeneratedMessage = time(matchesGeneratedMessage, 7);
    const ready = performance.now();
    m[0] = ready - m[0];
    ${receive}
    const received = performance.now();
    m[1] = received - ready;
    m[12] = Number(!!parser);
  `);
  replace('const wrapper = project(error);', 'const wrapper = time(project, 4)(error);');
  replace('if (unwrap) {', 'const encodingStart = performance.now(); if (unwrap) {');
  replace('for (const reason of reasons)', 'm[8] += performance.now() - encodingStart; for (const reason of reasons)');
  replace('port.postMessage({ file, source });', 'const rpcStart = performance.now(); port.postMessage({ file, source });');
  replace('Atomics.wait(signal, 0, 0);', 'Atomics.wait(signal, 0, 0); m[9] += performance.now() - rpcStart;');
  return new URL(prefix + encodeURIComponent(source + '\nm[2] = performance.now() - received;'));
}

// Only the CLI process swaps the binding, only for the certified fixture data URL.
// Shared counters are read after exit. Test bytes, parser RPC and callbacks are untouched.
class MeasuredWorker extends Worker {
  constructor(entry: URL, options: WorkerOptions) {
    assert.equal(options.workerData, true);
    assert.ok(entry.href.startsWith(prefix));
    instrumented ??= instrument(entry);
    const values = new Float64Array(new SharedArrayBuffer(phases.length * Float64Array.BYTES_PER_ELEMENT));
    readings.push(values);
    const start = values[0] = performance.now();
    super(instrumented, { ...options, workerData: values });
    this.once('exit', () => { values[13] = performance.now() - start; });
  }
}

function evidence(run: EvalRun) {
  return run.tasks.map(({ latencyMs, turns, ...task }) => ({
    ...task, turns: turns.map(({ latencyMs, ...turn }) => turn),
  }));
}

for (const key of ['AGENTBENCH_SUBPROCESS_TESTS', 'AGENTBENCH_WORKER_TYPESCRIPT', 'AGENTBENCH_COLD_TEST_WORKERS']) {
  assert.notEqual(process.env[key], '1', 'Unset ' + key + ' for profiling');
}
process.env.AGENTBENCH_FIXTURE_WORKERS = '1';
const controls = [];
for (const config of configs) controls.push(evidence(await runEval(config)));
const samples: Record<string, number[][]> = {};
threads.Worker = MeasuredWorker;
syncBuiltinESMExports();
try {
  for (let iteration = -1; iteration < 11; iteration++) {
    for (const [index, config] of configs.entries()) {
      readings.length = 0;
      assert.deepEqual(evidence(await runEval(config)), controls[index]);
      assert.equal(readings.length, 2);
      assert.deepEqual(readings.map(row => row[12]).sort(), [0, 1]);
      for (const row of readings) {
        assert.equal(row[10], index === 0 ? 1 : 0);
        const task = row[12] ? 'ast-import-resolver' : 'json-patch-rfc6902';
        if (iteration >= 0) (samples[config + '/' + task] ??= []).push(Array.from(row, n => +n.toFixed(5)));
      }
    }
  }
} finally {
  threads.Worker = Worker;
  syncBuiltinESMExports();
}
const median = (rows: number[][], col: number) => rows.map(row => row[col]).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
const medians = Object.fromEntries(Object.entries(samples).map(([name, rows]) =>
  [name, Object.fromEntries(phases.map((key, col) => [key, median(rows, col)]))]));
console.log(JSON.stringify({ node: process.version, os: process.platform, cpu: cpus()[0].model,
  parallelism: availableParallelism(), warmups: 1, unit: 'ms except failures, brandChecks and resolver flag',
  phases, medians, samples }));
