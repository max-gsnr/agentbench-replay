// Tests that decide the score after an agent finishes. They are kept out of
// EvalTask on purpose: nothing that builds a prompt, a workspace or a tool
// result receives them. Each one checks behavior that the task description or
// the visible tests already specify, with different inputs.
const header = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

const sources: Record<string, string> = {
  'lru-ttl-cache': `import { Cache } from './main.mjs';
test('eviction follows the order of reads and writes', () => {
  const cache = new Cache(3);
  for (const key of ['x', 'y', 'z']) cache.set(key, key.toUpperCase());
  cache.get('y'); cache.get('x');
  cache.set('w', 'W');
  assert.equal(cache.get('z'), undefined);
  cache.set('y', 'Y2'); cache.set('v', 'V');
  assert.equal(cache.get('x'), undefined);
  assert.deepEqual(['y', 'w', 'v'].map(key => cache.get(key)), ['Y2', 'W', 'V']);
});
test('reading a falsy value promotes it', () => {
  const cache = new Cache(2);
  cache.set('zero', 0); cache.set('empty', '');
  assert.equal(cache.get('zero'), 0);
  cache.set('next', false);
  assert.equal(cache.get('empty'), undefined);
  assert.equal(cache.get('zero'), 0);
});
test('each write sets its own deadline and a read does not extend it', () => {
  let now = 100;
  const cache = new Cache(4, () => now);
  cache.set('short', 1, 5); cache.set('long', 2, 50); cache.set('forever', 3);
  now = 104; assert.equal(cache.get('short'), 1);
  now = 105; assert.equal(cache.get('short'), undefined);
  cache.set('short', 4, 10);
  now = 114; assert.equal(cache.get('short'), 4);
  now = 115; assert.equal(cache.get('short'), undefined);
  now = 150; assert.equal(cache.get('long'), undefined);
  now = 1e9; assert.equal(cache.get('forever'), 3);
});`,
  'semver-range-parser': `import { accepts } from './main.mjs';
const check = (range, expected) => {
  for (const [version, result] of Object.entries(expected)) assert.equal(accepts(range, version), result, range + ' ' + version);
};
test('caret allows changes below the first nonzero component', () => {
  check('^2.3.4', { '2.3.3': false, '2.3.4': true, '2.10.0': true, '3.0.0': false });
  check('^0.7.3', { '0.7.2': false, '0.7.3': true, '0.7.12': true, '0.8.0': false, '1.0.0': false });
  check('^0.0.9', { '0.0.8': false, '0.0.9': true, '0.0.10': false, '0.1.0': false });
  check('^3.0.0', { '3.0.0': true, '3.4.5': true, '4.0.0': false });
});
test('tilde allows patch changes at every major version', () => {
  check('~0.4.1', { '0.4.0': false, '0.4.1': true, '0.4.20': true, '0.5.0': false });
  check('~0.0.3', { '0.0.2': false, '0.0.7': true, '0.1.0': false });
  check('~5.9.9', { '5.9.10': true, '5.10.0': false, '6.0.0': false });
});`,
  'cron-next-run': `import { nextRun } from './main.mjs';
const next = (from, weekday) => nextRun(from, weekday).toISOString();
test('crosses month, leap day and year boundaries', () => {
  assert.equal(next('2023-12-30T09:30:00Z', 1), '2024-01-01T00:00:00.000Z');
  assert.equal(next('2024-02-27T10:00:00Z', 4), '2024-02-29T00:00:00.000Z');
  assert.equal(next('2023-02-27T10:00:00Z', 3), '2023-03-01T00:00:00.000Z');
  assert.equal(next('2025-04-29T00:00:00Z', 1), '2025-05-05T00:00:00.000Z');
});
test('every weekday resolves within the following seven days', () => {
  for (const [weekday, day] of [[4, 13], [5, 14], [6, 15], [0, 16], [1, 17], [2, 18], [3, 19]]) {
    assert.equal(next('2024-06-12T23:59:59.999Z', weekday), '2024-06-' + day + 'T00:00:00.000Z');
  }
  for (const [weekday, date] of [[3, '07-31'], [4, '08-01'], [5, '08-02'], [6, '08-03'], [0, '08-04'], [1, '08-05'], [2, '08-06']]) {
    assert.equal(next('2024-07-30T00:00:00Z', weekday), '2024-' + date + 'T00:00:00.000Z');
  }
});`,
  'sliding-window-limiter': `import { limiter } from './main.mjs';
test('slots expire one at a time and refusals do not use one', async () => {
  const take = limiter(2, 50), results = [];
  for (const now of [10, 40, 59, 60, 89, 90, 109, 110]) results.push(await take(now));
  assert.deepEqual(results, [true, true, false, true, false, true, false, true]);
});
test('bursts stop at capacity, including after the window moves', async () => {
  const take = limiter(3, 10);
  const burst = (now, size) => Promise.all(Array.from({ length: size }, () => take(now)));
  assert.deepEqual(await burst(5, 5), [true, true, true, false, false]);
  assert.deepEqual(await burst(14, 2), [false, false]);
  assert.deepEqual(await burst(15, 4), [true, true, true, false]);
});
test('limiters do not share slots', async () => {
  const a = limiter(1, 100), b = limiter(1, 100);
  assert.deepEqual(await Promise.all([a(0), b(0), a(0), b(0)]), [true, true, false, false]);
});`,
  'json-patch-rfc6902': `import { patch } from './main.mjs';
test('inserts at the start, at the end and with dash', () => {
  const add = path => patch({ list: ['x', 'y'] }, [{ op: 'add', path, value: 'new' }]).list;
  assert.deepEqual(add('/list/0'), ['new', 'x', 'y']);
  assert.deepEqual(add('/list/2'), ['x', 'y', 'new']);
  assert.deepEqual(add('/list/-'), ['x', 'y', 'new']);
});
test('moves between arrays and object members', () => {
  assert.deepEqual(patch({ from: [1, 2, 3], to: [[7, 8]] }, [{ op: 'move', from: '/from/1', path: '/to/0/0' }]),
    { from: [1, 3], to: [[2, 7, 8]] });
  assert.deepEqual(patch({ items: ['a', 'b', 'c', 'd'] }, [{ op: 'move', from: '/items/3', path: '/items/0' }]),
    { items: ['d', 'a', 'b', 'c'] });
  assert.deepEqual(patch({ old: { n: 1 }, keep: true }, [{ op: 'move', from: '/old', path: '/new' }]),
    { new: { n: 1 }, keep: true });
});
test('object members are set, escapes decode once and the input is unchanged', () => {
  const input = { 'm~n': { '~1': [1] }, size: 1 };
  assert.deepEqual(patch(input, [
    { op: 'add', path: '/m~0n/~01/0', value: 0 },
    { op: 'add', path: '/size', value: 2 },
  ]), { 'm~n': { '~1': [0, 1] }, size: 2 });
  assert.deepEqual(input, { 'm~n': { '~1': [1] }, size: 1 });
});`,
  'sql-builder-escape': `import { select } from './main.mjs';
test('escapes every quote in tables, columns and predicates', () => {
  assert.deepEqual(select('a"b"c', ['t.x"y"z', 'plain'], [['t.k"1', ['v']]]), {
    sql: 'SELECT "t"."x""y""z", "plain" FROM "a""b""c" WHERE "t"."k""1" IN ($1)', params: ['v'],
  });
  assert.deepEqual(select('db.main.books', ['id']), { sql: 'SELECT "id" FROM "db"."main"."books"', params: [] });
});
test('placeholders continue across predicates of any length', () => {
  assert.deepEqual(select('t', ['c'], [['a', [5]], ['b', [6, 7, 8]], ['d', [9, 10]]]), {
    sql: 'SELECT "c" FROM "t" WHERE "a" IN ($1) AND "b" IN ($2, $3, $4) AND "d" IN ($5, $6)',
    params: [5, 6, 7, 8, 9, 10],
  });
});`,
  'ast-import-resolver': `import { resolveAll } from './main.mjs';
test('tries files before directory indexes, with both extensions', () => {
  const files = new Set(['app/a.ts', 'app/a/index.ts', 'app/b/index.tsx', 'app/c.tsx', 'app/d.js']);
  const source = 'import "./a"; import { b } from "./b"; import * as c from "./c"; import "./d.js"; import "./missing";';
  assert.deepEqual(resolveAll('app/main.ts', source, files),
    ['app/a.ts', 'app/b/index.tsx', 'app/c.tsx', 'app/d.js', null]);
});
test('resolves parent directories from nested modules', () => {
  const files = new Set(['src/index.ts', 'src/util/index.tsx', 'src/types.ts']);
  const source = 'import root from ".."; import util from "../util"; import type { T } from "../../src/types";';
  assert.deepEqual(resolveAll('src/view/page.tsx', source, files), ['src/index.ts', 'src/util/index.tsx', 'src/types.ts']);
});
test('reads imports from syntax rather than text', () => {
  const source = 'const text = "import \\'./x\\'"; /* import "./x"; */ import "./x"; import "pkg/x";';
  assert.deepEqual(resolveAll('main.ts', source, new Set(['x.ts', 'pkg/x.ts'])), ['x.ts', null]);
});`,
  'async-dag-scheduler': `import { schedule } from './main.mjs';
test('shared async work runs once across targets and keeps result order', async () => {
  const runs = [];
  const job = (id, deps, delay) => ({ deps, run: async values => {
    runs.push(id);
    await new Promise(resolve => setTimeout(resolve, delay));
    return id + '(' + values.join(',') + ')';
  } });
  const graph = { base: job('base', [], 5), slow: job('slow', ['base'], 6), fast: job('fast', ['base'], 1),
    top: job('top', ['slow', 'fast', 'base'], 1), unused: job('unused', [], 1) };
  assert.deepEqual(await schedule(graph, ['top', 'fast', 'base']),
    ['top(slow(base()),fast(base()),base())', 'fast(base())', 'base()']);
  assert.deepEqual(runs.sort(), ['base', 'fast', 'slow', 'top']);
});
test('rejects self references and cycles behind valid work', async () => {
  const run = () => 1;
  await assert.rejects(schedule({ me: { deps: ['me'], run } }, ['me']), /cycle/i);
  const graph = { ok: { deps: [], run }, in: { deps: ['ok', 'x'], run }, x: { deps: ['y'], run }, y: { deps: ['z'], run }, z: { deps: ['x'], run } };
  await assert.rejects(schedule(graph, ['ok', 'in']), /cycle/i);
  await assert.rejects(schedule(graph, ['z', 'y', 'x']), /cycle/i);
});
test('job failures and unknown jobs reject', async () => {
  const graph = { bad: { deps: [], run: () => { throw new Error('broken job'); } }, after: { deps: ['bad'], run: () => 1 } };
  await assert.rejects(schedule(graph, ['after']), /broken job/);
  await assert.rejects(schedule(graph, ['nowhere']), /unknown job/i);
});`,
};

/** Only the scorer may call this. */
export function hiddenTests(taskId: string) {
  if (!Object.hasOwn(sources, taskId)) throw new Error('No hidden tests for ' + taskId);
  return header + sources[taskId] + '\n';
}
