import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { EvalRun, RunSummary } from '../types.js';

export function validRunId(id: string) {
  return /^[a-z0-9][a-z0-9-]{0,119}$/.test(id);
}

export async function readRun(path: string): Promise<EvalRun> {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value.id !== 'string' || !validRunId(value.id) ||
      typeof value.createdAt !== 'string' || typeof value.config?.id !== 'string' || !Array.isArray(value.tasks)) {
    throw new Error('Invalid run file');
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
  constructor(private readonly folder: string) {}

  async get(id: string): Promise<EvalRun | undefined> {
    if (!validRunId(id)) return;
    try {
      const run = await readRun(join(this.folder, id + '.json'));
      return run.id === id ? run : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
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
      let run: EvalRun | undefined;
      try { run = await this.get(name.slice(0, -5)); } catch { continue; }
      if (run) summaries.push({
        id: run.id, config: run.config, createdAt: run.createdAt, taskCount: run.tasks.length,
        passedCount: run.tasks.filter(task => task?.passed === true).length,
      });
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async save(run: EvalRun) {
    if (!validRunId(run.id)) throw new Error('Invalid run ID');
    await writeRun(join(this.folder, run.id + '.json'), run);
  }
}
