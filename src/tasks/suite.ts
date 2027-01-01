import type { EvalTask } from '../types.js';

interface Fixture {
  id: string;
  title: string;
  description: string;
  sym: string;
  starter: string;
  before: string | string[];
  fixed: string | string[];
  partialA?: string;
  partialB?: string;
  test: string;
}

const fixtures: Fixture[] = [
  {
    id: "lru-ttl-cache",
    title: "LRU cache drops fresh entries",
    description: "Reads must refresh recency, and expired entries must disappear at the deadline.",
    sym: "get",
    starter: `export class Cache {
  #entries = new Map();
  constructor(capacity, clock = Date.now) { this.capacity = capacity; this.clock = clock; }
  set(key, value, ttl = Infinity) {
    this.#entries.delete(key);
    this.#entries.set(key, { value, deadline: this.clock() + ttl });
    if (this.#entries.size > this.capacity) this.#entries.delete(this.#entries.keys().next().value);
  }
  get(key) {
    const entry = this.#entries.get(key);
    if (!entry || entry.deadline < this.clock()) return undefined;
    return entry.value;
  }
}`,
    before: `    if (!entry || entry.deadline < this.clock()) return undefined;`,
    fixed: `    if (!entry) return undefined;
    this.#entries.delete(key);
    if (entry.deadline <= this.clock()) return undefined;
    this.#entries.set(key, entry);`,
    test: `import { Cache } from './main.mjs';
test('a read promotes the key before eviction', () => {
  const cache = new Cache(2);
  cache.set('a', 1); cache.set('b', 2); assert.equal(cache.get('a'), 1);
  cache.set('c', 3); assert.equal(cache.get('b'), undefined);
});
test('expiry includes the deadline', () => {
  let now = 0;
  const cache = new Cache(2, () => now);
  cache.set('a', 1, 20); now = 19; assert.equal(cache.get('a'), 1);
  now = 20; assert.equal(cache.get('a'), undefined);
});`,
  },
  {
    id: "semver-range-parser",
    title: "Caret ranges break on zero majors",
    description: "Apply caret and tilde upper bounds at the correct component for complete numeric versions.",
    sym: "accepts",
    starter: `const parts = value => value.split('.').map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function accepts(range, version) {
  const mode = range[0];
  const lo = parts(range.slice(1));
  const v = parts(version);
  const [major, minor, patch] = lo;
  const hi = mode === '^' ? [major + 1, 0, 0] : [major, minor, patch + 1];
  return compare(v, lo) >= 0 && compare(v, hi) < 0;
}`,
    before: `  const hi = mode === '^' ? [major + 1, 0, 0] : [major, minor, patch + 1];`,
    fixed: `  const hi = mode === '~' || (major === 0 && minor > 0) ? [major, minor + 1, 0]
    : major > 0 ? [major + 1, 0, 0] : [0, 0, patch + 1];`,
    partialB: `  const hi = mode === '~' || major === 0 ? [major, minor + 1, 0] : [major + 1, 0, 0];`,
    test: `import { accepts } from './main.mjs';
test('caret clamps zero-major and zero-minor releases', () => {
  assert.equal(accepts('^0.2.1', '0.2.9'), true);
  assert.equal(accepts('^0.2.1', '0.3.0'), false);
  assert.equal(accepts('^0.0.4', '0.0.5'), false);
  assert.equal(accepts('^1.2.3', '1.9.0'), true);
});
test('tilde includes patches until the next minor', () => {
  assert.equal(accepts('~1.2.3', '1.2.9'), true);
  assert.equal(accepts('~1.2.3', '1.3.0'), false);
});`,
  },
  {
    id: "cron-next-run",
    title: "Weekly job skips month rollover",
    description: "Find the next strictly future UTC weekday at midnight, including across month boundaries.",
    sym: "nextRun",
    starter: `export function nextRun(from, weekday) {
  const cursor = new Date(from);
  cursor.setUTCHours(0, 0, 0, 0);
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  for (let offset = 0; offset < 7; offset++) {
    if (cursor.getUTCDay() === weekday) return cursor;
    cursor.setUTCDate(from.getUTCDate() + offset + 2);
  }
  throw new RangeError('Invalid weekday');
}`,
    before: `    cursor.setUTCDate(from.getUTCDate() + offset + 2);`,
    fixed: `    cursor.setUTCDate(cursor.getUTCDate() + 1);`,
    test: `import { nextRun } from './main.mjs';
test('finds Tuesday on the other side of a month', () => {
  assert.equal(nextRun('2024-02-29T12:00:00Z', 2).toISOString(), '2024-03-05T00:00:00.000Z');
});
test('same weekday schedules next week rather than now', () => {
  assert.equal(nextRun('2024-01-07T00:00:00Z', 0).toISOString(), '2024-01-14T00:00:00.000Z');
});`,
  },
  {
    id: "sliding-window-limiter",
    title: "Rate window is off by one",
    description: "Expire old slots exactly at the cutoff; parallel callers in a burst must not exceed capacity.",
    sym: "take",
    starter: `export function limiter(limit, windowMs) {
  let hits = [];
  return async function take(now) {
    hits = hits.filter(time => time >= now - windowMs);
    if (hits.length >= limit) return false;
    await Promise.resolve();
    hits.push(now);
    return true;
  };
}`,
    before: `    hits = hits.filter(time => time >= now - windowMs);
    if (hits.length >= limit) return false;
    await Promise.resolve();`,
    fixed: `    hits = hits.filter(time => time > now - windowMs);
    if (hits.length >= limit) return false;`,
    test: `import { limiter } from './main.mjs';
test('a slot becomes available exactly at the cutoff', async () => {
  const take = limiter(1, 100);
  assert.equal(await take(0), true); assert.equal(await take(99), false);
  assert.equal(await take(100), true);
});
test('same-tick burst cannot claim the same slot', async () => {
  const take = limiter(1, 100);
  assert.deepEqual(await Promise.all([take(0), take(0), take(0)]), [true, false, false]);
});`,
  },
  {
    id: "json-patch-rfc6902",
    title: "JSON Patch moves replace array items",
    description: "Resolve nested pointers and insert array items after the move source is removed.",
    sym: "write",
    starter: `const segments = path => path.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
function location(state, path) {
  const pieces = segments(path);
  const key = pieces.pop();
  return [pieces.reduce((node, part) => node[part], state), key];
}
function write(parent, key, value) {
  if (Array.isArray(parent) && key === '-') parent.push(value);
  else parent[key] = value;
}
export function patch(doc, ops) {
  const state = structuredClone(doc);
  for (const op of ops) {
    if (op.op === 'move') {
      const [source, key] = location(state, op.from);
      const value = source[key];
      if (Array.isArray(source)) source.splice(Number(key), 1); else delete source[key];
      write(...location(state, op.path), value);
    } else if (op.op === 'add') {
      write(...location(state, op.path), op.value);
    }
  }
  return state;
}`,
    before: `  if (Array.isArray(parent) && key === '-') parent.push(value);
  else parent[key] = value;`,
    fixed: `  if (Array.isArray(parent)) parent.splice(key === '-' ? parent.length : Number(key), 0, value);
  else parent[key] = value;`,
    partialA: `  if (Array.isArray(parent) && key !== '-') parent.splice(Number(key), 0, value);
  else parent[key] = value;`,
    test: `import { patch } from './main.mjs';
test('adds into a nested array without replacing', () => {
  assert.deepEqual(patch({ box: { 'a/b': [1, 3] } }, [{ op: 'add', path: '/box/a~1b/1', value: 2 }]),
    { box: { 'a/b': [1, 2, 3] } });
});
test('move within the same array and append with dash', () => {
  assert.deepEqual(patch({ items: ['a', 'b', 'c'] }, [
    { op: 'move', from: '/items/0', path: '/items/1' },
    { op: 'move', from: '/items/0', path: '/items/-' },
  ]), { items: ['a', 'c', 'b'] });
});`,
  },
  {
    id: "sql-builder-escape",
    title: "Query builder misquotes identifiers",
    description: "Quote identifier segments and assign separate placeholders across each predicate.",
    sym: "quote",
    starter: `const quote = field => '"' + field + '"';
export function select(table, columns, conditions = []) {
  const params = [];
  const predicates = conditions.map(([field, values]) => {
    const offset = params.length + 1;
    params.push(...values);
    return quote(field) + ' IN (' + values.map(() => '$' + offset).join(', ') + ')';
  });
  const base = 'SELECT ' + columns.map(quote).join(', ') + ' FROM ' + quote(table);
  return { sql: base + (predicates.length ? ' WHERE ' + predicates.join(' AND ') : ''), params };
}`,
    before: [`const quote = field => '"' + field + '"';`, `values.map(() => '$' + offset)`],
    fixed: [`const quote = field => field.split('.').map(part => '"' + part.replaceAll('"', '""') + '"').join('.');`, `values.map((_, index) => '$' + (offset + index))`],
    test: `import { select } from './main.mjs';
test('quotes each segment of a qualified identifier', () => {
  assert.equal(select('app.books', ['book"title']).sql, 'SELECT "book""title" FROM "app"."books"');
});
test('numbers parameters across lists and predicates', () => {
  assert.deepEqual(select('books', ['id'], [['id', [1, 2]], ['year', [2000]]]), {
    sql: 'SELECT "id" FROM "books" WHERE "id" IN ($1, $2) AND "year" IN ($3)', params: [1, 2, 2000],
  });
});`,
  },
  {
    id: "ast-import-resolver",
    title: "Relative imports miss index modules",
    description: "Use a TypeScript syntax tree to discover imports and resolve local extension and directory candidates.",
    sym: "resolveImport",
    starter: `import ts from 'typescript';
import path from 'node:path';
function resolveImport(from, specifier, files) {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  return files.has(base) ? base : null;
}
export function resolveAll(from, source, files) {
  const tree = ts.createSourceFile(from, source, ts.ScriptTarget.Latest, true);
  return tree.statements.filter(node => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
    .map(node => resolveImport(from, node.moduleSpecifier.text, files));
}`,
    before: `  return files.has(base) ? base : null;`,
    fixed: `  return [base, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx']
    .find(candidate => files.has(candidate)) ?? null;`,
    partialA: `  return [base, base + '.ts', base + '.tsx'].find(candidate => files.has(candidate)) ?? null;`,
    test: `import { resolveAll } from './main.mjs';
test('finds extensionless, explicit and directory imports', () => {
  const files = new Set(['src/ui.tsx', 'src/lib/index.ts', 'shared/types.ts']);
  const source = 'import UI from "./ui"; import "./lib"; import "../shared/types.ts";';
  assert.deepEqual(resolveAll('src/main.ts', source, files), ['src/ui.tsx', 'src/lib/index.ts', 'shared/types.ts']);
});
test('ignores import-like comments and leaves packages unresolved', () => {
  assert.deepEqual(resolveAll('main.ts', '// import "./fake"\\nimport "external";', new Set()), [null]);
});`,
  },
  {
    id: "async-dag-scheduler",
    title: "DAG jobs run twice or recurse",
    description: "Memoize shared pending work while still rejecting dependencies that revisit an ancestor.",
    sym: "visit",
    starter: `export async function schedule(graph, targets) {
  const completed = new Map();
  async function visit(id) {
    if (completed.has(id)) return completed.get(id);
    const job = graph[id];
    if (!job) throw new Error('Unknown job: ' + id);
    const deps = await Promise.all(job.deps.map(visit));
    const output = await job.run(deps);
    completed.set(id, output);
    return output;
  }
  return Promise.all(targets.map(visit));
}`,
    before: `  async function visit(id) {
    if (completed.has(id)) return completed.get(id);
    const job = graph[id];
    if (!job) throw new Error('Unknown job: ' + id);
    const deps = await Promise.all(job.deps.map(visit));
    const output = await job.run(deps);
    completed.set(id, output);
    return output;
  }
  return Promise.all(targets.map(visit));`,
    fixed: `  async function visit(id, ancestors) {
    if (ancestors.has(id)) throw new Error('Cycle at ' + id);
    if (completed.has(id)) return completed.get(id);
    const job = graph[id];
    if (!job) throw new Error('Unknown job: ' + id);
    const next = new Set([...ancestors, id]);
    const pending = Promise.resolve().then(async () => job.run(await Promise.all(job.deps.map(dep => visit(dep, next)))));
    completed.set(id, pending);
    return pending;
  }
  // Check the complete dependency graph before parallel traversal: two
  // independent roots can otherwise wait on each other's cached promise.
  const checked = new Set();
  function validate(id, active = new Set()) {
    if (active.has(id)) throw new Error('Cycle at ' + id);
    if (checked.has(id)) return;
    if (!graph[id]) throw new Error('Unknown job: ' + id);
    active.add(id);
    for (const dep of graph[id].deps) validate(dep, active);
    active.delete(id);
    checked.add(id);
  }
  targets.forEach(id => validate(id));
  return Promise.all(targets.map(id => visit(id, new Set())));`,
    partialA: `  async function visit(id, ancestors) {
    if (ancestors.has(id)) throw new Error('Cycle at ' + id);
    if (completed.has(id)) return completed.get(id);
    const job = graph[id];
    if (!job) throw new Error('Unknown job: ' + id);
    const next = new Set([...ancestors, id]);
    const deps = await Promise.all(job.deps.map(dep => visit(dep, next)));
    const output = await job.run(deps);
    completed.set(id, output);
    return output;
  }
  return Promise.all(targets.map(id => visit(id, new Set())));`,
    test: `import { schedule } from './main.mjs';
test('diamond shares pending job work', async () => {
  let count = 0;
  const graph = {
    root: { deps: [], run: () => ++count },
    left: { deps: ['root'], run: ([value]) => value + 1 },
    right: { deps: ['root'], run: ([value]) => value + 2 },
    end: { deps: ['left', 'right'], run: values => values.reduce((a, b) => a + b) },
  };
  assert.deepEqual(await schedule(graph, ['end']), [5]);
  assert.equal(count, 1);
});
test('rejects cycles, including parallel entry points', async () => {
  const graph = { a: { deps: ['b'] }, b: { deps: ['a'] } };
  await assert.rejects(schedule(graph, ['a']), /cycle/i);
  await assert.rejects(schedule(graph, ['a', 'b']), /cycle/i);
});`,
  },
];

export const suite: EvalTask[] = fixtures.map(({ id, title, description, starter, test }) => ({
  id, title, description,
  files: {
    'main.mjs': starter + '\n',
    'main.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" + test + '\n',
  },
}));

export function scriptedEdit(taskId: string, config: 'baseline-grep-v1' | 'ast-lsp-v2') {
  const fixture = fixtures.find(item => item.id === taskId);
  if (!fixture) throw new Error('No scripted agent for ' + taskId);
  const partial = config === 'baseline-grep-v1' ? fixture.partialA : fixture.partialB;
  const before = [fixture.before].flat();
  const after = [partial ?? fixture.fixed].flat();
  return {
    query: fixture.sym,
    edits: before.map((match, index) => ({ match, replacement: after[index] })),
    partial: Boolean(partial),
  };
}
