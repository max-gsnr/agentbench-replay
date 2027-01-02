import { createHash } from 'node:crypto';
import type { Challenge, Rule } from './types.js';

export interface Check { name: string; passed: boolean }
export interface Grade { passed: boolean; score: number; checks: Check[] }

/** Identifies everything that affects a result, so different challenges are never ranked together. */
export function challengeVersion({ id, title, image, ...challenge }: Challenge) {
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered) :
    value && typeof value === 'object' ? Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, ordered(item)]) : value;
  return createHash('sha256').update(JSON.stringify(ordered(challenge))).digest('hex').slice(0, 16);
}

export function describeRule(rule: Rule): string {
  switch (rule.kind) {
    case 'words': return 'Use between ' + rule.min + ' and ' + rule.max + ' words in total.';
    case 'includes': return 'Include exactly: ' + rule.text;
    case 'excludes': return 'Do not use the word: ' + rule.text;
    case 'starts-with': return 'Start with exactly: ' + rule.text;
    case 'ends-with': return 'End with exactly: ' + rule.text;
    case 'bullets': return 'Use exactly ' + rule.count + ' bullet points, each on its own line starting with "- ".';
    case 'sentence-words': return 'Keep every sentence and bullet point to at most ' + rule.max + ' words.';
  }
}

const words = (text: string) => text.match(/[\p{L}\p{N}]+(?:['’.:@-][\p{L}\p{N}]+)*/gu) ?? [];

function followsRule(rule: Rule, text: string) {
  const plain = text.toLowerCase();
  switch (rule.kind) {
    case 'words': return words(text).length >= rule.min && words(text).length <= rule.max;
    case 'includes': return plain.includes(rule.text.toLowerCase());
    case 'excludes': return !(' ' + words(plain).join(' ') + ' ').includes(' ' + words(rule.text.toLowerCase()).join(' ') + ' ');
    case 'starts-with': return text.startsWith(rule.text);
    case 'ends-with': return text.endsWith(rule.text);
    case 'bullets': return text.split('\n').filter(line => /^\s*- \S/.test(line)).length === rule.count;
    case 'sentence-words': return text.split(/\n|(?<=[.!?])\s+/).every(part => words(part).length <= rule.max);
  }
}

/** Ignore case, surrounding quotes, a leading "./" and number formatting, but not extra text. */
export function normalizeAnswer(value: string) {
  const text = value.trim().replace(/^["'`*]+|["'`*.]+$/g, '').trim().replace(/^\.?\//, '').toLowerCase();
  const number = text.replace(/^[$€£]\s*|(?<=\d),(?=\d{3})/g, '');
  return /^-?\d+(\.\d+)?$/.test(number) ? String(Number(number)) : text;
}

export function grade(challenge: Challenge, outcome: { answer?: string; locations?: Map<string, string> }): Grade {
  const { expect } = challenge;
  let checks: Check[];
  if ('answer' in expect) {
    const given = outcome.answer === undefined ? undefined : normalizeAnswer(outcome.answer);
    checks = [{ name: 'Correct answer', passed: given !== undefined && expect.answer.some(answer => normalizeAnswer(answer) === given) }];
  } else if ('locations' in expect) {
    checks = Object.entries(expect.locations).map(([file, folder]) =>
      ({ name: file + ' is in ' + folder, passed: outcome.locations?.get(file) === folder }));
  } else if ('rules' in expect) {
    const text = (outcome.answer ?? '').trim();
    checks = expect.rules.map(rule => ({ name: describeRule(rule), passed: text !== '' && followsRule(rule, text) }));
  } else throw new Error('Coding challenges are graded by their tests');
  const passed = checks.filter(check => check.passed).length;
  return { passed: checks.length > 0 && passed === checks.length, score: checks.length ? passed / checks.length : 0, checks };
}
