import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runFixture } from '../src/harness/fixture-vm.js';
import { diffRuns, freezeLoadedRecording } from '../src/harness/diff.js';
import { decodeAction } from '../src/harness/providers.js';
import { runEval, runScriptedPair } from '../src/harness/runner.js';
import { readRun } from '../src/harness/store.js';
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

test('noisy test runs use the complete TAP summary while capping trace output', async () => {
  const noisy = "import test from 'node:test';\nconsole.log('x'.repeat(100_000));\n";
  for (const [name, source, expected] of [
    ['passing', "test('passes', () => {});", 'passed'],
    ['failing', "test('fails', () => { throw new Error('fixture failure'); });", 'failed'],
    ['none executed', "test.skip('skipped', () => {});", 'failed'],
  ]) {
    const workspace = await Workspace.create({
      ...suite[0], files: { ...suite[0].files, 'main.test.mjs': noisy + source },
    });
    try {
      const result = await workspace.run('run_tests', {});
      assert.match(result.output, /\[output truncated\]/, name);
      assert.match(result.output, /^# tests 1$/m, name);
      assert.match(result.output, /^(?:not )?ok 1 - /m, name);
      assert.equal(result.testStatus, expected, name);
      assert.equal(result.exitCode === 0, expected === 'passed', name);
    } finally {
      await workspace.close();
    }
  }
});

test('recorded trajectories exercise all tools and produce 5/8 vs. 7/8 plus real divergence and regression', async () => {
  const [a, b] = await Promise.all([runEval('baseline-grep-v1'), runEval('ast-lsp-v2')]);
  assert.equal(a.tasks.filter(task => task.passed).length, 5);
  assert.equal(b.tasks.filter(task => task.passed).length, 7);
  assert.deepEqual(a.tasks.map(task => task.taskId), suite.map(task => task.id));
  assert.deepEqual(b.tasks.map(task => task.taskId), suite.map(task => task.id));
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

test('bundled native TAP and fresh reruns agree on the first divergence for every task', async () => {
  const config = 'baseline-grep-v1';
  const [bundled, fresh] = await Promise.all([readRun('runs/' + config + '.json'), runEval(config)]);
  const comparison = diffRuns(bundled, fresh);
  assert.deepEqual(comparison.tasks.map(task => [task.taskId, task.firstDivergence]), suite.map(task => [task.id, null]));
});

test('concurrent scripted pair preserves the sequential results and metrics', async () => {
  const [baseline, ast] = await runScriptedPair();
  assert.deepEqual([baseline.config.id, ast.config.id], ['baseline-grep-v1', 'ast-lsp-v2']);
  for (const run of [baseline, ast]) {
    const serial = await runEval(run.config.id);
    const withoutWallClock = (tasks: typeof run.tasks) => tasks.map(({ latencyMs: _, turns, ...task }) => ({
      ...task, turns: turns.map(({ latencyMs: _, ...turn }) => turn),
    }));
    assert.deepEqual(withoutWallClock(run.tasks), withoutWallClock(serial.tasks));
  }
});

test('cached starter trees never hide a workspace edit', async () => {
  const workspace = await Workspace.create(suite[0], true);
  try {
    const search = (query: string) => workspace.run('ast_chunk_search', { query });
    const prior = await search('get');
    assert.match(prior.output, /get\(/);
    assert.deepEqual(await search('get'), prior);
    const edit = await workspace.run('apply_edit', { file: 'main.mjs', match: '  get(key) {', replacement: '  fetchEntry(key) {' });
    assert.equal(edit.exitCode, 0);
    assert.equal((await search('get')).output, 'No matching declarations');
    assert.match((await search('fetchEntry')).output, /fetchEntry\(/);
  } finally { await workspace.close(); }
});

test('test signatures detect changed TAP results and test execution errors', async () => {
  const bundled = await readRun('runs/baseline-grep-v1.json');
  const [task] = bundled.tasks;
  const turn = task.turns.at(-1)!;
  const original = { ...bundled, tasks: [task] };
  const firstDivergence = (changes: Partial<typeof turn>) => diffRuns(original, {
    ...original, tasks: [{ ...task, turns: [...task.turns.slice(0, -1), { ...turn, ...changes }] }],
  }).tasks[0].firstDivergence;
  assert.equal(firstDivergence({ output: turn.output.replace(/^ok 1 - /m, 'not ok 1 - ') }), turn.step);
  assert.equal(firstDivergence({ output: '[output truncated]' }), turn.step);
  assert.equal(firstDivergence({ exitCode: 124 }), turn.step);
  assert.equal(firstDivergence({ testStatus: 'failed' }), turn.step);
});

test('replay detects changed assertion data with the same failing test name', async () => {
  const bundled = await readRun('runs/ast-lsp-v2.json');
  const task = bundled.tasks.find(({ passed }) => !passed)!;
  const turn = task.turns.at(-1)!;
  assert.match(turn.output, /^  actual: true$/m);
  const original = { ...bundled, tasks: [task] };
  const comparison = (output: string) => diffRuns(original, {
    ...original, tasks: [{ ...task, turns: [...task.turns.slice(0, -1), { ...turn, output }] }],
  }).tasks[0].firstDivergence;
  assert.equal(comparison(turn.output.replace(/^  actual: true$/m, '  actual: false')), turn.step);
  assert.equal(comparison(turn.output.replace(/duration_ms: [\d.]+/g, 'duration_ms: 300')
    .replace(/(    at .*?)node:internal/g, '$1runtime')), null);
});

test('replay detects native console output that resembles TAP comments', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const turn = task.turns.at(-1)!;
  const log = async (message: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': `import test from 'node:test';\ntest('same test', () => console.log(${JSON.stringify(message)}));\n`,
    } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.testStatus, 'passed');
      assert.ok(result.output.includes(message));
      return { ...run, tasks: [{ ...task, turns: [...task.turns.slice(0, -1), { ...turn, ...result }] }] };
    } finally { await workspace.close(); }
  };
  for (const prefix of ['# ordinary', '# Subtest:', '# duration_ms ', '# duration_ms:']) {
    const [left, right] = await Promise.all([log(prefix + '1'), log(prefix + '2')]);
    assert.equal(diffRuns(left, right).tasks[0].firstDivergence, turn.step, prefix);
  }
  const captured = (value: string) => ({
    ...run, tasks: [{ ...task, turns: [...task.turns.slice(0, -1), { ...turn,
      output: `TAP version 13\n# todo 0\n# duration_ms ${value}\nordinary output follows\n`,
    }] }],
  });
  assert.equal(diffRuns(captured('1'), captured('2')).tasks[0].firstDivergence, turn.step);
});

test('replay ignores Node TAP runtime fields but preserves assertion details at either indentation', async () => {
  const run = await readRun('runs/ast-lsp-v2.json');
  const task = run.tasks.find(({ passed }) => !passed)!;
  const turn = task.turns.at(-1)!;
  const recording = (output: string) => ({
    ...run, tasks: [{ ...task, turns: [...task.turns.slice(0, -1), { ...turn, output }] }],
  });
  const output = [
    'TAP version 13',
    'not ok 1 - checks result',
    '  ---',
    '  duration_ms: 1.5',
    "  type: 'test'",
    "  location: '/tmp/workspace-a/main.test.mjs:4:1'",
    '  error: |-',
    '    different values',
    '  expected: 3',
    '  actual:',
    "    location: 'unexpected value'",
    '  stack: |-',
    '    at TestContext.run (/tmp/workspace-a/main.test.mjs:7:10)',
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');
  const runtimeOnly = output.replace('1.5', '300').replace("'test'", "'suite'")
    .replaceAll('workspace-a', 'workspace-b').replace('TestContext.run', 'TestContext.other');
  const deeperIndent = (tap: string) => tap.replace(/^  (?!---$|\.\.\.$)(?=\S|  )/gm, '    ');
  for (const format of [(tap: string) => tap, deeperIndent]) {
    const firstDivergence = (other: string) =>
      diffRuns(recording(format(output)), recording(format(other))).tasks[0].firstDivergence;
    assert.equal(firstDivergence(runtimeOnly), null);
    assert.equal(firstDivergence(runtimeOnly.replace('unexpected value', 'other actual value')), turn.step);
    assert.equal(firstDivergence(runtimeOnly.replace('expected: 3', 'expected: 4')), turn.step);
    assert.equal(firstDivergence(runtimeOnly.replace('different values', 'different error')), turn.step);
  }
});

test('structured replay preserves generated reporter-like output and ignores real reporter runtime fields', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const original = run.tasks[0];
  const record = async (stdout: string, stderr: string, delay = 0, offset = '', actual = 2) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': offset + `import test from 'node:test';
import assert from 'node:assert/strict';
test('same assertion', async () => {
  process.stdout.write(${JSON.stringify(stdout)});
  process.on('exit', () => process.stderr.write(${JSON.stringify(stderr)}));
  await new Promise(resolve => setTimeout(resolve, ${delay}));
  assert.equal(${actual}, 7);
});`,
    } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.testStatus, 'failed');
      assert.equal(result.testOutput?.stdout, stdout.slice(0, 48_000));
      assert.equal(result.testOutput?.stderr, stderr);
      assert.match(result.testOutput!.report, new RegExp('actual: ' + actual));
      const turn = { ...original.turns.at(-1)!, ...result };
      return { ...run, tasks: [{ ...original, turns: [turn] }] };
    } finally { await workspace.close(); }
  };
  const pieces = ['TAP version 13', '# Subtest: same assertion', '# duration_ms 1.23', 'ok 1',
    'not ok 1', '---', '  duration_ms: 7', '  stack: value', '...', '# todo 0', ' ', '\r', '\0', '🙂'];
  let seed = 73;
  const generated = () => Array.from({ length: 24 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return pieces[seed % pieces.length];
  }).join('\n');
  const compare = (a: Awaited<ReturnType<typeof record>>, b: Awaited<ReturnType<typeof record>>) =>
    diffRuns(a, b).tasks[0].firstDivergence;
  const yaml = 'TAP version 13\n---\n  duration_ms: 1\n  stack: value\n...\n';
  for (const [stdout, stderr] of [[yaml, 'late stderr\n'], ['', ''], ...Array.from({ length: 5 }, () => [generated(), generated()])]) {
    const [base, rerun, changedOut, changedErr] = await Promise.all([
      record(stdout, stderr), record(stdout, stderr, 19, '\n\n'),
      record(stdout + '\n', stderr), record(stdout, stderr + ' '),
    ]);
    assert.equal(compare(base, rerun), null);
    assert.equal(compare(base, changedOut), 1);
    assert.equal(compare(base, changedErr), 1);
  }
  const [first, changedYaml, changedAssertion, truncated, changedTail] = await Promise.all([
    record(yaml, ''), record(yaml.replace(': 1', ': 2').replace('value', 'other'), ''),
    record(yaml, '', 0, '', 3), record(yaml.repeat(1200) + 'a', ''), record(yaml.repeat(1200) + 'b', ''),
  ]);
  assert.equal(compare(first, changedYaml), 1);
  assert.equal(compare(first, changedAssertion), 1);
  assert.equal(truncated.tasks[0].turns[0].output, changedTail.tasks[0].turns[0].output);
  assert.equal(compare(truncated, changedTail), 1);
});

test('structured replay normalizes missing import paths but retains the missing module identity', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const record = async (specifier: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': `import ${JSON.stringify(specifier)};\n`,
    } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.testStatus, 'failed');
      assert.match(result.testOutput?.report ?? '', /ERR_MODULE_NOT_FOUND/);
      assert.match(result.testOutput?.report ?? '', /imported from <workspace>[/\\]+main\.test\.mjs/);
      assert.match(result.testOutput?.report ?? '', /file:\/\/<workspace>\/missing-/);
      assert.ok(result.testOutput?.report.includes(specifier.slice(2)));
      return { ...run, tasks: [{ ...task, turns: [{ ...task.turns.at(-1)!, ...result }] }] };
    } finally { await workspace.close(); }
  };
  const [base, repeat, changed] = await Promise.all([
    record('./missing-one.mjs'), record('./missing-one.mjs'), record('./missing-two.mjs'),
  ]);
  assert.equal(diffRuns(base, repeat).tasks[0].firstDivergence, null);
  assert.equal(diffRuns(base, changed).tasks[0].firstDivergence, 1);
});

test('structured replay preserves typed escapes, raw stream bytes and nested error meaning', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const [task] = run.tasks;
  const turn = { ...task.turns.at(-1)!, step: 1 };
  const record = async (body: string, offset = '') => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': offset + "import test from 'node:test'; import assert from 'node:assert/strict';\n" + body,
    } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.ok(result.testOutput);
      return { ...run, tasks: [{ ...task, turns: [{ ...turn, ...result }] }] };
    } finally { await workspace.close(); }
  };
  const compare = (a: Awaited<ReturnType<typeof record>>, b: Awaited<ReturnType<typeof record>>) =>
    diffRuns(a, b).tasks[0].firstDivergence;
  for (const asTest of [
    (value: string) => `test(${JSON.stringify(value)}, () => {});`,
    (value: string) => `test(${JSON.stringify(value)}, () => { throw Error('failure'); });`,
    (value: string) => `test('diagnostic', t => t.diagnostic(${JSON.stringify(value)}));`,
  ]) {
    const [a, b] = await Promise.all([record(asTest('a\nb')), record(asTest('a\\nb'))]);
    assert.equal(compare(a, b), 1);
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    const write = (bytes: number[]) => `test('bytes', () => process.${stream}.write(Buffer.from(${JSON.stringify(bytes)})));`;
    const [a, b, repeat, valid] = await Promise.all([
      record(write([128])), record(write([129])), record(write([128])), record(write([239, 191, 189])),
    ]);
    assert.equal(a.tasks[0].turns[0].testOutput?.[stream], '�');
    assert.equal(a.tasks[0].turns[0].output, b.tasks[0].turns[0].output);
    assert.equal(compare(a, b), 1);
    assert.equal(compare(a, repeat), null);
    assert.equal(compare(a, valid), 1);
  }
  const order = (reverse: boolean) => `test('order', () => {
    ${reverse ? "process.stderr.write('err'); process.stdout.write('out');" :
    "process.stdout.write('out'); process.stderr.write('err');"}
  });`;
  const [stdoutFirst, stderrFirst] = await Promise.all([record(order(false)), record(order(true))]);
  assert.equal(stdoutFirst.tasks[0].turns[0].testOutput?.stdout, 'out');
  assert.equal(stdoutFirst.tasks[0].turns[0].testOutput?.stderr, 'err');
  assert.equal(compare(stdoutFirst, stderrFirst), null);
  const shapes = [
    '({ error: leaf })', '[{ errors: [leaf] }]', 'new Map([[leaf, new Set([leaf])]])',
    'new AggregateError([leaf], "outer", { cause: leaf })',
    'Object.assign(new Error("outer", { cause: leaf }), { payload: [leaf] })',
  ];
  for (const [i, shape] of shapes.entries()) {
    const body = (message: string, title = 'custom assertion') => `test('nested', () => {
      const leaf = new Error(${JSON.stringify(message)});
      const value = ${shape};
      if (${i % 2 === 1}) leaf.cause = value;
      assert.deepEqual({ value }, { value: 'different' }${i % 2 === 1 ? ', ' + JSON.stringify(title) : ''});
    });`;
    const [a, b, changed] = await Promise.all([
      record(body('leaf sentinel')), record(body('leaf sentinel'), '\n\n\n'), record(body('changed leaf')),
    ]);
    const turn = a.tasks[0].turns[0];
    assert.equal(turn.testStatus, 'failed', shape);
    assert.match(turn.output, /leaf sentinel/, shape);
    assert.doesNotMatch(turn.output, /agentbench-.*main\.test\.mjs/, shape);
    assert.equal(compare(a, b), null, shape);
    assert.equal(compare(a, changed), 1, shape);
    if (i % 2 === 1) assert.equal(compare(a, await record(body('leaf sentinel', 'changed title'))), 1, shape);
  }
  const thrown = (message: string) => `test('throws', () => {
    const leaf = Error(${JSON.stringify(message)});
    const root = new AggregateError([leaf], 'outer failure', { cause: leaf });
    leaf.cause = root;
    throw root;
  });`;
  const [a, b, changed] = await Promise.all([
    record(thrown('leaf sentinel')), record(thrown('leaf sentinel'), '\n\n\n'), record(thrown('other leaf')),
  ]);
  assert.match(a.tasks[0].turns[0].output, /leaf sentinel/);
  assert.equal(compare(a, b), null);
  assert.equal(compare(a, changed), 1);

  const assertion = (message: string) => `test('diff with a header-like body line', () => {
    const nested = new Error(${JSON.stringify(message)});
    const actual = new Error('outer', { cause: nested });
    actual.stack += '\\nactual - expected\\nbody text';
    assert.deepEqual(actual, 0, 'custom title');
  });`;
  const [withHeader, movedHeader, changedHeader] = await Promise.all([
    record(assertion('nested')), record(assertion('nested'), '\n\n\n'), record(assertion('changed')),
  ]);
  assert.match(withHeader.tasks[0].turns[0].output, /error: 'custom title'/);
  assert.equal(compare(withHeader, movedHeader), null);
  assert.equal(compare(withHeader, changedHeader), 1);
});

test('structured reporter reads Error accessors on the original instance', async () => {
  const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
    'main.test.mjs': `
      import test from 'node:test';
      class CodedError extends Error {
        #code = 'ERR_PRIVATE_CODE';
        get code() { return this.#code; }
      }
      test('private code', () => {
        const error = new CodedError('private sentinel');
        Object.defineProperty(error, 'detail', {
          enumerable: true, get() { return { nested: Error('nested sentinel') }; },
        });
        Object.defineProperty(error, 'broken', {
          enumerable: true, get() { throw Error('getter sentinel'); },
        });
        throw error;
      });
      test('reporter continues', () => {});
    `,
  } });
  try {
    const result = await workspace.run('run_tests', {});
    assert.equal(result.testStatus, 'failed');
    assert.match(result.testOutput?.report ?? '', /code: 'ERR_PRIVATE_CODE'/);
    assert.match(result.testOutput?.report ?? '', /nested sentinel/);
    assert.match(result.testOutput?.report ?? '', /^ok 2 - reporter continues$/m);
    assert.doesNotMatch(result.output, /getter sentinel|Cannot read private member|at .*main\.test\.mjs/);
  } finally { await workspace.close(); }
});

test('structured assertion diffs retain Array, Map and Set subclass names', async () => {
  const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
    'main.test.mjs': `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      class NamedArray extends Array {}
      class NamedMap extends Map {}
      class NamedSet extends Set {}
      const entries = [[1, 2]];
      for (const [child, base] of [
        [new NamedArray(1, 2), [1, 2]],
        [new NamedMap(entries), new Map(entries)],
        [new NamedSet([1, 2]), new Set([1, 2])],
      ]) {
        test(child.constructor.name, () => {
          const error = Error('nested sentinel');
          assert.deepEqual({ child, error }, { child: base, error });
        });
      }
    `,
  } });
  try {
    const result = await workspace.run('run_tests', {});
    assert.equal(result.testStatus, 'failed');
    const report = result.testOutput?.report ?? '';
    for (const name of ['NamedArray', 'NamedMap', 'NamedSet']) {
      assert.match(report, new RegExp('child:\\n\\s+' + name + ':'));
    }
    assert.doesNotMatch(report, /at .*main\.test\.mjs/);
  } finally { await workspace.close(); }
});

test('structured assertion diffs retain RegExp source and flags and Date timestamps', async () => {
  const report = async (pattern: string, date: string) => {
    const result = await runFixture('export function helper() {}', `
import assert from 'node:assert/strict';
import test from 'node:test';
test('pattern', () => assert.throws(() => { throw Error('mismatch'); }, ${pattern}, 'pattern mismatch'));
test('date', () => assert.deepEqual(new Date(0), new Date(${date}), 'date mismatch'));
`);
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /^# fail 2$/m);
    return result.output;
  };
  const [base, sourceChanged, flagsChanged, dateChanged, invalidDate] = await Promise.all([
    report('/cycle/i', '1'), report('/other/i', '1'), report('/cycle/', '1'),
    report('/cycle/i', '2'), report('/cycle/i', 'NaN'),
  ]);
  assert.match(base, /source: 'cycle'\n\s+flags: 'i'/);
  assert.match(sourceChanged, /source: 'other'\n\s+flags: 'i'/);
  assert.match(flagsChanged, /source: 'cycle'\n\s+flags: ''/);
  assert.match(base, /time: 1\b/);
  assert.match(dateChanged, /time: 2\b/);
  assert.match(invalidDate, /time: NaN\b/);
});

test('structured assertion diffs distinguish sparse arrays from empty arrays', async () => {
  const report = async (expected: string) => {
    const result = await runFixture('export function helper() {}', `
import assert from 'node:assert/strict';
import test from 'node:test';
test('array', () => assert.deepEqual(null, ${expected}, 'array mismatch'));
`);
    assert.equal(result.exitCode, 1);
    return result.output;
  };
  const [sparse, empty, huge] = await Promise.all([
    report('new Array(1)'), report('[]'), report('new Array(2 ** 32 - 1)'),
  ]);
  assert.match(sparse, /expected:\n\s+Array:\n\s+length: 1\b/);
  assert.match(empty, /expected:\n\s+actual:/);
  assert.match(huge, /expected:\n\s+Array:\n\s+length: 4294967295\b/);
});

test('hostile failure graphs preserve every result and the summary in native and VM tests', async () => {
  const shapes = [
    'Object.freeze(Error("leaf"))', 'Object.seal(Error("leaf"))', 'Object.preventExtensions(Error("leaf"))',
    'new Proxy({}, new Proxy({}, { get() { throw Error("trap"); } }))',
    '({ get broken() { throw Error("getter"); }, available: "kept" })',
    '({ [Symbol.toStringTag]: "Metadata", inner: Error("leaf") })',
    'Object.assign(Object.create(null), { inner: Error("leaf") })',
    '(() => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; })()',
    '(() => { const e = Error("cycle"); e.cause = e; return e; })()',
  ];
  const source = (offset = '', replacement = 'leaf') => offset +
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    shapes.map((shape, i) => `test('shape ${i}', () => {
      const value = ${shape.replaceAll('leaf', replacement)};
      throw new Error('outer', { cause: ${i % 2 ? 'new Map([["entry", value]])' : '[value]'} });
    });`).join('\n') + `
    test('frozen assertion', () => {
      try { assert.deepEqual({item: Error('nested')}, {item: 'other'}); }
      catch (error) { throw Object.freeze(error); }
    });
    test('following result', () => {});
  `;
  const record = async (body: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.test.mjs': body } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.exitCode, 1);
      assert.equal(result.testStatus, 'failed');
      return result.testOutput!.report;
    } finally { await workspace.close(); }
  };
  const [report, moved, changed, vm] = await Promise.all([
    record(source()), record(source('\n\n\n')), record(source('', 'changed')),
    runFixture('export function helper() {}', source()),
  ]);
  assert.equal(vm.exitCode, 1);
  assert.equal(report, vm.output);
  assert.equal(report, moved);
  assert.notEqual(report, changed);
  assert.deepEqual(report.match(/^(?:not )?ok .*$/gm), [
    ...shapes.map((_, i) => `not ok ${i + 1} - shape ${i}`),
    'not ok 10 - frozen assertion', 'ok 11 - following result',
  ]);
  assert.match(report, /^# tests 11$/m);
  assert.match(report, /^# fail 10$/m);
  assert.match(report, /Metadata/);
  assert.match(report, /Unreadable property/);
  assert.match(report, /Proxy not inspected/);
  assert.doesNotMatch(report, /main\.test\.mjs:/);
});

test('each readable Error field survives a hostile sibling in native and VM reports', async () => {
  const shapes = [
    'Object.freeze(leaf)', 'Object.seal(leaf)', 'Object.preventExtensions(leaf)',
    '[leaf, new Proxy({}, new Proxy({}, { get() { throw Error("trap"); } }))]',
    '{ leaf, get broken() { throw Error("getter"); } }',
    '{ [Symbol.toStringTag]: "Tagged", leaf }', 'Object.assign(Object.create(null), { leaf })',
    '(() => { const p = Proxy.revocable({}, {}); p.revoke(); return [p.proxy, leaf]; })()',
    '(() => { leaf.cause = leaf; return leaf; })()',
    '(() => { function C() {} Object.defineProperty(C, "name", { value: { [Symbol.toPrimitive]() { throw Error("coercion"); } } }); return Object.setPrototypeOf([leaf], { constructor: C }); })()',
    'Object.assign(Array.from({ length: 1800 }, () => 0), { leaf })',
  ];
  const source = (edited = -1) => "import test from 'node:test';\n" +
    shapes.map((shape, i) => `test('shape ${i}', () => {
      const fields = ${JSON.stringify(Array.from({ length: 8 }, (_, index) => index === edited ? 'new' : 'old'))};
      const leaf = Object.assign(new Error(fields[0]), { name: fields[1], code: fields[2], user: fields[3] });
      const cause = ${i === shapes.length - 1 ? '[leaf, ' + shape + ']' : shape};
      throw Object.assign(new Error(fields[4], { cause }), { name: fields[5], code: fields[6], user: fields[7] });
    });`).join('\n') + "\ntest('following', () => {});";
  const read = async (body: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.test.mjs': body } });
    try {
      const [native, vm] = await Promise.all([
        workspace.run('run_tests', {}), runFixture('export function helper() {}', body),
      ]);
      assert.equal(native.exitCode, 1);
      assert.equal(vm.exitCode, 1);
      assert.equal(native.testOutput!.report, vm.output);
      assert.match(vm.output, new RegExp('^# tests ' + (shapes.length + 1) + '$', 'm'));
      assert.match(vm.output, new RegExp('^ok ' + (shapes.length + 1) + ' - following$', 'm'));
      assert.doesNotMatch(vm.output, /Unavailable error description/);
      return vm.output.match(/^not ok .*\n(?:.*\n)*?  \.\.\.$/gm)!;
    } finally { await workspace.close(); }
  };
  const baseline = await read(source());
  assert.equal(baseline.length, shapes.length);
  assert.deepEqual(await read('\n\n' + source()), baseline);
  for (let field = 0; field < 8; field++) {
    const changed = await read(source(field));
    assert.equal(changed.length, baseline.length);
    for (let i = 0; i < shapes.length; i++) assert.notEqual(changed[i], baseline[i], `shape ${i}, field ${field}`);
  }
});

test('structured failures distinguish user assertion text, long strings and typed placeholders', async () => {
  const report = async (statement: string, offset = '') => {
    const result = await runFixture('export function helper() {}', offset + `
import test from 'node:test';
import assert from 'node:assert/strict';
test('failure', () => { ${statement} });
`);
    assert.equal(result.exitCode, 1);
    return result.output;
  };
  const title = (suffix: string) => `throw new assert.AssertionError({
    message: 'title\\n+ actual - expected\\nuser ${suffix}',
    actual: { item: new Error('nested') }, expected: { item: 0 }, operator: 'deepStrictEqual'
  });`;
  const original = await report(title('old'));
  assert.match(original, /user old/);
  assert.equal(await report(title('old'), '\n\n'), original);
  assert.notEqual(await report(title('new')), original);
  assert.notEqual(await report("throw new Error('a'.repeat(8192) + 'old')"),
    await report("throw new Error('a'.repeat(8192) + 'new')"));
  const cause = (value: string) => report(`throw new Error('outer', { cause: ${value} });`);
  assert.notEqual(await cause("'[Proxy not inspected]'"), await cause('new Proxy({}, {})'));
  assert.notEqual(await cause("{ [Symbol('meta')]: 4 }"), await cause("{ '[Symbol(meta)]': 4 }"));
});

test('a hostile throw is never reported as a completed passing native run', async () => {
  const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.test.mjs': `
    import test from 'node:test';
    test('failure', () => {
      const error = new Error('own message accessor');
      Object.defineProperty(error, 'message', { get() { throw Error('getter'); } });
      throw error;
    });
    test('following', () => {});
  ` } });
  try {
    const result = await workspace.run('run_tests', {});
    assert.equal(result.testStatus, 'failed');
    if (result.exitCode === 124) {
      assert.match(result.testOutput!.incomplete, /\[command timed out\]/);
      assert.match(result.output, /\[command timed out\]/);
    } else {
      assert.equal(result.exitCode, 1);
      assert.match(result.testOutput!.report, /^not ok 1 - failure$/m);
      assert.match(result.testOutput!.report, /^(?:not )?ok 2 - following$/m);
      assert.match(result.testOutput!.report, /^# tests 2$/m);
    }
  } finally { await workspace.close(); }
});

test('three-valued replay never equates an independent edit to a generated failure graph', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const wrap = (result: Awaited<ReturnType<Workspace['run']>>) => ({
    ...run, tasks: [{ ...task, turns: [{ ...task.turns.at(-1)!, ...result }] }],
  });
  const record = async (body: string, offset = '', tail = '') => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.test.mjs': offset +
      "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
      "test('failure', async () => {" + body + "});\ntest('following', () => {});\n" + tail,
    } });
    try { return await workspace.run('run_tests', {}); }
    finally { await workspace.close(); }
  };
  let seed = 692;
  const generated = (leaf: string, key: number) => {
    let graph = leaf;
    for (let i = 0; i < 6; i++) {
      key >>>= 2;
      graph = ['({ child: $ })', '[0, $]', 'new Set([$])', 'new Map([[0, $]])'][key & 3].replace('$', graph);
    }
    return graph;
  };
  const shapes = [
    '({ get missing() { throw Error("unreadable"); }, value: $ })',
    'new Proxy([$], {})',
    'Array.from({length: 600}, (_, i) => i < 599 ? 0 : $)',
    'Object.fromEntries(Array.from({length: 600}, (_, i) => [i, i < 599 ? 0 : $]))',
    'new Map(Array.from({length: 600}, (_, i) => [i, i < 599 ? 0 : $]))',
    'new Set([...Array.from({length: 600}, (_, i) => i), $])',
    'Array.from({length: 48}).reduce(child => ({child}), $)',
    '({ [Symbol("s")]: $, [Symbol("s")]: 0 })',
    '({ [Symbol.for("s")]: $ })',
    '({ ["a\\nb"]: $, a: { b: "same" } })',
    '"x".repeat(8200) + $',
    'Object.assign(new Error("nested"), { diff: $ })',
    'Object.assign(new Error("nested"), { generatedMessage: $ })',
  ];
  for (const [i, shape] of shapes.entries()) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const body = (leaf: string) => 'const error = new Error("outer", { cause: ' +
      generated(shape.replace('$', JSON.stringify(leaf)), seed) + ' }); error.cause.root = error; throw error;';
    const [a, b] = await Promise.all([record(body('old')), record(body('new'))]);
    const comparison = diffRuns(wrap(a), wrap(b)).tasks[0];
    assert.match(a.output, /^ok 2 - following$/m, shape);
    assert.notEqual(comparison.comparison, 'equal', shape);
    const self = diffRuns(wrap(a), wrap(a)).tasks[0];
    if (i < 8 || i === 10) {
      assert.equal(self.comparison, 'unverified', shape);
      assert.equal(self.firstUnverified, 1, shape);
    } else assert.equal(self.comparison, 'equal', shape);
  }
  const authored = (suffix: string) => 'const error = new assert.AssertionError({ actual: { nested: Error("n") }, ' +
    'expected: 0, operator: "deepStrictEqual" }); error.generatedMessage = false; ' +
    'error.message = "authored\\n+ actual - expected\\n\\n+ ' + suffix + '\\n"; throw error;';
  const [old, changed] = await Promise.all([record(authored('old')), record(authored('new'))]);
  assert.match(old.testOutput!.authored!, /authored.*old/);
  assert.match(changed.testOutput!.authored!, /authored.*new/);
  assert.notEqual(diffRuns(wrap(old), wrap(changed)).tasks[0].comparison, 'equal');
  const failure = 'assert.deepEqual({ cause: new Error("same") }, 0);';
  const [a, b] = await Promise.all([record(failure), record('await new Promise(r => setTimeout(r, 6));' + failure, '\n\n')]);
  assert.equal(diffRuns(wrap(a), wrap(b)).tasks[0].comparison, 'equal');
  const empty = { ...run, tasks: [{ ...task, turns: [] }] };
  assert.equal(diffRuns(empty, empty).tasks[0].comparison, 'equal');
  const oversized = await record('throw new Error("outer");', '',
    'test("last", t => t.diagnostic("x".repeat(60_000)));\ntest("tail", () => {});');
  assert.match(oversized.testOutput!.report, /^ok 4 - tail$/m);
  assert.match(oversized.output, /^# tests 4$/m);
  assert.equal(diffRuns(wrap(oversized), wrap(oversized)).tasks[0].comparison, 'unverified');
});

async function compareNativeFailures(left: string, right: string) {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const record = async (body: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
        "test('failure', () => {" + body + "});\ntest('following', () => {});",
    } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.exitCode, 1);
      assert.match(result.output, /^ok 2 - following$/m);
      assert.match(result.output, /^# tests 2$/m);
      return { ...run, tasks: [{ ...task, turns: [{ ...task.turns.at(-1)!, ...result }] }] };
    } finally { await workspace.close(); }
  };
  const [a, b] = await Promise.all([record(left), record(right)]);
  return { comparison: diffRuns(a, b).tasks[0], turns: [a.tasks[0].turns[0], b.tasks[0].turns[0]] };
}

test('mutated generated assertion messages cannot compare equal', async () => {
  const body = (suffix: string) => `
    try { assert.deepEqual({ nested: new Error('nested') }, 0); }
    catch (error) {
      assert.equal(error.generatedMessage, true);
      error.message += ${JSON.stringify(suffix)};
      throw error;
    }`;
  const { comparison, turns } = await compareNativeFailures(body(''), body('extra authored text'));
  assert.equal(comparison.comparison, 'unverified');
  assert.deepEqual(turns[0].testOutput!.unverified, []);
  assert.match(turns[1].testOutput!.authored!, /extra authored text/);
});

test('built-in Error types remain different when their names and messages match', async () => {
  const body = (type: string) => `
    const inner = new ${type}('same message');
    inner.name = 'CustomName';
    throw new Error('outer', { cause: inner });`;
  const { comparison } = await compareNativeFailures(body('TypeError'), body('RangeError'));
  assert.equal(comparison.comparison, 'different');
});

test('replay compares full retrieved context and refuses incomplete native syntax checks', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const record = async (source: string, name: 'grep_search' | 'lsp_diagnostics', args: Record<string, string>) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.mjs': source } });
    try {
      const result = await workspace.run(name, args);
      return { ...run, tasks: [{ ...task, turns: [{ ...task.turns[0], ...result, tool: { name, args } }] }] };
    } finally { await workspace.close(); }
  };
  for (const width of [1, 8, 31]) {
    const needle = (extra: number) => ' '.repeat(width + extra) + 'needle\n';
    const [left, right, empty] = await Promise.all([
      record(needle(0), 'grep_search', { query: 'needle' }), record(needle(1), 'grep_search', { query: 'needle' }),
      record('', 'grep_search', { query: 'needle' }),
    ]);
    assert.equal(diffRuns(left, right).tasks[0].comparison, 'different');
    assert.equal(diffRuns(empty, empty).tasks[0].comparison, 'equal');
  }
  for (const width of [60_000, 71_000]) {
    const [left, right] = await Promise.all(['old', 'new'].map(tail =>
      record('let = ' + 'a'.repeat(width) + ' # ' + tail, 'lsp_diagnostics', {})));
    assert.match(left.tasks[0].turns[0].output, /\[output truncated\]/);
    assert.deepEqual(left.tasks[0].turns[0].unverifiedReasons, ['syntax-check output truncated']);
    assert.equal(diffRuns(left, right).tasks[0].comparison, 'unverified');
  }
});

test('failure replay does not assume that a familiar prototype implies a supported brand', async () => {
  const cause = (expr: string) => 'throw new Error("outer", { cause: ' + expr + ' });';
  for (const template of [
    'Object.create(Object.assign(Object.create(null), { inherited: $ }))',
    ...['Object.prototype', 'null'].flatMap(proto => ['Number', 'String', 'Boolean'].map(ctor =>
      'Object.setPrototypeOf(new ' + ctor + '($), ' + proto + ')')),
  ]) {
    const { comparison } = await compareNativeFailures(cause(template.replace('$', '0')), cause(template.replace('$', '1')));
    assert.equal(comparison.comparison, 'unverified', template);
  }
  for (const value of ['[1]', 'new Map([[1, 2]])', 'new Set([1])', 'new Date(0)', '/x/u']) {
    const { comparison } = await compareNativeFailures(cause(value), cause('Object.setPrototypeOf(' + value + ', null)'));
    assert.equal(comparison.comparison, 'unverified', value);
  }
});

test('workspace path segments cannot collide with authored placeholder text', async () => {
  for (const suffix of ['', 'item', 'a/<workspace>/b']) {
    const body = (prefix: string) => 'throw Object.assign(new Error(' + prefix + ' + ' +
      JSON.stringify('/' + suffix) + '), { code: "ERR_MODULE_NOT_FOUND" });';
    const literal = body('"<workspace>"'), path = body('process.cwd()');
    assert.equal((await compareNativeFailures(literal, path)).comparison.comparison, 'different');
    assert.equal((await compareNativeFailures(path, path)).comparison.comparison, 'equal');
  }
});

test('truncated missing-module diagnostics normalize workspace paths before hashing', async () => {
  const body = (tail: string, prefix = 'process.cwd()') => `
    const padding = 'x'.repeat(8500);
    throw Object.assign(new Error(${prefix} + '/item ' + padding + process.cwd() + ${JSON.stringify('/' + tail)}), {
      code: 'ERR_MODULE_NOT_FOUND',
      url: process.getBuiltinModule('node:url').pathToFileURL(process.cwd() + '/' + padding + ${JSON.stringify(tail)}).href,
    });`;
  const same = await compareNativeFailures(body('same'), body('same'));
  assert.equal(same.comparison.comparison, 'unverified');
  assert.equal(same.comparison.firstDivergence, null);
  for (const turn of same.turns) assert.ok(turn.testOutput?.unverified?.includes('[String truncated]'));
  assert.equal((await compareNativeFailures(body('same'), body('changed'))).comparison.firstDivergence, 1);
  assert.equal((await compareNativeFailures(body('same'), body('same', '"<workspace>"'))).comparison.firstDivergence, 1);
});

test('malformed canonical arrays are not eligible for verified replay equality', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  for (const canonical of [{}, 'report', null, [null], [7], new Array(1)]) {
    const recorded = { ...run, tasks: [{ ...task, turns: [{ ...task.turns.at(-1)!,
      testOutput: { report: '', stdout: '', stderr: '', incomplete: '', canonical: canonical as string[] },
    }] }] };
    assert.equal(diffRuns(recorded, recorded).tasks[0].comparison, 'unverified');
  }
});

test('fresh suites authenticate generated assertion trailers but not authored ones', async () => {
  const [base, ast] = await runScriptedPair();
  for (const run of [base, ast]) {
    assert.deepEqual(diffRuns(run, JSON.parse(JSON.stringify(run))).tasks.map(task => task.comparison), Array(8).fill('equal'));
  }
  const authored = 'assert.deepEqual({ nested: new Error("same") }, 0, "authored");';
  assert.equal((await compareNativeFailures(authored, '\n\n' + authored)).comparison.comparison, 'unverified');
  const mutated = `try { assert.deepEqual([1], [2]); }
    catch (error) { error.message = 'authored ' + error.message; throw error; }`;
  assert.equal((await compareNativeFailures(mutated, mutated)).comparison.comparison, 'unverified');
});

test('prototype-erased built-ins do not certify equality of hidden payloads', async () => {
  for (const [ctor, proto, prop, before, after] of [
    ['URL', 'URL.prototype', 'href', 'https://example.test/old', 'https://example.test/new'],
    ['Intl.Locale', 'Intl.Locale.prototype', 'baseName', 'en-US', 'en-GB'],
    ['URLSearchParams', 'URLSearchParams.prototype', 'size', 'a=old', 'a=new&b=new'],
  ]) for (const parent of ['null', 'Object.prototype']) {
    const body = (arg: string) => `
      const value = Object.setPrototypeOf(new ${ctor}(${JSON.stringify(arg)}), ${parent});
      const get = Object.getOwnPropertyDescriptor(${proto}, '${prop}').get;
      assert.deepEqual(get.call(value), get.call(new ${ctor}(${JSON.stringify(arg)})));
      throw Error('outer', { cause: value });`;
    assert.equal((await compareNativeFailures(body(before), body(after))).comparison.comparison, 'unverified');
  }
  const plain = 'throw Error("outer", {cause: Object.assign(Object.create(null), {leaf: 1})});';
  assert.equal((await compareNativeFailures(plain, plain)).comparison.comparison, 'unverified');
  for (const construct of [
    'new Intl.DateTimeFormat(n ? "en-US" : "en-GB")',
    'new Intl.NumberFormat("en", {minimumFractionDigits: n})',
    'new Intl.Collator("en", {numeric: Boolean(n)})',
    'new Headers({x: String(n)})',
    '(() => { const c = new AbortController(); if (n) c.abort(); return c; })()',
  ]) for (const ownField of ['', 'value.field = 1;']) {
    const body = (n: number) => `const n = ${n}; const value = ${construct};
      ${ownField} Object.setPrototypeOf(value, Object.prototype);
      throw Error('outer', {cause: value});`;
    assert.equal((await compareNativeFailures(body(0), body(1))).comparison.comparison, 'unverified', construct);
  }
  const ordinary = 'throw Error("outer", {cause: {field: 1}});';
  assert.equal((await compareNativeFailures(ordinary, ordinary)).comparison.comparison, 'equal');
  for (const construct of [
    '(() => { const x = new FormData(); x.set("k", String(n)); return x; })()',
    'new Request("https://example.test/" + n)',
    'new Response(null, {status: 200 + n})',
    'new WebAssembly.Memory({initial: n + 1})',
    'new Intl.Segmenter().segment(String(n))',
    'process.getBuiltinModule("node:vm").runInNewContext("new Intl.Segmenter().segment(String(" + n + "))")',
  ]) {
    const body = (n: number) => `const n = ${n}, value = ${construct};
      value.label = 'fixed'; Object.setPrototypeOf(value, Object.prototype);
      throw Error('outer', {cause: value});`;
    assert.equal((await compareNativeFailures(body(0), body(1))).comparison.comparison, 'unverified', construct);
  }
});

test('partial test recordings and malformed retrieved context cannot verify equality', async () => {
  const run = await runEval('baseline-grep-v1', { taskIds: ['lru-ttl-cache'] });
  const task = run.tasks[0], turn = task.turns.at(-1)!;
  const wrap = (item: typeof turn) => ({ ...run, tasks: [{ ...task, turns: [item] }] });
  assert.equal(diffRuns(wrap(turn), wrap(turn)).tasks[0].comparison, 'equal');
  for (const patch of [{ results: undefined }, { unverified: undefined }, { canonical: [] }, { incomplete: undefined }]) {
    const partial = wrap({ ...turn, testOutput: { ...turn.testOutput!, ...patch } }) as typeof run;
    const loaded = JSON.parse(JSON.stringify(partial));
    assert.equal(diffRuns(wrap(turn), loaded).tasks[0].comparison, 'unverified');
    assert.equal(diffRuns(loaded, loaded).tasks[0].comparison, 'unverified');
  }
  for (const context of [undefined, [null], ['bad'], [{ file: 'a', label: 'b', content: null }]]) {
    const malformed = wrap({ ...turn, context: context as typeof turn.context });
    assert.equal(diffRuns(malformed, malformed).tasks[0].comparison, 'unverified');
  }
});

test('syntax diagnostics distinguish invalid UTF-8 from a literal replacement character', async () => {
  const run = await readRun('runs/baseline-grep-v1.json');
  const task = run.tasks[0];
  const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.mjs': "let = '�' #" } });
  try {
    const result = await workspace.run('lsp_diagnostics', {});
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /�/);
    const turn = { ...task.turns[0], ...result, tool: { name: 'lsp_diagnostics' as const, args: {} } };
    const compare = (item: typeof turn) => {
      const trace = { ...run, tasks: [{ ...task, turns: [item] }] };
      return diffRuns(trace, trace).tasks[0].comparison;
    };
    assert.equal(compare(turn), 'equal');
    assert.equal(compare({ ...turn, outputSegments: [] }), 'unverified');
    const file = join((workspace as unknown as { cwd: string }).cwd, 'main.mjs');
    for (const bytes of [[0x80], [0x81], [0xe2, 0x82]]) {
      await writeFile(file, Buffer.concat([Buffer.from("let = '"), Buffer.from(bytes), Buffer.from("' #")]));
      const bad = await workspace.run('lsp_diagnostics', {});
      assert.equal(bad.exitCode, 1);
      assert.equal(bad.output, result.output);
      assert.deepEqual(bad.unverifiedReasons, ['fixture source contains undecodable bytes: main.mjs']);
      assert.equal(compare({ ...turn, ...bad }), 'unverified');
    }
    await writeFile(file, Buffer.concat([Buffer.from('// '), Buffer.from([0x80])]));
    const decoded = await workspace.run('lsp_diagnostics', {});
    assert.equal(decoded.exitCode, 0);
    assert.equal(compare({ ...turn, ...decoded }), 'unverified');
  } finally { await workspace.close(); }
});

test('malformed turn slots and missing tool fields do not certify replay equality', async () => {
  const run = await runEval('baseline-grep-v1', { taskIds: ['lru-ttl-cache'] });
  const task = run.tasks[0], read = task.turns.find(turn => turn.tool.name === 'read_file')!;
  const wrap = (turns: unknown) => ({ ...run, tasks: [{ ...task, turns: turns as typeof task.turns }] });
  const valid = wrap([read]);
  assert.equal(diffRuns(valid, valid).tasks[0].comparison, 'equal');
  const empty = wrap([]);
  assert.equal(diffRuns(empty, empty).tasks[0].comparison, 'equal');
  for (const turns of [null, undefined, {}, [null], [{}], Array(1),
    ...[{ output: undefined }, { tool: { name: 'read_file', args: [] } }, { exitCode: '0' },
      { diff: null }, { context: [] }, { testOutput: {} }].map(patch => [{ ...read, ...patch }])]) {
    const bad = wrap(turns);
    for (const rhs of [bad, valid]) {
      const result = diffRuns(bad, rhs).tasks[0];
      assert.equal(result.comparison, 'unverified');
      assert.equal(result.firstUnverified, 1);
    }
  }
  const last = task.turns.at(-1)!;
  const malformedCapture = wrap([{ ...last, testOutput: { ...last.testOutput!, stdoutBytes: 0 } }]);
  assert.equal(diffRuns(malformedCapture, malformedCapture).tasks[0].comparison, 'unverified');
});

test('recorded retrieval output and context must agree, including across cached comparisons', async () => {
  const run = await runEval('baseline-grep-v1', { taskIds: ['lru-ttl-cache'] });
  const task = run.tasks[0];
  const wrap = (turn: typeof task.turns[number]) => ({ ...run, tasks: [{ ...task, turns: [turn] }] });
  const read = task.turns.find(turn => turn.tool.name === 'read_file')!;
  const grep = task.turns.find(turn => turn.tool.name === 'grep_search')!;
  assert.ok(read.output && grep.context.length > 1);
  const empty = wrap({ ...read, output: '', context: [{ ...read.context[0], content: '' }] });
  assert.equal(diffRuns(empty, empty).tasks[0].comparison, 'equal');
  for (const [turn, context] of [[read, [{ ...read.context[0], content: '' }]], [grep, grep.context.slice(1)]] as const) {
    const full = freezeLoadedRecording(structuredClone(wrap(turn)));
    const partial = freezeLoadedRecording(structuredClone(wrap({ ...turn, context })));
    assert.equal(diffRuns(full, full).tasks[0].comparison, 'equal');
    for (const [a, b] of [[partial, partial], [partial, full], [full, partial], [partial, full]]) {
      const delta = diffRuns(a, b).tasks[0];
      assert.equal(delta.comparison, 'unverified');
      assert.equal(delta.firstUnverified, 1);
    }
    const mutable = wrap({ ...turn, context: structuredClone(turn.context) });
    Object.freeze(mutable);
    assert.equal(diffRuns(mutable, mutable).tasks[0].comparison, 'equal');
    mutable.tasks[0].turns[0].context = context;
    assert.equal(diffRuns(mutable, mutable).tasks[0].comparison, 'unverified');
  }
});

test('typed reporter text distinguishes unpaired surrogates before UTF-8 encoding', async () => {
  const sample = (kind: string, value: string) => kind === 'diagnostic'
    ? `test('diagnostic', t => t.diagnostic(${JSON.stringify(value)}));`
    : `test(${JSON.stringify(value)}, () => { ${kind === 'fail' ? 'throw Error("failure");' : ''} });`;
  const read = async (body: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files,
      'main.test.mjs': "import test from 'node:test';\n" + body,
    } });
    try { return (await workspace.run('run_tests', {})).testOutput!.report; }
    finally { await workspace.close(); }
  };
  for (const kind of ['pass', 'fail', 'diagnostic']) {
    const reports = await Promise.all(['\ud800', '\ud801', '\ufffd', '\\ud800', '🙂']
      .map(value => read(sample(kind, value))));
    assert.equal(new Set(reports).size, reports.length, kind);
    assert.match(reports.at(-1)!, /🙂/);
  }
});

test('failure descriptions retain hidden values and references without reporting getter exceptions', async () => {
  const report = async (extra: string, entries: string) => {
    const workspace = await Workspace.create({ ...suite[0], files: { ...suite[0].files, 'main.test.mjs': `
      import test from 'node:test';
      test('details', () => {
        const same = Error('leaf');
        const error = new AggregateError(${entries}, 'outer');
        Object.defineProperty(error, 'extra', ${extra});
        throw error;
      });
    ` } });
    try {
      const result = await workspace.run('run_tests', {});
      assert.equal(result.exitCode, 1);
      return result.testOutput!.report;
    } finally { await workspace.close(); }
  };
  const shared = '[same, same]';
  const [base, hiddenChanged, distinct, unreadable, readable] = await Promise.all([
    report('{ value: "before" }', shared),
    report('{ value: "after" }', shared),
    report('{ value: "before" }', '[same, Error("leaf")]'),
    report('{ get() { throw Error("private getter exception"); } }', shared),
    report('{ get() { return undefined; } }', shared),
  ]);
  assert.notEqual(base, hiddenChanged);
  assert.notEqual(base, distinct);
  assert.notEqual(unreadable, readable);
  assert.match(unreadable, /Unreadable property/);
  assert.doesNotMatch(unreadable, /private getter exception/);
});

test('legacy replay rechecks the raw value of a frozen output getter', async () => {
  const run = await readRun('runs/ast-lsp-v2.json');
  const task = run.tasks.find(({ passed }) => !passed)!;
  const turn = task.turns.at(-1)!;
  let output = turn.output;
  const getter = Object.freeze({ ...turn, get output() { return output; } });
  const recording = (last: typeof turn) => ({ ...run, tasks: [{ ...task, turns: [last] }] });
  const other = recording({ ...turn, output: output.replace(/duration_ms: [\d.]+/g, 'duration_ms: 300') });
  assert.equal(diffRuns(recording(getter), other).tasks[0].firstDivergence, null);
  output = output.replace(/^  actual: true$/m, '  actual: false');
  assert.equal(diffRuns(recording(getter), other).tasks[0].firstDivergence, 1);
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
