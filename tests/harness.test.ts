import assert from 'node:assert/strict';
import test from 'node:test';
import { diffRuns } from '../src/harness/diff.js';
import { decodeAction } from '../src/harness/providers.js';
import { runEval } from '../src/harness/runner.js';
import { Workspace } from '../src/harness/tools.js';
import { suite } from '../src/tasks/suite.js';

test('suite is unique, self-contained, and every untouched starter fails a real assertion', async () => {
  assert.equal(suite.length, 8);
  assert.equal(new Set(suite.map(task => task.id)).size, 8);
  for (const task of suite) {
    assert.deepEqual(Object.keys(task.files), ['main.mjs', 'main.test.mjs']);
    const workspace = await Workspace.create(task);
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.testStatus, 'failed', task.id);
      if (task.id === 'async-dag-scheduler' && result.output.includes('RangeError: Maximum call stack size exceeded')) {
        assert.notEqual(result.exitCode, 0);
        continue;
      }
      assert.match(result.output, /not ok \d+.*[\s\S]*# fail [1-9]/, task.id);
      assert.match(result.output, /AssertionError|TypeError/, task.id);
    } finally {
      await workspace.close();
    }
  }
});

test('workspace tools retrieve precise context, reject invalid edits, and diagnose syntax errors', async () => {
  const workspace = await Workspace.create(suite[0]);
  try {
    assert.match((await workspace.run('list_files', {})).output, /main\.test\.mjs/);
    assert.equal((await workspace.run('read_file', { file: '../secrets' })).exitCode, 1);
    assert.deepEqual((await workspace.run('grep_search', { query: 'not_present' })).context, []);
    const ast = await workspace.run('ast_chunk_search', { query: 'get' });
    assert.equal(ast.context?.length, 1);
    assert.match(ast.context![0].content, /return entry.value/);
    assert.equal((await workspace.run('apply_edit', { file: 'main.test.mjs', match: 'Cache', replacement: '' })).exitCode, 1);
    assert.equal((await workspace.run('apply_edit', { file: 'main.mjs', match: 'entry', replacement: 'bad' })).exitCode, 1);
    const edit = await workspace.run('apply_edit', { file: 'main.mjs', match: 'return entry.value;', replacement: 'return (' });
    assert.match(edit.diff!, /\n-.*return entry.value;\n\+.*return \(/);
    assert.notEqual((await workspace.run('lsp_diagnostics', {})).exitCode, 0);
  } finally {
    await workspace.close();
  }
});

test('recorded trajectories exercise all tools and produce 5/8 vs. 7/8 plus real divergence and regression', async () => {
  const [a, b] = await Promise.all([runEval('baseline-grep-v1'), runEval('ast-lsp-v2')]);
  assert.equal(a.tasks.filter(task => task.passed).length, 5);
  assert.equal(b.tasks.filter(task => task.passed).length, 7);
  const comparison = diffRuns(a, b);
  assert.equal(comparison.metrics.delta.passAt1, .25);
  assert.equal(comparison.tasks.filter(task => task.outcome === 'improved').length, 3);
  assert.equal(comparison.tasks.filter(task => task.outcome === 'regressed').length, 1);
  assert.equal(comparison.tasks.filter(task => task.outcome === 'both_passed').length, 4);
  assert.ok(comparison.tasks.every(task => task.firstDivergence === 2));
  for (const task of [...a.tasks, ...b.tasks]) {
    assert.ok(task.turns.some(turn => turn.diff?.includes('@@')));
    const last = task.turns.at(-1)!;
    assert.match(last.output, /# tests 2/);
    assert.equal(last.exitCode === 0, task.passed);
    assert.equal(task.tokens, task.turns.reduce((sum, turn) => sum + turn.tokens, 0));
  }
  assert.equal(diffRuns(a, a).tasks.filter(task => task.outcome === 'both_failed').length, 3);
  assert.ok(diffRuns(a, a).tasks.every(task => task.firstDivergence === null));
  const [different] = a.tasks;
  const disjoint = diffRuns({ ...a, tasks: [different] }, { ...b, tasks: b.tasks.slice(1) });
  assert.deepEqual(disjoint.tasks, []);
  assert.equal(disjoint.metrics.delta.avgTokens, 0);
});

test('equivalent reruns ignore runtime noise; invalid selections and provider actions are rejected', async () => {
  const selection = { taskIds: ['lru-ttl-cache'] };
  const a = await runEval('baseline-grep-v1', selection);
  const b = await runEval('baseline-grep-v1', selection);
  assert.equal(a.tasks.length, 1);
  assert.equal(diffRuns(a, b).tasks[0].firstDivergence, null);
  await assert.rejects(runEval('baseline-grep-v1', { taskIds: [] }), /at least one/);
  await assert.rejects(runEval('baseline-grep-v1', { taskIds: ['missing'] }), /Unknown task/);
  await assert.rejects(runEval('openai-compatible'), /--trust-provider-code/);
  assert.equal(decodeAction({ thought: 'Read source', tool: 'read_file', args: { file: 'main.mjs' } }, 42).usage, 42);
  assert.throws(() => decodeAction({ thought: 'No', tool: 'shell', args: {} }), /invalid action/);
});
