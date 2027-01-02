import { hiddenTests } from '../tasks/hidden.js';
import { suite } from '../tasks/suite.js';
import type { Difficulty } from '../types.js';
import type { Challenge } from './types.js';

const header = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

/** Small single-function repairs for models that the original suite would only ever fail. */
const easy = [
  { id: 'clamp-range', title: 'Clamp ignores the upper bound', name: 'clamp',
    prompt: 'clamp(value, min, max) must return the value limited to the range from min to max.',
    source: 'export function clamp(value, min, max) {\n  return Math.max(value, min);\n}\n',
    fixed: ['return Math.max(value, min);', 'return Math.min(Math.max(value, min), max);'],
    visible: 'assert.equal(clamp(5, 0, 10), 5); assert.equal(clamp(15, 0, 10), 10);',
    hidden: 'assert.equal(clamp(-3, -2, 7), -2); assert.equal(clamp(9, -2, 7), 7); assert.equal(clamp(7, -2, 7), 7);' },
  { id: 'average-list', title: 'Average of an empty list is not a number', name: 'average',
    prompt: 'average(numbers) must return the arithmetic mean, or 0 for an empty list.',
    source: 'export function average(numbers) {\n  return numbers.reduce((sum, n) => sum + n, 0) / numbers.length;\n}\n',
    fixed: ['/ numbers.length;', '/ (numbers.length || 1);'],
    visible: 'assert.equal(average([2, 4]), 3); assert.equal(average([]), 0);',
    hidden: 'assert.equal(average([-3, 3, 6]), 2); assert.equal(average([7]), 7); assert.equal(average([]), 0);' },
  { id: 'count-words', title: 'Extra spaces count as words', name: 'countWords',
    prompt: 'countWords(text) must count words separated by any amount of whitespace. Blank text has no words.',
    source: "export function countWords(text) {\n  return text.split(' ').length;\n}\n",
    fixed: ["text.split(' ').length", 'text.split(/\\s+/).filter(Boolean).length'],
    visible: "assert.equal(countWords('one two'), 2); assert.equal(countWords('one  two'), 2);",
    hidden: "assert.equal(countWords('  a b   c '), 3); assert.equal(countWords('a\\nb\\tc'), 3); assert.equal(countWords('   '), 0);" },
  { id: 'even-numbers', title: 'Filter keeps the wrong numbers', name: 'evens',
    prompt: 'evens(numbers) must return the even numbers in their original order, including zero and negative numbers.',
    source: 'export function evens(numbers) {\n  return numbers.filter(n => n % 2 === 1);\n}\n',
    fixed: ['n % 2 === 1', 'n % 2 === 0'],
    visible: 'assert.deepEqual(evens([1, 2, 3, 4]), [2, 4]);',
    hidden: 'assert.deepEqual(evens([0, -1, -2, 7, 10, 10]), [0, -2, 10, 10]); assert.deepEqual(evens([1, 3]), []);' },
];
const hard = new Set(['json-patch-rfc6902', 'ast-import-resolver', 'async-dag-scheduler']);

/** The edit that solves an easy challenge. Used only to test the benchmark. */
export const easyFixes = Object.fromEntries(easy.map(task => [task.id, task.fixed]));

export function codingChallenges(difficulty: Difficulty): Challenge[] {
  if (difficulty === 'easy') return easy.map(({ id, title, name, prompt, source, visible, hidden }) => {
    const wrap = (body: string) => header + "import { " + name + " } from './main.mjs';\ntest('" + name + "', () => { " + body + ' });\n';
    return { id, type: 'coding', difficulty, title, prompt, files: { 'main.mjs': source, 'main.test.mjs': wrap(visible) },
      maxTurns: 10, expect: { tests: wrap(hidden) } };
  });
  return suite.filter(task => hard.has(task.id) === (difficulty === 'hard')).map(({ id, title, description, files }) =>
    ({ id, type: 'coding', difficulty, title, prompt: description, files, maxTurns: difficulty === 'hard' ? 20 : 14, expect: { tests: hiddenTests(id) } }));
}
