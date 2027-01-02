import assert from 'node:assert/strict';
import { once } from 'node:events';
import { availableParallelism } from 'node:os';
import { readFile } from 'node:fs/promises';
import { createTwoFilesPatch } from 'diff';
import { diffRuns } from '../src/harness/diff.js';
import { runEval, runScriptedPair } from '../src/harness/runner.js';
import { RunStore } from '../src/harness/store.js';
import { Workspace } from '../src/harness/tools.js';
import { createApp } from '../src/server/index.js';
import { scriptedEdit, suite } from '../src/tasks/suite.js';
import { compileFixture } from '../src/harness/fixture-vm.js';
import type { EvalRun } from '../src/types.js';
import { profileAstWorker } from './bench-ast-worker.js';

const store = new RunStore('runs');
const a = 'baseline-grep-v1';
const b = 'ast-lsp-v2';
const left = await store.get(a);
const right = await store.get(b);
assert.ok(left && right && left.tasks.length === 8 && right.tasks.length === 8);
const results: Record<string, { medianMs: number; samplesMs: number[] }> = {};
const evalWork: Record<string, number[]> = {};
const evalCalls: Record<string, number[]> = {};
const baseline = JSON.parse(await readFile(new URL('./bench-baseline.json', import.meta.url), 'utf8')) as Record<string, number>;
const iteration1 = JSON.parse(await readFile(new URL('./bench-iteration1.json', import.meta.url), 'utf8')) as Record<string, number>;

function median(values: number[]) {
  return values.slice().sort((x, y) => x - y)[Math.floor(values.length / 2)];
}

function recordWork(runs: EvalRun[]) {
  const totals: Record<string, number> = {};
  const calls: Record<string, number> = {};
  for (const run of runs) {
    for (const task of run.tasks) {
      for (const turn of task.turns) {
        totals[turn.tool.name] = (totals[turn.tool.name] ?? 0) + turn.latencyMs;
        calls[turn.tool.name] = (calls[turn.tool.name] ?? 0) + 1;
      }
    }
  }
  for (const [tool, ms] of Object.entries(totals)) (evalWork[tool] ??= []).push(ms);
  for (const [tool, count] of Object.entries(calls)) (evalCalls[tool] ??= []).push(count);
}

async function measure(name: string, samples: number, batch: number, work: () => unknown) {
  const time = async () => {
    const start = performance.now();
    for (let i = 0; i < batch; i++) await work();
    return (performance.now() - start) / batch;
  };
  await time();
  const values = [];
  for (let i = 0; i < samples; i++) values.push(await time());
  results[name] = { medianMs: median(values), samplesMs: values };
}

