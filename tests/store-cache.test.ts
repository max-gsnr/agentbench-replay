import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileCache } from '../src/file-cache.js';
import { RunStore, readRun, writeRun } from '../src/harness/store.js';

test('cached runs and summaries track additions, replacements, invalid files and removals', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agentbench-cache-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = new RunStore(folder);
  const sample = await readRun('runs/baseline-grep-v1.json');
  const file = join(folder, sample.id + '.json');
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.get(sample.id), undefined);
  await store.save(sample);
  assert.equal((await store.get(sample.id))?.tasks.length, 8);
  assert.equal((await store.list())[0].passedCount, 5);
  await writeRun(file, { ...sample, tasks: sample.tasks.map(task => ({ ...task, passed: false })) }, true);
  assert.equal((await store.list())[0].passedCount, 0);
  assert.ok((await store.get(sample.id))?.tasks.every(task => !task.passed));
  await writeFile(file, 'invalid');
  await assert.rejects(store.get(sample.id), SyntaxError);
  assert.deepEqual(await store.list(), []);
  await rm(file);
  assert.equal(await store.get(sample.id), undefined);
});

test('file cache validates atomic replacements and bounds its least-recently-used entries', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agentbench-cache-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const a = join(folder, 'a');
  const b = join(folder, 'b');
  const c = join(folder, 'c');
  await Promise.all([writeFile(a, 'A'), writeFile(b, 'B'), writeFile(c, 'C')]);
  const reads: string[] = [];
  const { readFile } = await import('node:fs/promises');
  const cache = new FileCache(path => { reads.push(path); return readFile(path, 'utf8'); }, 2);
  for (const file of [a, b, a, c, a, b]) await cache.get(file);
  assert.deepEqual(reads, [a, b, c, b]);
  const old = await stat(a);
  await writeFile(c, 'X');
  await utimes(c, old.atime, old.mtime);
  await rename(c, a);
  assert.equal(await cache.get(a), 'X');
});
