import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFixture } from '../src/harness/fixture-vm.js';
import { runEval } from '../src/harness/runner.js';
import { renderTests } from '../src/harness/test-reporter.js';
import { TestWorker } from '../src/harness/test-worker.js';
import { prestartsTestWorker, Workspace } from '../src/harness/tools.js';
import { scriptedEdit, suite } from '../src/tasks/suite.js';

function tap(output: string) {
  return output.split('\n').filter(line => /^(TAP version |(?:not )?ok \d+ - |# (?:tests|pass|fail) )/.test(line));
}

test('reporter suppresses the aggregate timing diagnostic even without a level', async () => {
  const counts = { tests: 1, suites: 0, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 1 };
  const format = async (duration_ms: number, includeSummary = true) => {
    async function* events() {
      for (const message of ['tests 1', 'suites 0', 'pass 1', 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0',
        'duration_ms ' + duration_ms]) {
        yield { type: 'test:diagnostic' as const, data: { nesting: 0, message } };
      }
      if (includeSummary) yield { type: 'test:summary' as const, data: { counts, duration_ms, success: true, file: undefined } };
    }
    let output = '';
    for await (const chunk of renderTests(events() as AsyncIterable<TestEvent>, () => {}, () => {})) output += chunk;
    return output;
  };
  const output = await format(12);
  assert.equal(output, await format(34));
  assert.match(output, /^# pass 1$/m);
  assert.doesNotMatch(output, /^# duration_ms /m);
  assert.match(await format(12, false), /^# duration_ms 12$/m);
});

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
        assert.equal(actual.output, expected.output, task.taskId);
        assert.deepEqual(actual.testOutput, expected.testOutput, task.taskId);
        assert.deepEqual(actual.testOutput?.unverified, [], task.taskId);
        assert.equal(task.tokens, reference.tokens, task.taskId);
        assert.equal(task.cost, reference.cost, task.taskId);
        assert.match(actual.output, /^# tests 2$/m, task.taskId);
        assert.doesNotMatch(actual.output, /^# duration_ms /m, task.taskId);
        assert.doesNotMatch(expected.output, /^# duration_ms /m, task.taskId);
        assert.deepEqual(task.turns.filter(turn => turn.tool.name === 'lsp_diagnostics').map(turn => [turn.exitCode, turn.output]),
          reference.turns.filter(turn => turn.tool.name === 'lsp_diagnostics').map(turn => [turn.exitCode, turn.output]));
      }
    }
  } finally {
    if (env === undefined) delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
    else process.env.AGENTBENCH_SUBPROCESS_TESTS = env;
  }
});

test('every bundled starter and complete fix agrees with native TAP', async () => {
  const old = process.env.AGENTBENCH_SUBPROCESS_TESTS;
  try {
    for (const task of suite) {
      const config = task.id === 'semver-range-parser' ? 'baseline-grep-v1' : 'ast-lsp-v2';
      for (const fixed of [false, true]) {
        const workspace = await Workspace.create(task, true);
        try {
          if (fixed) {
            const plan = scriptedEdit(task.id, config);
            assert.equal(plan.partial, false);
            for (const edit of plan.edits) {
              assert.equal((await workspace.run('apply_edit', { file: 'main.mjs', ...edit })).exitCode, 0);
            }
          }
          delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
          const fast = await workspace.run('run_tests', {});
          process.env.AGENTBENCH_SUBPROCESS_TESTS = '1';
          const native = await workspace.run('run_tests', {});
          const label = task.id + (fixed ? ' fixed' : ' starter');
          assert.equal(fast.exitCode, native.exitCode, label);
          assert.equal(fast.testStatus, fixed ? 'passed' : 'failed', label);
          assert.equal(fast.testStatus, native.testStatus, label);
          assert.deepEqual(tap(fast.output), tap(native.output), label);
          assert.equal(fast.output, native.output, label);
          assert.deepEqual(fast.testOutput, native.testOutput, label);
        } finally {
          await workspace.close();
          delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
        }
      }
    }
  } finally {
    if (old !== undefined) process.env.AGENTBENCH_SUBPROCESS_TESTS = old;
  }
});

test('scripted syntax diagnostics have the same result shape on both paths', async () => {
  const old = process.env.AGENTBENCH_SUBPROCESS_TESTS;
  const workspace = await Workspace.create(suite[0], true);
  try {
    delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
    const fast = await workspace.run('lsp_diagnostics', {});
    process.env.AGENTBENCH_SUBPROCESS_TESTS = '1';
    assert.deepEqual(fast, await workspace.run('lsp_diagnostics', {}));
  } finally {
    if (old === undefined) delete process.env.AGENTBENCH_SUBPROCESS_TESTS;
    else process.env.AGENTBENCH_SUBPROCESS_TESTS = old;
    await workspace.close();
  }
});

test('fresh workers contain infinite loops, throws and abrupt exits without poisoning a later test', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbench-worker-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = async (body: string, timeout = 1500) => {
    const file = join(dir, 'main.test.mjs');
    await writeFile(file, "import test from 'node:test';\n" + body);
    let output = '';
    const collect = (text: string) => { output += text; };
    const worker = new TestWorker();
    try {
      const start = performance.now();
      const code = await worker.run(file, timeout, collect, collect);
      return { code, output, elapsed: performance.now() - start };
    } finally { await worker.close(); }
  };
  const hung = await run("test('hangs', () => { while (true) {} });", 500);
  assert.equal(hung.code, 124);
  assert.ok(hung.elapsed < 1500, 'Timeout should not stall the harness');
  assert.match((await run("test('throws', () => { throw Error('sentinel'); });")).output, /not ok 1 - throws[\s\S]*sentinel/);
  assert.match((await run("test('leaves state', () => { globalThis.testSentinel = true; });")).output, /ok 1 - leaves state/);
  assert.equal((await run('process.exit(7);')).code, 7);
  const later = await run("test('healthy', () => { if (globalThis.testSentinel) throw Error('worker state leaked'); });");
  assert.equal(later.code, 0);
  assert.match(later.output, /ok 1 - healthy/);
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
    assert.match(result.testOutput?.report ?? '', /name: 'SyntaxError'/);
    assert.doesNotMatch(result.output, /^# duration_ms /m);
  } finally {
    await workspace.close();
  }
});

test('prepared resolver workers get fresh arrays and contain parser errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbench-parser-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'main.test.mjs');
  await writeFile(file, `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    test('parses source', () => {
      assert.deepEqual(globalThis.fixtureImportSpecifiers('main.ts', ''), []);
      assert.deepEqual(globalThis.fixtureImportSpecifiers('main.ts', 'import "new";'), ['new']);
      assert.throws(() => globalThis.fixtureImportSpecifiers('main.ts', 'bad'), /^Error: parser sentinel$/);
    });
  `);
  const worker = new TestWorker();
  let output = '';
  try {
    const collect = (text: string) => { output += text; };
    const requests: [string, string][] = [];
    const code = await worker.run(file, 3000, collect, collect, (filename, source) => {
      requests.push([filename, source]);
      if (source === 'bad') throw Error('parser sentinel');
      return source ? ['new'] : [];
    });
    assert.equal(code, 0);
    assert.match(output, /^ok 1 - parses source$/m);
    assert.deepEqual(requests, [['main.ts', ''], ['main.ts', 'import "new";'], ['main.ts', 'bad']]);
  } finally { await worker.close(); }
});

test('audited host API fixtures preserve worker evidence without prestarting workers', async () => {
  const keys = ['AGENTBENCH_FIXTURE_WORKERS', 'AGENTBENCH_SUBPROCESS_TESTS',
    'AGENTBENCH_COLD_TEST_WORKERS', 'AGENTBENCH_WORKER_TYPESCRIPT'];
  const saved = keys.map(key => process.env[key]);
  const taskIds = ['json-patch-rfc6902', 'ast-import-resolver'];
  const fixtures = suite.filter(task => taskIds.includes(task.id));
  assert.equal(fixtures.length, 2);
  try {
    for (const key of keys) delete process.env[key];
    for (const config of ['baseline-grep-v1', 'ast-lsp-v2'] as const) {
      assert.ok(fixtures.every(task => !prestartsTestWorker(task)));
      const vm = await runEval(config, { taskIds });
      process.env.AGENTBENCH_FIXTURE_WORKERS = '1';
      assert.ok(fixtures.every(prestartsTestWorker));
      const workers = await runEval(config, { taskIds });
      delete process.env.AGENTBENCH_FIXTURE_WORKERS;
      for (const [index, task] of vm.tasks.entries()) {
        const result = task.turns.at(-1)!;
        assert.equal(task.passed, config === 'ast-lsp-v2');
        assert.deepEqual(result.testOutput?.unverified, []);
        assert.deepEqual(result.testOutput, workers.tasks[index].turns.at(-1)?.testOutput);
      }
    }
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
});

test('fixture adapters keep clone identity and array prototypes local and reject unsupported values', async () => {
  const source = 'export function helper() {}';
  const result = await runFixture(source, `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    test('clone', () => {
      const shared = [1, , 3];
      const input = { a: shared, b: shared };
      input.self = input;
      const copy = structuredClone(input);
      assert.deepEqual(copy, input);
      assert.equal(copy.a, copy.b);
      assert.equal(copy.self, copy);
      assert.notEqual(copy.a, shared);
      assert.equal(Object.getPrototypeOf(copy), Object.prototype);
      assert.equal(Object.getPrototypeOf(copy.a), Array.prototype);
    });
  `.replace(/^    import/gm, 'import'), { adapter: 'json-patch' });
  assert.equal(result.exitCode, 0, result.output);
  await assert.rejects(runFixture(source,
    "import test from 'node:test';\ntest('map', () => structuredClone(new Map()));",
    { adapter: 'json-patch' }), /Retry fixture/);
  await assert.rejects(runFixture(source,
    "import test from 'node:test';\ntest('parser', () => fixtureImportSpecifiers('x', ''));",
    { adapter: () => { throw Error('parser failed'); } }), /Retry fixture/);
});

test('native checks resolve symlinked temporary roots and clean up diagnostics', {
  skip: process.platform === 'win32',
}, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'agentbench-link-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const link = join(parent, 'alias');
  const target = await mkdtemp(join(parent, 'target-'));
  await symlink(target, link, 'dir');
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = link;
  try {
    const workspace = await Workspace.create(suite[0]);
    try {
      const result = await workspace.run('run_tests', {});
      assert.match(result.output, /AssertionError/);
      assert.doesNotMatch(result.output, /ERR_ACCESS_DENIED/);
      await workspace.run('apply_edit', { file: 'main.mjs', match: 'return entry.value;', replacement: 'return (' });
      const diagnostic = await workspace.run('lsp_diagnostics', {});
      assert.match(diagnostic.output, /<workspace>.*main.mjs/);
      assert.match(diagnostic.output, /SyntaxError/);
      assert.ok(diagnostic.outputSegments && diagnostic.outputSegments.length > 1);
      const files = await readdir(parent, { recursive: true });
      assert.ok(!files.some(file => file.includes('.syntax-')));
    } finally { await workspace.close(); }
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test('reporter rechecks prototype descriptors, symbols and ancestors after authored reads', async () => {
  const report = async (mutation: string) => {
    const result = await runFixture('', `
import test from 'node:test';
test('prototype', () => {
  const array = [];
  Object.defineProperty(array, 'observed', { get() {
    ${mutation}
    return 42;
  } });
  throw Error('test', { cause: array });
});`);
    assert.equal(result.exitCode, 1);
    return result.records.filter(record => 'unverified' in record);
  };
  assert.deepEqual(await report(''), []);
  for (const mutation of [
    "Object.defineProperty(Array.prototype, 'map', { writable: false });",
    "Object.defineProperty(Array.prototype, 'map', { get() { throw Error('unexpected'); } });",
    "Object.defineProperty(Array.prototype, 'map', { value: () => [] });",
    "Object.defineProperty(Array.prototype, Symbol.iterator, { enumerable: true });",
    "delete Array.prototype.map; Array.prototype.other = 1;",
    "Object.defineProperty(Object.prototype, '__proto__', { set: undefined });",
    "Object.setPrototypeOf(Array.prototype, null);",
  ]) {
    const reasons = await report(mutation);
    assert.ok(reasons.some(item => item.unverified === 'unsupported object prototype or brand'), mutation);
  }
});

test('scripted resolver can fall back to native TypeScript imports repeatedly after VM execution', async () => {
  const task = suite.find(item => item.id === 'ast-import-resolver')!;
  const workspace = await Workspace.create(task, true);
  try {
    for (const edit of scriptedEdit(task.id, 'ast-lsp-v2').edits) {
      assert.equal((await workspace.run('apply_edit', { file: 'main.mjs', ...edit })).exitCode, 0);
    }
    const before = await workspace.run('run_tests', {});
    assert.equal(before.testStatus, 'passed');
    // An extra edit disqualifies this exact source from the scripted fast path.
    const extra = await workspace.run('apply_edit', {
      file: 'main.mjs', match: 'export function resolveAll', replacement: '// changed\nexport function resolveAll',
    });
    assert.equal(extra.exitCode, 0);
    for (let attempt = 0; attempt < 2; attempt++) {
      const after = await workspace.run('run_tests', {});
      assert.equal(after.testStatus, 'passed', after.output);
      assert.deepEqual(after.testOutput, before.testOutput);
    }
  } finally { await workspace.close(); }
});

test('synchronous batches isolate modules, preserve later cases and reject asynchronous results', async () => {
  const options = { synchronous: true };
  const source = 'const local = 1;\nexport function read() { return local; }';
  const tests = `import test from 'node:test';
import assert from 'node:assert/strict';
import { read } from './main.mjs';
const local = 2;
test('first', () => { assert.equal(read(), local); });
test('second', () => { assert.equal(globalThis.previous, undefined); globalThis.previous = true; });`;
  const control = await runFixture(source, tests);
  assert.match(control.output, /not ok 1 - first[\s\S]*ok 2 - second/);
  for (let i = 0; i < 2; i++) assert.deepEqual(await runFixture(source, tests, options), control);
  for (const body of ['async () => {}', '() => Promise.reject(Error("late"))']) {
    await assert.rejects(runFixture('', "import test from 'node:test';\ntest('async', " + body + ');', options), /Unsupported/);
  }
});

test('scripted workspace cleanup handles unexpected directories and repeated close', async () => {
  const workspace = await Workspace.create(suite[0], true);
  const { cwd } = workspace as unknown as { cwd: string };
  try {
    await mkdir(join(cwd, 'extra'));
    await writeFile(join(cwd, 'extra', 'file'), 'leftover');
    await rm(join(cwd, 'main.mjs'));
  } finally { await workspace.close(); }
  await assert.rejects(readdir(cwd), { code: 'ENOENT' });
  await workspace.close();
});
