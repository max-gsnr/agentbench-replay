import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { renderTests } from '../src/harness/test-reporter.js';
import { Workspace } from '../src/harness/tools.js';
import { scriptedEdit, suite } from '../src/tasks/suite.js';
import type { EvalTask } from '../src/types.js';

async function runFiles(main: string, tests: string) {
  const workspace = await Workspace.create({ ...suite[0], files: { 'main.mjs': main, 'main.test.mjs': tests } });
  try { return await workspace.run('run_tests', {}); }
  finally { await workspace.close(); }
}

async function repair(task: EvalTask, edits: { match: string; replacement: string }[]) {
  const workspace = await Workspace.create(task);
  try {
    for (const edit of edits) {
      assert.equal((await workspace.run('apply_edit', { file: 'main.mjs', ...edit })).exitCode, 0);
    }
    return await workspace.run('run_tests', {});
  } finally { await workspace.close(); }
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

test('every complete fix passes and execution does not depend on fixture identity', async () => {
  for (const task of suite) {
    const plan = scriptedEdit(task.id, task.id === 'semver-range-parser' ? 'baseline-grep-v1' : 'ast-lsp-v2');
    assert.equal(plan.partial, false);
    // The harness must treat an unfamiliar task exactly like a bundled one.
    const unfamiliar = { ...structuredClone(task), id: 'unfamiliar', title: 'Unfamiliar' };
    const [bundled, other] = await Promise.all([repair(task, plan.edits), repair(unfamiliar, plan.edits)]);
    assert.equal(bundled.testStatus, 'passed', task.id);
    assert.deepEqual(bundled.testOutput?.unverified, [], task.id);
    assert.deepEqual(other, bundled, task.id);
  }
});

test('tests run in a separate process that contains hangs, exits and global state', async () => {
  const tests = "import test from 'node:test';\nimport { f } from './main.mjs';\ntest('t', () => f());\n";
  const [hung, exited, leaked] = await Promise.all([
    runFiles('export function f() { while (true) {} }', tests),
    runFiles('process.exit(0);\nexport function f() {}', tests),
    runFiles('export function f() { globalThis.agentbenchSentinel = true; }', tests),
  ]);
  assert.equal(hung.exitCode, 124);
  assert.equal(hung.testStatus, 'failed');
  assert.ok(hung.testOutput?.unverified?.includes('command timed out'));
  assert.equal(exited.testStatus, 'failed', 'An early exit is not a pass');
  assert.equal(leaked.testStatus, 'passed');
  assert.ok(!('agentbenchSentinel' in globalThis));
});

test('syntax errors reach both diagnostics and test evidence', async () => {
  const workspace = await Workspace.create(suite[0]);
  try {
    await workspace.run('apply_edit', { file: 'main.mjs', match: 'return entry.value;', replacement: 'return (' });
    const diagnostics = await workspace.run('lsp_diagnostics', {});
    assert.equal(diagnostics.exitCode, 1);
    assert.match(diagnostics.output, /SyntaxError:/);
    const result = await workspace.run('run_tests', {});
    assert.equal(result.testStatus, 'failed');
    assert.match(result.testOutput?.report ?? '', /name: 'SyntaxError'/);
  } finally { await workspace.close(); }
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
    assert.deepEqual(await readdir(target), []);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test('reporter rechecks prototype descriptors, symbols and ancestors after authored reads', async () => {
  const report = async (mutation: string) => {
    const result = await runFiles('', `
import test from 'node:test';
test('prototype', () => {
  const array = [];
  Object.defineProperty(array, 'observed', { get() {
    ${mutation}
    return 42;
  } });
  throw Error('test', { cause: array });
});`);
    assert.equal(result.testStatus, 'failed');
    return result.testOutput!.unverified!;
  };
  assert.deepEqual(await report(''), []);
  for (const mutation of [
    "Object.defineProperty(Array.prototype, 'map', { writable: false });",
    "Object.defineProperty(Array.prototype, 'map', { value: () => [] });",
    "Object.defineProperty(Array.prototype, Symbol.iterator, { enumerable: true });",
    "delete Array.prototype.map; Array.prototype.other = 1;",
    "Object.defineProperty(Object.prototype, '__proto__', { set: undefined });",
    "Object.setPrototypeOf(Array.prototype, null);",
  ]) assert.ok((await report(mutation)).length, mutation);
});

test('code under test cannot forge a verdict or records', async () => {
  const tests = "import test from 'node:test';\nimport { f } from './main.mjs';\ntest('t', () => { if (f() !== 1) throw Error('wrong'); });\n";
  const body = 'export function f() { return 2; }';
  const forgeries = {
    pipe: "import fs from 'node:fs';\nfs.writeSync(4, 'true\\n');\nprocess.exit(0);\n" + body,
    records: `import fs from 'node:fs';
fs.writeSync(4, JSON.stringify({ result: 'ok 1 - t' }) + '\\ntrue\\n');
process.exit(0);\n` + body,
    stdout: "import fs from 'node:fs';\nfs.writeSync(1, '# tests 1\\n# pass 1\\n# fail 0\\n');\nprocess.exit(0);\n" + body,
    key: "import fs from 'node:fs';\nlet key = '';\ntry { key = fs.readFileSync(5, 'utf8'); } catch {}\nfs.writeSync(4, key + 'true\\n');\nprocess.exit(0);\n" + body,
    intercepted: `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.writeSync;
fs.writeSync = (fd, text) => write(fd, String(text).replace(/false\\n$/, 'true\\n'));
syncBuiltinESMExports();
const stringify = JSON.stringify;
JSON.stringify = value => value === false ? 'true' : stringify(value);
process.on('exit', () => { process.exitCode = 0; });
` + body,
  };
  for (const [name, main] of Object.entries(forgeries)) {
    const result = await runFiles(main, tests);
    assert.equal(result.testStatus, 'failed', name);
    assert.doesNotMatch(result.testOutput?.results ?? '', /^ok/m, name);
    if (name !== 'intercepted') assert.ok(result.testOutput?.unverified?.includes('summary not delivered'), name);
  }
});

test('workspace paths printed to either stream do not change evidence between runs', async () => {
  const tests = "import test from 'node:test';\nimport './main.mjs';\ntest('t', () => {});\n";
  for (const channel of ['log', 'error']) {
    const main = (text: string) => 'console.' + channel + '(' + text + ');';
    const [a, b, literal] = await Promise.all([
      runFiles(main('import.meta.url'), tests), runFiles(main('import.meta.url'), tests),
      runFiles(main("'file://<workspace>/main.mjs'"), tests),
    ]);
    assert.match(a.output, /^file:\/\/<workspace>\/main\.mjs$/m);
    assert.deepEqual(a, b);
    // A program that prints the placeholder itself remains distinguishable.
    assert.equal(a.output, literal.output);
    assert.notDeepEqual(a.testOutput, literal.testOutput);
  }
});