const server = createApp({ webDir: 'web/public' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
async function get(path: string) {
  const response = await fetch('http://127.0.0.1:' + (address as { port: number }).port + path);
  assert.equal(response.status, 200);
  return response.json();
}
try {
  await measure('eval both suites', 5, 1, async () => {
    const baselineRun = await runEval(a);
    const astRun = await runEval(b);
    assert.equal(baselineRun.tasks.filter(task => task.passed).length, 5);
    assert.equal(astRun.tasks.filter(task => task.passed).length, 7);
    recordWork([baselineRun, astRun]);
  });
  await measure('eval concurrent scripted pair', 5, 1, async () => {
    const [baselineRun, astRun] = await runScriptedPair();
    assert.equal(baselineRun.tasks.filter(task => task.passed).length, 5);
    assert.equal(astRun.tasks.filter(task => task.passed).length, 7);
  });
  await measure('diffRuns', 11, 500, () => diffRuns(left, right));
  await measure('store list', 11, 20, () => store.list());
  await measure('store get', 11, 20, () => store.get(a));
  await measure('HTTP runs', 11, 20, () => get('/api/runs'));
  await measure('HTTP diff', 11, 20, () => get('/api/diff?a=' + a + '&b=' + b));
  await measure('HTTP run', 11, 20, () => get('/api/runs/' + a));
  await measure('HTTP static', 11, 20, async () => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/favicon.svg');
    assert.equal(response.status, 200);
    return response.arrayBuffer();
  });
  const fixture = suite[0];
  const edits = scriptedEdit(fixture.id, a).edits;
  const before = fixture.files['main.mjs'];
  const after = edits.reduce((source, edit) => source.replace(edit.match, () => edit.replacement), before);
  const query = scriptedEdit(fixture.id, b).query;
  const workspace = await Workspace.create(fixture, true);
  try {
    await measure('isolated AST lookup', 11, 20, async () => {
      assert.equal((await workspace.run('ast_chunk_search', { query })).exitCode, 0);
    });
    await measure('scripted starter syntax check', 11, 1, async () => {
      assert.equal((await workspace.run('lsp_diagnostics', {})).exitCode, 0);
    });
    await measure('scripted starter fixture test', 11, 1, async () => {
      assert.equal((await workspace.run('run_tests', {})).testStatus, 'failed');
    });
    for (const edit of edits) assert.equal((await workspace.run('apply_edit', { file: 'main.mjs', ...edit })).exitCode, 0);
    await measure('scripted syntax check', 11, 20, async () => {
      assert.equal((await workspace.run('lsp_diagnostics', {})).exitCode, 0);
    });
    await measure('scripted fixture test', 11, 20, async () => {
      assert.equal((await workspace.run('run_tests', {})).testStatus, 'passed');
    });
    const subprocess = process.env.AGENTBENCH_SUBPROCESS_TESTS;
    try {
      process.env.AGENTBENCH_SUBPROCESS_TESTS = '1';
      await measure('scripted syntax check (native reference)', 11, 1, async () => {
        assert.equal((await workspace.run('lsp_diagnostics', {})).exitCode, 0);
      });
      await measure('scripted fixture test (native reference)', 11, 1, async () => {
        assert.equal((await workspace.run('run_tests', {})).testStatus, 'passed');
      });
    } finally {
      if (subprocess === undefined) delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
      else process.env.AGENTBENCH_SUBPROCESS_TESTS = subprocess;
    }
  } finally {
    await workspace.close();
  }
  await measure('workspace create + close', 11, 10, async () => {
    const workspace = await Workspace.create(fixture);
    await workspace.close();
  });
  const hostFixture = suite.find(task => task.id === 'ast-import-resolver')!;
  const hostWorkspace = await Workspace.create(hostFixture, true);
  try {
    for (const edit of scriptedEdit(hostFixture.id, b).edits) {
      assert.equal((await hostWorkspace.run('apply_edit', { file: 'main.mjs', ...edit })).exitCode, 0);
    }
    await measure('AST resolver fixture test', 11, 1, async () => {
      assert.equal((await hostWorkspace.run('run_tests', {})).testStatus, 'passed');
    });
    const previous = process.env.AGENTBENCH_SUBPROCESS_TESTS;
    try {
      process.env.AGENTBENCH_SUBPROCESS_TESTS = '1';
      await measure('AST resolver fixture test (native reference)', 11, 1, async () => {
        assert.equal((await hostWorkspace.run('run_tests', {})).testStatus, 'passed');
      });
    } finally {
      if (previous === undefined) delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
      else process.env.AGENTBENCH_SUBPROCESS_TESTS = previous;
    }
  } finally {
    await hostWorkspace.close();
  }
  await measure('fixture translation + V8 compilation', 11, 100, () => compileFixture(after, 'main.mjs'));
  await measure('patch generation', 11, 100, () => createTwoFilesPatch('a/main.mjs', 'b/main.mjs', before, after, '', ''));
  await measure('HTTP empty favicon round trip', 11, 20, async () => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/favicon.ico');
    assert.equal(response.status, 204);
    await response.arrayBuffer();
  });
  console.log(JSON.stringify({
    node: process.version,
    parallelism: availableParallelism(),
    subprocessOnly: process.env.AGENTBENCH_SUBPROCESS_TESTS === '1',
    fixtureWorkers: process.env.AGENTBENCH_FIXTURE_WORKERS === '1',
    coldTestWorkers: process.env.AGENTBENCH_COLD_TEST_WORKERS === '1',
    workerLoadsTypeScript: process.env.AGENTBENCH_WORKER_TYPESCRIPT === '1',
    results: Object.fromEntries(Object.entries(results).map(([name, timings]) => [name, {
      ...timings, ...(baseline[name] ? { baselineMedianMs: baseline[name], speedup: baseline[name] / timings.medianMs } : {}),
      ...(iteration1[name] ? { iteration1MedianMs: iteration1[name], speedupVsIteration1: iteration1[name] / timings.medianMs } : {}),
    }])),
    medianSummedToolMs: Object.fromEntries(Object.entries(evalWork).map(([tool, [_, ...samples]]) => [tool, median(samples)])),
    medianToolCalls: Object.fromEntries(Object.entries(evalCalls).map(([tool, [_, ...samples]]) => [tool, median(samples)])),
    astWorkerProfile: await profileAstWorker(),
  }, null, 2));
} finally {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
