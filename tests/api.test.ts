import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/index.js';
import { writeRun } from '../src/harness/store.js';

test('HTTP API lists tasks, runs and compares real traces, and handles empty and invalid requests', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agentbench-api-test-'));
  const app = createApp({ runsDir: join(folder, 'runs'), webDir: folder, host: '192.168.1.40' });
  await writeFile(join(folder, 'index.html'), '<title>Replay</title>');
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  const address = app.address();
  assert.ok(address && typeof address === 'object');
  const get = (path: string, init?: RequestInit) => fetch('http://127.0.0.1:' + address.port + path, init);
  const post = (value: unknown, options?: RequestInit) => get('/api/runs/trigger', {
    method: 'POST', body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' }, ...options,
  });
  const withHeaders = (headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: address.port, path: '/api/runs', headers }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });

  assert.deepEqual(await (await get('/api/runs')).json(), []);
  assert.equal(await withHeaders({ Host: '192.168.1.40:4173', Origin: 'http://192.168.1.40:4173' }), 200);
  assert.equal(await withHeaders({ Host: '192.168.1.41:4173' }), 403);
  assert.equal(await withHeaders({ Host: 'foreign.example.test' }), 403);
  assert.equal(await withHeaders({ Host: 'replay.preview.devinapps.com', Origin: 'https://replay.preview.devinapps.com' }), 200);
  assert.equal(await withHeaders({ Host: 'replay.preview.devinapps.com.example.test' }), 403);
  assert.equal(await withHeaders({ Origin: 'https://example.test' }), 403);
  assert.equal(await withHeaders({ Origin: 'null' }), 403);
  assert.equal((await (await get('/api/tasks')).json()).length, 8);
  assert.equal(await (await get('/')).text(), '<title>Replay</title>');
  assert.equal((await get('/favicon.ico')).status, 204);
  assert.equal((await get('/unknown.html')).status, 404);
  assert.equal((await get('/api/diff?a=missing')).status, 400);
  assert.equal((await get('/api/runs/missing')).status, 404);
  assert.equal((await post({ config: 'openai-compatible' })).status, 400);
  assert.equal((await post({ config: 'ast-lsp-v2', taskIds: [] })).status, 400);
  assert.equal((await post({ config: 'ast-lsp-v2', taskIds: ['unknown'] })).status, 400);
  for (const attempts of [0, 101, 1.5, '2', null]) {
    assert.equal((await post({ config: 'ast-lsp-v2', taskIds: ['cron-next-run'], attempts })).status, 400);
  }
  assert.equal((await post({}, { body: '{' })).status, 400);
  assert.equal((await post({}, { headers: { 'Content-Type': 'application/json', Origin: 'https://example.test' } })).status, 403);

  const taskIds = ['semver-range-parser'];
  const first = await post({ config: 'baseline-grep-v1', taskIds });
  const second = await post({ config: 'ast-lsp-v2', taskIds });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const a = await first.json();
  const b = await second.json();
  const summary = await (await get('/api/runs')).json();
  assert.equal(summary.length, 2);
  assert.equal(summary[0].taskCount, 1);
  assert.equal(summary.find((run: { id: string }) => run.id === a.id).passedCount, 1);
  assert.equal(summary.find((run: { id: string }) => run.id === b.id).passedCount, 0);
  assert.deepEqual(await (await get('/api/runs/' + b.id)).json(), b);
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'runs', a.id + '.json'), 'utf8')), a);
  const diff = await (await get('/api/diff?a=' + a.id + '&b=' + b.id)).json();
  assert.equal(diff.tasks[0].outcome, 'regressed');

  const runPath = '/api/runs/' + b.id;
  const diffPath = '/api/diff?a=' + a.id + '&b=' + b.id;
  assert.deepEqual(await (await get('/api/runs')).json(), summary);
  assert.deepEqual(await (await get(runPath)).json(), b);
  assert.deepEqual(await (await get(diffPath)).json(), diff);
  const file = join(folder, 'runs', b.id + '.json');
  await writeRun(file, { ...b, tasks: b.tasks.map((task: { passed: boolean }) => ({ ...task, passed: true })) }, true);
  assert.equal((await (await get('/api/runs')).json()).find((run: { id: string }) => run.id === b.id).passedCount, 1);
  assert.equal((await (await get(runPath)).json()).tasks[0].passed, true);
  assert.equal((await (await get(diffPath)).json()).tasks[0].outcome, 'both_passed');
  await rm(file);
  assert.equal((await get(runPath)).status, 404);
  assert.equal((await get(diffPath)).status, 404);
  assert.equal((await (await get('/api/runs')).json()).length, 1);
});

test('HTTP API records repeated attempts', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agentbench-api-attempts-'));
  const app = createApp({ runsDir: folder, webDir: folder });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (app.address() as { port: number }).port + '/api/';
  const response = await fetch(base + 'runs/trigger', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: 'ast-lsp-v2', taskIds: ['cron-next-run'], attempts: 2 }) });
  assert.equal(response.status, 201);
  const { id } = await response.json();
  const [summary] = await (await fetch(base + 'runs')).json();
  assert.deepEqual([summary.taskCount, summary.attemptCount, summary.passedCount], [1, 2, 2]);
  const diff = await (await fetch(base + 'diff?' + new URLSearchParams({ a: id, b: id }))).json();
  assert.deepEqual(diff.tasks[0].attempts, { a: { passed: 2, total: 2 }, b: { passed: 2, total: 2 } });
  assert.ok(diff.passIntervals);
});
