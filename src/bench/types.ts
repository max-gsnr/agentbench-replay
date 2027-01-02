import type { Difficulty, TaskType } from '../types.js';

export const taskTypes: TaskType[] = ['find-file', 'sort-files', 'writing', 'image', 'coding'];
export const difficulties: Difficulty[] = ['easy', 'medium', 'hard'];

/** A writing requirement. The prompt text and the check both come from it, so they cannot disagree. */
export type Rule =
  | { kind: 'words'; min: number; max: number }
  | { kind: 'includes' | 'excludes' | 'starts-with' | 'ends-with'; text: string }
  | { kind: 'bullets'; count: number }
  | { kind: 'sentence-words'; max: number };

/** How a result is judged. Never shown to the model. */
export type Expectation =
  | { answer: string[] }
  | { locations: Record<string, string> }
  | { rules: Rule[] }
  | { tests: string };

export interface Challenge {
  id: string;
  type: TaskType;
  difficulty: Difficulty;
  title: string;
  prompt: string;
  files: Record<string, string>;
  /** PNG or JPEG data URL. */
  image?: string;
  /** Hash of the image itself, because compressed bytes can differ between Node versions. */
  imageId?: string;
  maxTurns: number;
  expect: Expectation;
}
