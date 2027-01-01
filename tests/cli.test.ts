import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configs } from '../src/harness/runner.js';
import { readRun, writeRun } from '../src/harness/store.js';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const run = (...args: string[]) => promisify(execFile)(process.execPath, [
  '--import', 'tsx', cli, 'run', '--config', 'baseline-grep-v1', ...args,
]);

test('CLI refuses to clobber an output recording without --force', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbench-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const out = join(directory, 'example.json');
  const args = ['--task', 'lru-ttl-cache', '--out', out];
  await writeFile(out, 'original');
  await assert.rejects(run(...args), { code: 1, stderr: /Recording already exists:.*--force/ });
  assert.equal(await readFile(out, 'utf8'), 'original');
  await run(...args, '--force');
  assert.equal(JSON.parse(await readFile(out, 'utf8')).tasks[0].taskId, 'lru-ttl-cache');
  const fresh = join(directory, 'fresh.json');
  await run('--task', 'lru-ttl-cache', '--out', fresh);
  assert.equal(JSON.parse(await readFile(fresh, 'utf8')).id, 'fresh');
});

test('CLI rejects empty task and output values', async () => {
  for (const task of ['--task=', '--task=   ']) {
    await assert.rejects(run(task), { code: 1, stderr: /--task requires a non-empty task ID/ });
  }
  await assert.rejects(run('--out='), { code: 1, stderr: /--out requires a non-empty path/ });
});

test('concurrent non-forced saves cannot overwrite the winning recording', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbench-write-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const out = join(directory, 'recording.json');
  const first = { id: 'first', createdAt: new Date().toISOString(), config: configs['baseline-grep-v1'], tasks: [] };
  const second = { ...first, id: 'second' };
  const entries = [first, second];
  const results = await Promise.allSettled(entries.map(entry => writeRun(out, entry)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.match(rejected?.reason.message, /Recording already exists:.*--force/);
  assert.deepEqual(await readRun(out), entries[results.findIndex(result => result.status === 'fulfilled')]);
});

test('CLI subcommand help exits successfully and prints the relevant usage', async () => {
  for (const [subcommand, example] of [
    ['list-tasks', 'List task IDs'],
    ['run', '--config'],
    ['diff', '<runA.json> <runB.json>'],
    ['serve', '--port 4173'],
  ]) {
    for (const flag of ['--help', '-h']) {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, subcommand, flag]);
      assert.ok(stdout.startsWith('Usage: agentbench-replay ' + subcommand));
      assert.ok(stdout.includes(example));
      assert.equal(stderr, '');
    }
  }
});
