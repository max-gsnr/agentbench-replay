import assert from 'node:assert/strict';
import test from 'node:test';
import { diffRuns } from '../src/harness/diff.js';
import { openAIProvider } from '../src/harness/providers.js';
import { runEval } from '../src/harness/runner.js';
import { readRun } from '../src/harness/store.js';
import { Workspace } from '../src/harness/tools.js';
import { hiddenTests } from '../src/tasks/hidden.js';
import { scriptedEdit, suite } from '../src/tasks/suite.js';
import type { EvalRun, EvalTask } from '../src/types.js';

async function evaluate(task: EvalTask, edits: { match: string; replacement: string }[], hidden = hiddenTests(task.id)) {
  const workspace = await Workspace.create(task);
  try {
    for (const edit of edits) {
      const result = await workspace.run('apply_edit', { file: 'main.mjs', ...edit });
      assert.equal(result.exitCode, 0, result.output);
    }
    const visible = await workspace.run('run_tests', {});
    return { visible, hidden: await workspace.score(hidden) };
  } finally { await workspace.close(); }
}

// Repairs that satisfy the visible examples without implementing the behavior.
const overfitted: Record<string, string[]> = {
  'lru-ttl-cache': [`    if (!entry || entry.deadline <= this.clock()) return undefined;
    if (key === 'a') { this.#entries.delete(key); this.#entries.set(key, entry); }`],
  'semver-range-parser': [`  if (range === '^0.0.4') return false;
  const hi = mode === '~' || major === 0 ? [major, minor + 1, 0] : [major + 1, 0, 0];`],
  'cron-next-run': [`    const march = cursor.getUTCMonth() === 2;
    cursor.setUTCDate(march ? cursor.getUTCDate() + 1 : new Date(from).getUTCDate() + offset + 2);`],
  'sliding-window-limiter': [`    hits = hits.filter(time => time > now - windowMs);
    if (hits.length >= 1) return false;`],
  'json-patch-rfc6902': [`  if (Array.isArray(parent)) parent.splice(key === '-' ? parent.length : 1, 0, value);
  else parent[key] = value;`],
  'sql-builder-escape': [
    `const quote = field => field.split('.').map(part => '"' + part.replace('"', '""') + '"').join('.');`,
    `values.map((_, index) => '$' + (offset + index))`],
  'ast-import-resolver': [`  return [base, base + '.ts', base + '.tsx', base + '/index.ts']
    .find(candidate => files.has(candidate)) ?? null;`],
  'async-dag-scheduler': [`  const shared = {};
  async function visit(id, ancestors) {
    if (ancestors.has(id)) throw new Error('Cycle at ' + id);
    if (shared[id]) return shared[id];
    const run = async () => {
      const job = graph[id];
      return job.run(await Promise.all(job.deps.map(dep => visit(dep, new Set([...ancestors, id])))));
    };
    return id === 'root' ? shared[id] = run() : run();
  }
  return Promise.all(targets.map(id => visit(id, new Set())));`],
};

test('hidden tests accept every complete fix and reject repairs fitted to the visible tests', async () => {
  assert.deepEqual(Object.keys(overfitted), suite.map(task => task.id));
  for (const task of suite) {
    const config = task.id === 'semver-range-parser' ? 'baseline-grep-v1' : 'ast-lsp-v2';
    const { edits } = scriptedEdit(task.id, config);
    const [fixed, fitted] = await Promise.all([evaluate(task, edits),
      evaluate(task, edits.map(({ match }, i) => ({ match, replacement: overfitted[task.id][i] })))]);
    assert.equal(fixed.visible.testStatus, 'passed', task.id);
    assert.ok(fixed.hidden.passed, task.id + '\n' + fixed.hidden.output);
    assert.deepEqual(fixed.hidden.unverified, [], task.id);
    assert.equal(fitted.visible.testStatus, 'passed', task.id + '\n' + fitted.visible.output);
    assert.equal(fitted.hidden.passed, false, task.id);
    assert.match(fitted.hidden.output, /failureType: 'testCodeFailure'/, task.id);
  }
});

test('a task passes only if its final source passes both visible and hidden tests', async () => {
  const run = await runEval('ast-lsp-v2', { taskIds: ['cron-next-run', 'semver-range-parser'] });
  for (const task of run.tasks) {
    assert.ok(task.hidden);
    assert.equal(task.passed, task.turns.at(-1)!.testStatus === 'passed' && task.hidden.passed);
    assert.equal(task.latencyMs, task.turns.reduce((sum, turn) => sum + turn.latencyMs, 0));
    assert.equal(task.turns.filter(turn => turn.tool.name === 'run_tests').length, 1);
  }
});

