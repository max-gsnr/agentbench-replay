import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { baseName } from './folder.js';
import { writingPrompt } from './generate.js';
import { normalizeAnswer } from './grade.js';
import { difficulties, taskTypes, type Challenge, type Expectation, type Rule } from './types.js';

const maxFiles = 5000, maxBytes = 20 * 1024 * 1024;
const imageTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** Copy a real folder into memory. Hidden files and links are skipped. */
async function readFolder(root: string) {
  const files: Record<string, string> = {};
  let bytes = 0;
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => relative(root, resolve(entry.parentPath, entry.name)).split(sep).join('/')).filter(path => !/(^|\/)\./.test(path)).sort();
  if (entries.length > maxFiles) throw new Error('has more than ' + maxFiles + ' files');
  for (const path of entries) {
    const content = await readFile(resolve(root, path));
    if ((bytes += content.length) > maxBytes) throw new Error('has more than 20 MB of files');
    files[path] = isUtf8(content) && !content.includes(0) ? content.toString('utf8') : '(not a text file)';
  }
  return files;
}

function validRule(rule: Partial<Record<string, unknown>>) {
  const whole = (value: unknown, min = 1) => Number.isInteger(value) && (value as number) >= min;
  switch (rule?.kind) {
    case 'words': return whole(rule.min, 0) && whole(rule.max) && (rule.min as number) <= (rule.max as number);
    case 'includes': case 'excludes': case 'starts-with': case 'ends-with': return typeof rule.text === 'string' && rule.text.trim() !== '';
    case 'bullets': return whole(rule.count, 0);
    case 'sentence-words': return whole(rule.max);
    default: return false;
  }
}

/** Load your own challenges. See "Writing your own challenges" in docs/benchmarks.md for the format. */
export async function loadChallenges(path: string): Promise<{ name: string; challenges: Challenge[] }> {
  const input = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(input?.tasks) || !input.tasks.length) throw new Error(path + ' needs a non-empty "tasks" list');
  const challenges: Challenge[] = [];
  for (const [index, task] of input.tasks.entries()) {
    const fail = (message: string): never => { throw new Error('Task ' + (index + 1) + (typeof task?.id === 'string' ? ' (' + task.id + ')' : '') + ' ' + message); };
    if (!task || typeof task !== 'object') fail('must be an object');
    const { id, type, difficulty = 'medium', prompt, maxTurns = 20 } = task;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)) fail('needs an "id" of lowercase letters, digits and hyphens');
    if (challenges.some(item => item.id === id)) fail('repeats an ID');
    if (!taskTypes.includes(type)) fail('needs a "type": ' + taskTypes.join(', '));
    if (!difficulties.includes(difficulty)) fail('has an unknown "difficulty"');
    if (typeof prompt !== 'string' || !prompt.trim()) fail('needs a "prompt"');
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) fail('needs "maxTurns" from 1 to 200');
    let files: Record<string, string> = task.files ?? {};
    if (typeof files !== 'object' || Object.values(files).some(content => typeof content !== 'string')) fail('needs "files" as paths with text');
    if (task.folder !== undefined) {
      try { files = { ...await readFolder(resolve(dirname(path), String(task.folder))), ...files }; }
      catch (error) { fail('could not use "folder": ' + (error as Error).message); }
    }
    let expect: Expectation, image: Pick<Challenge, 'image' | 'imageId'> = {};
    if (type === 'writing') {
      if (!Array.isArray(task.rules) || !task.rules.length || !task.rules.every(validRule)) fail('needs valid "rules"');
      expect = { rules: task.rules as Rule[] };
    } else if (type === 'sort-files') {
      const names = Object.keys(files).map(baseName), locations = task.locations ?? {};
      if (new Set(names).size !== names.length) fail('has two files with the same name');
      if (!Object.keys(locations).length || Object.entries(locations).some(([name, folder]) => !names.includes(name) || typeof folder !== 'string')) {
        fail('needs "locations" that map existing file names to folders');
      }
      expect = { locations };
    } else if (type === 'coding') {
      if (typeof files['main.mjs'] !== 'string' || typeof files['main.test.mjs'] !== 'string' || typeof task.hiddenTests !== 'string') {
        fail('needs main.mjs and main.test.mjs in "files", and "hiddenTests"');
      }
      expect = { tests: task.hiddenTests };
    } else {
      const answer: unknown[] = Array.isArray(task.answer) ? task.answer : [task.answer];
      if (!answer.every(item => typeof item === 'string' && item.trim())) fail('needs an "answer"');
      if (type === 'find-file' && !answer.every(item => Object.keys(files).some(file => normalizeAnswer(file) === normalizeAnswer(item as string)))) {
        fail('has an "answer" that is not one of its files');
      }
      expect = { answer: answer as string[] };
    }
    if (type === 'image') {
      const mime = typeof task.image === 'string' ? imageTypes[extname(task.image).toLowerCase()] : undefined;
      if (!mime) fail('needs an "image" path to a PNG or JPEG');
      const bytes = await readFile(resolve(dirname(path), task.image));
      image = { image: 'data:' + mime + ';base64,' + bytes.toString('base64'), imageId: createHash('sha256').update(bytes).digest('hex') };
    }
    challenges.push({ id, type, difficulty, title: typeof task.title === 'string' ? task.title : id, files, maxTurns: type === 'writing' || type === 'image' ? 1 : maxTurns,
      prompt: 'rules' in expect! ? writingPrompt(prompt, expect.rules) : prompt, expect: expect!, ...image });
  }
  return { name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : baseName(path).replace(/\.json$/, ''), challenges };
}
