import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { EvalRun, RunSummary } from '../types.js';
import { FileCache } from '../file-cache.js';
import { groupAttempts, summarizeRun, validAttempts } from './attempts.js';
import { freezeLoadedRecording } from './diff.js';

export function validRunId(id: string) {
  return /^[a-z0-9][a-z0-9-]{0,119}$/.test(id);
}

export async function readRun(path: string): Promise<EvalRun> {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value.id !== 'string' || !validRunId(value.id) ||
      typeof value.createdAt !== 'string' || typeof value.config?.id !== 'string' || !Array.isArray(value.tasks)) {
    throw new Error('Invalid run file');
  }
  // A missing attempt would silently change the pass rate.
  const groups = [...groupAttempts(value).values()];
  if (value.attempts !== undefined && (!validAttempts(value.attempts) ||
      groups.length * value.attempts !== value.tasks.length || groups.some(group => group.length !== value.attempts))) {
    throw new Error('Invalid run file: recorded attempts do not match the planned number');
  }
  return value;
}

function runExists(path: string) {
  return new Error('Recording already exists: ' + path + '. Use --force to overwrite it.');
}

export async function requireUnusedRunPath(path: string) {
  try { await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw runExists(path);
}

export async function writeRun(path: string, run: EvalRun, overwrite = false) {
  await mkdir(dirname(path), { recursive: true });
  const content = JSON.stringify(run, null, 2) + '\n';
  if (!overwrite) {
    try {
      await writeFile(path, content, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw runExists(path);
      throw error;
    }
    return;
  }

  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export class RunStore {
  private readonly cache = new FileCache(async path => {
    const run = freezeLoadedRecording(await readRun(path));
    const summary: RunSummary = Object.freeze(summarizeRun(run));
    return { run, summary };
  }, 8 * 1024 * 1024);

  constructor(private readonly folder: string) {}

  private async recording(id: string) {
    if (!validRunId(id)) return;
    try {
      const entry = await this.cache.get(join(this.folder, id + '.json'));
      return entry.run.id === id ? entry : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async get(id: string): Promise<EvalRun | undefined> {
    return (await this.recording(id))?.run;
  }

  async list(): Promise<RunSummary[]> {
    let names: string[];
    try { names = await readdir(this.folder); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const summaries: RunSummary[] = [];
    for (const name of names.filter(name => name.endsWith('.json'))) {
      try {
        const entry = await this.recording(name.slice(0, -5));
        if (entry) summaries.push(entry.summary);
      } catch { continue; }
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async save(run: EvalRun) {
    if (!validRunId(run.id)) throw new Error('Invalid run ID');
    await writeRun(join(this.folder, run.id + '.json'), run);
  }
}
