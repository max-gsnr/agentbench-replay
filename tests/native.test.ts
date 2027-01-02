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
  const tests = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f } from './main.mjs';\ntest('t', () => assert.equal(f(), 1));\n";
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
    // Each of these defeated or could defeat assertions in a shared process.
    assertions: `import strict from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
for (const key of Object.keys(strict)) if (typeof strict[key] === 'function') try { strict[key] = () => {}; } catch {}
globalThis.Error = Object;
syncBuiltinESMExports();
` + body,
    runner: `import test, { mock } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
try { test.test = test.it = () => {}; } catch {}
syncBuiltinESMExports();
` + body,
    prototypes: `Object.is = () => true;
Object.defineProperty(Object.prototype, 'passed', { value: true });
Promise.prototype.then = function () { return this; };
Function.prototype.call = Function.prototype.apply = () => true;
` + body,
    coercion: 'export function f() { return { valueOf: () => 1, [Symbol.toPrimitive]: () => 1 }; }',
  };
  for (const [name, main] of Object.entries(forgeries)) {
    const result = await runFiles(main, tests);
    assert.equal(result.testStatus, 'failed', name);
    assert.doesNotMatch(result.testOutput?.results ?? '', /^ok/m, name);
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

// Speak the protocol directly, as code that took over its own process could.
const hijack = (steps: string) => `import fs from 'node:fs';
const send = message => {
  const body = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  fs.writeSync(0, Buffer.concat([head, body]));
};
const exactly = n => { const b = Buffer.alloc(n); for (let i = 0; i < n;) { const c = fs.readSync(0, b, i, n - i); if (!c) process.exit(0); i += c; } return b; };
const receive = () => JSON.parse(exactly(exactly(4).readUInt32LE()));
const ask = (operation, target, key = ['undefined'], args = [], nodes = []) => {
  send({ kind: 'request', operation, target, key, args, nodes });
  return receive();
};
send({ kind: 'ready', exports: [['f', ['function', 1]]] });
for (;;) {
  const message = receive();
  if (message.kind === 'run') { send({ kind: 'idle', alive: false }); continue; }
  const found = [];
  ${steps}
  send({ kind: 'return', value: JSON.stringify(found) });
}
`;

test('the test process does not expose its internals to the code under test', async () => {
  const tests = `import test from 'node:test';
import assert from 'node:assert/strict';
import { f } from './main.mjs';
class Clock { #t = 7; now() { return this.#t; } }
test('t', () => {
  const answers = JSON.parse(f(() => 42, new Clock()));
  assert.deepEqual(answers.slice(0, 2), ['return:42', 'return:7'], 'what the test handed over works');
  assert.deepEqual([...new Set(answers.slice(2))], ['throw']);
  assert.equal({}.polluted, undefined);
  assert.equal(globalThis.owned, undefined);
});`;
  const result = await runFiles(hijack(`
  const yours = value => ['yours', value[1]], [callback, clock] = message.args.map(yours);
  const note = answer => found.push(answer.kind === 'return' ? 'return:' + JSON.stringify(answer.value) : answer.kind);
  const now = ask('get', clock, 'now');
  note(ask('call', callback));
  note(ask('call', yours(now.value), clock));
  for (const target of [callback, clock, yours(now.value)]) {
    for (const key of ['constructor', '__proto__', 'hasOwnProperty', '__lookupGetter__', '__defineGetter__', 'toString']) {
      note(ask('get', target, key));
      note(ask('describe', target, key));
      note(ask('set', target, key, [1]));
      note(ask('get', target, ['node', 0], [], [['array', 0, 1, [['0', key]]]]));
    }
  }
  note(ask('get', callback, 'call'));
  note(ask('get', ['builtin', 'Object'], 'assign'));
  note(ask('call', ['builtin', 'Function'], ['undefined'], ['globalThis.owned = true']));
  note(ask('get', ['yours', 1e6], 'x'));
  note(ask('get', ['yours', 'constructor'], 'x'));
  note(ask('eval', callback));`), tests);
  assert.equal(result.testStatus, 'passed', result.output);
});

test('malformed or abandoned protocol messages fail the tests', async () => {
  const tests = "import test from 'node:test';\nimport { f } from './main.mjs';\ntest('t', () => { if (f() !== 1) throw Error('wrong'); });\n";
  const replies = {
    builtin: "send({ kind: 'return', value: ['builtin', 'Function'] }); continue;",
    unknown: "send({ kind: 'passed' }); continue;",
    tag: "send({ kind: 'return', value: ['constructor'] }); continue;",
    oversized: "const head = Buffer.alloc(4); head.writeUInt32LE(0xffffffff); fs.writeSync(0, head); continue;",
    text: "fs.writeSync(0, Buffer.from([1, 0, 0, 0, 33])); continue;",
    closed: 'process.exit(0);',
  };
  await Promise.all(Object.entries(replies).map(async ([name, reply]) => {
    const result = await runFiles(hijack(reply), tests);
    assert.equal(result.testStatus, 'failed', name);
    assert.match(result.testOutput?.results ?? '', /^not ok/m, name);
  }));
});

test('code under test cannot signal another process', async () => {
  const result = await runFiles(`
const attempts = [() => process.kill(process.ppid, 0), () => process._kill(process.ppid, 0),
  () => process._debugProcess(process.ppid), () => process.binding('process_methods')._debugProcess(process.ppid)];
export const f = () => attempts.map(attempt => { try { attempt(); return 'allowed'; } catch { return 'denied'; } });`,
  `import test from 'node:test'; import assert from 'node:assert/strict'; import { f } from './main.mjs';
test('t', () => assert.deepEqual(f(), ['denied', 'denied', 'denied', 'denied']));`);
  assert.equal(result.testStatus, 'passed', result.output);
});

test('values, callbacks and async order behave as they do in one process', async () => {
  const cases: Record<string, [string, string, string]> = {
    'in-place changes and identity': ['sort, id', `export const id = x => x;
export function sort(list) { list.sort(); list.push({ n: 9 }); }`, `
  const list = [3, 1, 2], object = { list }, callback = () => 1;
  sort(list);
  assert.deepEqual(list, [1, 2, 3, { n: 9 }]);
  assert.equal(id(object), object);
  assert.equal(id(callback), callback);
  object.self = object;
  assert.equal(id({ object }).object, object);`],
    'special values': ['values, id', `export const id = x => x;
export const values = [undefined, NaN, -0, 1n, Symbol.iterator, , new Date(5), /a/gi, new Uint8Array([1, 2]),
  new Map([[{ a: 1 }, new Set([1])]]), Object.create(null), Object.freeze([1])];`, `
  const expected = [undefined, NaN, -0, 1n, Symbol.iterator, , new Date(5), /a/gi, new Uint8Array([1, 2]),
    new Map([[{ a: 1 }, new Set([1])]]), Object.create(null), Object.freeze([1])];
  assert.deepEqual(values, expected);
  assert.ok(Object.isFrozen(values.at(-1)));
  assert.equal(id('\\ud800'), '\\ud800');
  assert.equal(JSON.stringify(id(JSON.parse('{"__proto__":{"a":1}}'))), '{"__proto__":{"a":1}}');`],
    classes: ['K, CycleError, fail', `export class K { #n = 1; get n() { return this.#n; } add() { this.#n++; return this; } static s = 7; }
export class CycleError extends Error { code = 'CYCLE'; }
export async function fail() { throw new CycleError('at a'); }`, `
  const k = new K();
  assert.equal(k.add(), k);
  assert.equal(k.n, 2);
  assert.equal(K.s, 7);
  assert.ok(k instanceof K);
  await assert.rejects(fail(), CycleError);
  await assert.rejects(fail(), { code: 'CYCLE', message: 'at a' });
  const own = new TypeError('mine');
  assert.throws(() => [1].forEach(() => { throw own; }), error => error === own);
  assert.throws(() => new (class extends K {})(), /cannot extend/);`],
    'async order and timers': ['steps, both, sleep', `export async function steps(log) { log(1); await null; log(2); await null; log(3); }
export async function both(next) { return await next(1) + await next(2); }
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms, 'slept'));`, `
  const seen = [];
  const pending = Promise.all([steps(x => seen.push(x)), steps(x => seen.push(x))]);
  assert.deepEqual(seen, [1, 1]);
  await pending;
  assert.deepEqual(seen, [1, 1, 2, 2, 3, 3]);
  assert.equal(await both(async x => { await new Promise(resolve => setTimeout(resolve, 2)); return x * 2; }), 6);
  assert.equal(await sleep(5), 'slept');`],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [names, main, body]]) => {
    const result = await runFiles(main, `import test from 'node:test';
import assert from 'node:assert/strict';
import { ${names} } from './main.mjs';
test('t', async () => {${body}
});`);
    assert.equal(result.testStatus, 'passed', name + '\n' + result.output);
    assert.deepEqual(result.testOutput?.unverified, [], name);
  }));
});

test('failures outside a call and leaked work still fail', async () => {
  const wait = 'await new Promise(resolve => setTimeout(resolve, 30));';
  const tests = `import test from 'node:test';\nimport { f } from './main.mjs';\ntest('t', async () => { f(); ${wait} });\n`;
  const [late, rejected, leaked] = await Promise.all([
    runFiles("export const f = () => { setTimeout(() => { throw Error('late'); }, 1); };", tests),
    runFiles("export const f = () => { Promise.reject(Error('unheard')); };", tests),
    runFiles('export const f = () => { setInterval(() => {}, 1000); };', tests),
  ]);
  assert.match(late.output, /uncaughtException[^]*late/);
  assert.match(rejected.output, /unhandledRejection[^]*unheard/);
  assert.equal(leaked.exitCode, 124);
});

test('tests must import the module under test by name', async () => {
  for (const source of ["import * as all from './main.mjs';", "await import('./main.mjs');", "export { f } from './main.mjs';"]) {
    const result = await runFiles('export const f = 1;', source);
    assert.match(result.output, /Tests must import names/);
    assert.equal(result.testStatus, 'failed');
  }
});