test('live agents are scored by hidden tests and never receive them', async t => {
  const keys = ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] as const;
  const previous = keys.map(key => process.env[key]);
  process.env.OPENAI_API_KEY = 'placeholder';
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/v1/';
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  const task = suite.find(({ id }) => id === 'sliding-window-limiter')!;
  const [{ match }] = scriptedEdit(task.id, 'ast-lsp-v2').edits;
  const actions = [
    { tool: 'list_files', args: {} }, { tool: 'read_file', args: { file: 'main.test.mjs' } },
    { tool: 'read_file', args: { file: '.tests/main.test.mjs' } }, { tool: 'grep_search', args: { query: 'test(' } },
    { tool: 'apply_edit', args: { file: 'main.mjs', match, replacement: overfitted[task.id][0] } },
    { tool: 'run_tests', args: {} }, { tool: 'finish', args: {} },
  ];
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: { body: string }) => {
    bodies.push(init.body);
    const content = JSON.stringify({ thought: 'step', ...actions[bodies.length - 1] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  assert.equal(typeof openAIProvider(), 'function');
  const run = await runEval('openai-compatible', { taskIds: [task.id], trustProviderCode: true });
  assert.equal(bodies.length, actions.length);
  const [trace] = run.tasks;
  assert.equal(trace.turns.at(-1)!.testStatus, 'passed');
  assert.equal(trace.hidden?.passed, false);
  assert.equal(trace.passed, false);
  const titles = [...hiddenTests(task.id).matchAll(/^test\('(.*?)'/gm)].map(match => match[1]);
  assert.ok(titles.length > 1);
  for (const text of [...bodies, JSON.stringify(trace.turns), JSON.stringify(suite)]) {
    for (const title of titles) assert.ok(!text.includes(title), title);
  }
});

test('code under test cannot read hidden tests', async () => {
  // Node 22 reports an unreadable module as missing.
  const main = `import fs from 'node:fs';
import { createRequire } from 'node:module';
const attempts = [
  () => fs.readFileSync('.tests/main.test.mjs', 'utf8'), () => fs.readFileSync('main.test.mjs', 'utf8'),
  () => fs.readFileSync(process.cwd() + '/node_modules/../.tests/main.test.mjs', 'utf8'),
  () => fs.readdirSync('.tests').join(), () => fs.readdirSync('.').join(),
  () => createRequire(import.meta.url)('./.tests/main.test.mjs'),
  () => fs.symlinkSync('.tests/main.test.mjs', 'copy'),
];
const imported = await import('./.tests/main.test.mjs').then(() => 'read', () => 'denied');
export const f = () => [imported, ...attempts.map(attempt => { try { attempt(); return 'read'; } catch (error) { return ['ERR_ACCESS_DENIED', 'MODULE_NOT_FOUND'].includes(error.code) ? 'denied' : error.message; } })];
export const own = fs.readFileSync('main.mjs', 'utf8').length > 0;`;
  const body = `import test from 'node:test'; import assert from 'node:assert/strict'; import { f, own } from './main.mjs';
test('t', () => { assert.ok(own); assert.deepEqual(f(), Array(8).fill('denied')); });`;
  const { hidden } = await evaluate({ ...suite[0], files: { 'main.mjs': main, 'main.test.mjs': body } }, [], body);
  assert.ok(hidden.passed, hidden.output);
});

test('scoring fails closed and recordings scored by different tests are flagged', async () => {
  const { edits } = scriptedEdit('cron-next-run', 'ast-lsp-v2');
  const task = suite.find(({ id }) => id === 'cron-next-run')!;
  for (const source of ["import * as all from './main.mjs';", "throw new Error('setup');"]) {
    assert.equal((await evaluate(task, edits, source)).hidden.passed, false, source);
  }
  assert.throws(() => hiddenTests('toString'), /No hidden tests/);

  const old = await readRun('runs/ast-lsp-v2.json');
  const scored = (version: string): EvalRun => ({ ...old, tasks: old.tasks.map(item => ({ ...item,
    hidden: { passed: item.passed, version, output: '', unverified: [] } })) });
  const mixed = (a: EvalRun, b: EvalRun) => diffRuns(a, b).tasks.map(item => item.mixedScoring);
  assert.ok(mixed(old, old).every(value => value === undefined));
  assert.ok(mixed(scored('a'), scored('a')).every(value => value === undefined));
  assert.ok(mixed(old, scored('a')).every(value => value === true));
  assert.ok(mixed(scored('a'), scored('b')).every(value => value === true));
});
