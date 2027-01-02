import { hiddenTests } from '../../tasks/hidden.js';
import { suite } from '../../tasks/suite.js';
import type { Difficulty } from '../../types.js';
import type { Challenge } from '../types.js';
import { easy } from './easy.js';
import { hard } from './hard.js';
import { medium } from './medium.js';

/** A repair of one small module. `prompt` must state every behavior that the hidden tests check. */
export interface Repair {
  id: string;
  title: string;
  prompt: string;
  /** The broken module that the model receives. */
  source: string;
  /** A complete repair. Used only to test the benchmark. */
  solution: string;
  /** A tempting repair that passes the visible tests but must fail the hidden ones. Used only to test the benchmark. */
  shortcut: string;
  /** Test body that the model can read and run. */
  visible: string;
  /** Test body that decides the result and is never shown. */
  hidden: string;
}

const suiteHard = new Set(['json-patch-rfc6902', 'ast-import-resolver', 'async-dag-scheduler']);
const maxTurns = { easy: 10, medium: 14, hard: 20 };
export const repairs: Record<Difficulty, Repair[]> = { easy, medium, hard };

function wrap({ id, source }: Repair, body: string) {
  const names = [...source.matchAll(/^export (?:async )?(?:function|class) (\w+)/gm)].map(match => match[1]);
  return "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { " + names.join(', ') + " } from './main.mjs';\ntest('" + id + "', async () => {\n" +
    body.trim().split('\n').map(line => '  ' + line).join('\n') + '\n});\n';
}

export function codingChallenges(difficulty: Difficulty): Challenge[] {
  const shared = { type: 'coding' as const, difficulty, maxTurns: maxTurns[difficulty] };
  const original = difficulty === 'easy' ? [] : suite.filter(task => suiteHard.has(task.id) === (difficulty === 'hard'));
  return [
    ...original.map(({ id, title, description, files }) => ({ ...shared, id, title, prompt: description, files, expect: { tests: hiddenTests(id) } })),
    ...repairs[difficulty].map(repair => ({ ...shared, id: repair.id, title: repair.title, prompt: repair.prompt,
      files: { 'main.mjs': repair.source, 'main.test.mjs': wrap(repair, repair.visible) }, expect: { tests: wrap(repair, repair.hidden) } })),
  ];
}
