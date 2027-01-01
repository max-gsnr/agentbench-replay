import assert from 'node:assert/strict';
import test from 'node:test';
import { runEval } from '../src/harness/runner.js';
import { Workspace } from '../src/harness/tools.js';
import { suite } from '../src/tasks/suite.js';

function tap(output: string) {
  return output.split('\n').filter(line => /^(TAP version |(?:not )?ok \d+ - |# (?:tests|pass|fail) )/.test(line));
}

test('bundled VM runs preserve native TAP outcomes, test names and counts', async () => {
  const env = process.env.AGENTBENCH_SUBPROCESS_TESTS;
  try {
    for (const config of ['baseline-grep-v1', 'ast-lsp-v2'] as const) {
      process.env.AGENTBENCH_SUBPROCESS_TESTS = '1';
      const native = await runEval(config);
      delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
      const fast = await runEval(config);
      assert.equal(fast.tasks.filter(task => task.passed).length, config === 'baseline-grep-v1' ? 5 : 7);
      for (const [index, task] of fast.tasks.entries()) {
        const reference = native.tasks[index];
        assert.equal(task.taskId, reference.taskId);
        assert.equal(task.passed, reference.passed, task.taskId);
        const actual = task.turns.at(-1)!;
        const expected = reference.turns.at(-1)!;
        assert.equal(actual.exitCode, expected.exitCode, task.taskId);
        assert.deepEqual(tap(actual.output), tap(expected.output), task.taskId);
        assert.match(actual.output, /^# tests 2$/m, task.taskId);
        if (['json-patch-rfc6902', 'ast-import-resolver'].includes(task.taskId)) {
          assert.match(actual.output, /^# duration_ms /m, task.taskId);
        } else {
          assert.doesNotMatch(actual.output, /^# duration_ms /m, task.taskId);
        }
        assert.match(expected.output, /^# duration_ms /m, task.taskId);
        assert.deepEqual(task.turns.filter(turn => turn.tool.name === 'lsp_diagnostics').map(turn => [turn.exitCode, turn.output]),
          reference.turns.filter(turn => turn.tool.name === 'lsp_diagnostics').map(turn => [turn.exitCode, turn.output]));
      }
    }
  } finally {
    if (env === undefined) delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
    else process.env.AGENTBENCH_SUBPROCESS_TESTS = env;
  }
});

test('uncertified bytes retain native ESM diagnostics and native test execution', async () => {
  const workspace = await Workspace.create(suite[0], true);
  try {
    await workspace.run('apply_edit', { file: 'main.mjs', match: 'return entry.value;', replacement: 'return (' });
    const diagnostics = await workspace.run('lsp_diagnostics', {});
    assert.equal(diagnostics.exitCode, 1);
    assert.match(diagnostics.output, /SyntaxError:/);
    const result = await workspace.run('run_tests', {});
    assert.equal(result.testStatus, 'failed');
    assert.match(result.output, /^# duration_ms /m);
  } finally {
    await workspace.close();
  }
});
