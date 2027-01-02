import { createHash } from 'node:crypto';
import type { Difficulty, TaskType } from '../types.js';
import { codingChallenges } from './coding/index.js';
import { describeRule } from './grade.js';
import { Picture, type Color } from './image.js';
import type { Challenge, Rule } from './types.js';

/** Largest number of challenges in one benchmark. */
export const maxChallenges = 500;

class Random {
  private state: number;
  constructor(seed: string) { this.state = createHash('sha256').update(seed).digest().readUInt32LE(0); }
  next() { // mulberry32
    let t = this.state = (this.state + 0x6D2B79F5) | 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
  }
  int(min: number, max: number) { return min + Math.floor(this.next() * (max - min + 1)); }
  pick<T>(items: readonly T[]) { return items[this.int(0, items.length - 1)]; }
  shuffle<T>(items: readonly T[]) {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }
}

const companies = ['Northwind', 'Bluepeak', 'Harborline', 'Copperfield', 'Silverbrook', 'Oakmont', 'Redstone', 'Larkspur'];
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const kinds = {
  invoice: { folder: 'Invoices', other: 'bill', done: 'paid', open: 'unpaid', openAs: 'that still has to be paid', doneAs: 'that has already been paid' },
  contract: { folder: 'Contracts', other: 'agreement', done: 'signed', open: 'unsigned', openAs: 'that nobody has signed yet', doneAs: 'that has been signed' },
  report: { folder: 'Reports', other: 'written summary of results', done: 'final', open: 'draft', openAs: 'that is not finished yet', doneAs: 'in its finished version' },
};
type Kind = keyof typeof kinds;
interface Doc { kind: Kind; company: string; year: number; month: number; open: boolean }
const kindNames = Object.keys(kinds) as Kind[];
const key = (doc: Doc) => [doc.kind, doc.company, doc.year, doc.month].join('/');
const two = (value: number) => String(value).padStart(2, '0');

function document(doc: Doc, random: Random) {
  return [doc.kind.toUpperCase(), 'Company: ' + doc.company, 'Date: ' + doc.year + '-' + two(doc.month) + '-' + two(random.int(1, 28)),
    'Status: ' + (doc.open ? kinds[doc.kind].open : kinds[doc.kind].done), 'Reference: ' + random.int(10000, 99999), '',
    random.pick(['Please keep this for your records.', 'Contact the office with any questions.', 'See the attached pages for details.']), ''].join('\n');
}

function randomDoc(random: Random): Doc {
  return { kind: random.pick(kindNames), company: random.pick(companies), year: random.int(2021, 2025), month: random.int(1, 12), open: random.next() < .5 };
}

function distinctDocs(random: Random, count: number, first: Doc[] = []) {
  const docs = [...first], seen = new Set(docs.map(key));
  while (docs.length < count) {
    const doc = randomDoc(random);
    if (!seen.has(key(doc))) { seen.add(key(doc)); docs.push(doc); }
  }
  return docs;
}

function findFile(difficulty: Difficulty, random: Random) {
  const target = randomDoc(random), kind = kinds[target.kind];
  const shifted = <T>(items: readonly T[], value: T) => random.pick(items.filter(item => item !== value));
  // Each of these differs from the target in one respect, so a partial match is wrong.
  const near: Doc[] = difficulty === 'easy' ? [] : [
    { ...target, kind: shifted(kindNames, target.kind) }, { ...target, company: shifted(companies, target.company) },
    { ...target, year: target.year === 2021 ? 2022 : target.year - 1 }, { ...target, month: target.month % 12 + 1 }];
  const docs = distinctDocs(random, { easy: 8, medium: 30, hard: 99 }[difficulty], [target, ...near]);
  // Only its status tells this one apart, which the hard description mentions.
  if (difficulty === 'hard') docs.push({ ...target, open: !target.open });
  const files: Record<string, string> = {};
  let answer = '';
  for (const [index, doc] of random.shuffle(docs.map((doc, i) => ({ doc, i }))).entries()) {
    const path = difficulty === 'easy' ? doc.doc.company.toLowerCase() + '-' + doc.doc.kind + '-' + doc.doc.year + '-' + two(doc.doc.month) + '.txt'
      : difficulty === 'medium' ? doc.doc.company + '/document-' + two(index + 1) + '.txt'
      : 'archive/box-' + random.int(1, 6) + '/scan-' + String(index + 1).padStart(4, '0') + '.txt';
    files[path] = document(doc.doc, random);
    if (doc.i === 0) answer = path;
  }
  const when = ' from ' + months[target.month - 1] + ' ' + target.year;
  const wanted = difficulty === 'easy' ? target.kind : kind.other;
  return { title: 'Find the ' + target.company + ' ' + target.kind, files, maxTurns: { easy: 8, medium: 12, hard: 20 }[difficulty],
    prompt: 'Find the ' + wanted + ' for ' + target.company + when +
      (difficulty === 'hard' ? ' ' + (target.open ? kind.openAs : kind.doneAs) : '') + '. Submit its path exactly as list_files shows it.',
    expect: { answer: [answer] } };
}

function sortFiles(difficulty: Difficulty, random: Random) {
  const docs = distinctDocs(random, { easy: 6, medium: 12, hard: 18 }[difficulty]);
  const files: Record<string, string> = {}, locations: Record<string, string> = {};
  for (const [index, doc] of docs.entries()) {
    const name = difficulty === 'easy' ? doc.kind + '-' + doc.company.toLowerCase() + '-' + (index + 1) + '.txt' : 'scan-' + two(index + 1) + '.txt';
    files['Inbox/' + name] = document(doc, random);
    const { folder } = kinds[doc.kind];
    locations[name] = difficulty !== 'hard' ? folder : doc.open ? 'To do' : folder + '/' + doc.year;
  }
  return { title: 'Sort ' + docs.length + ' files', files, maxTurns: { easy: 12, medium: 24, hard: 36 }[difficulty],
    prompt: 'Sort every file in Inbox. ' + (difficulty === 'hard'
      ? 'Unpaid invoices, unsigned contracts and draft reports all go into the folder "To do". Put each remaining file into Invoices, Contracts or Reports, in a subfolder for its year, such as Invoices/2024.'
      : 'Put invoices into the folder Invoices, contracts into Contracts and reports into Reports.') + ' Keep the file names. Submit when you are done.',
    expect: { locations } };
}

export function writingPrompt(request: string, rules: Rule[]) {
  return request + '\n\nRequirements:\n' + rules.map(rule => '* ' + describeRule(rule)).join('\n');
}

function writing(difficulty: Difficulty, random: Random) {
  const event = random.pick(['Community Garden Day', 'Spring Book Fair', 'Open Studio Evening', 'Repair Workshop', 'Neighbourhood Clean-up', 'Chess Tournament']);
  const place = random.pick(['Mill Street Hall', 'Riverside Library', 'the Old Station', 'Harbour House']);
  const day = random.pick(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']) + ' ' + random.int(1, 28) + ' ' + random.pick(months);
  const time = random.int(9, 19) + ':' + random.pick(['00', '15', '30', '45']);
  const email = random.pick(['hello', 'events', 'team', 'info']) + '@' + random.pick(['example.org', 'example.com']);
  const include = (text: string): Rule => ({ kind: 'includes', text });
  const min = { easy: 20, medium: 50, hard: 80 }[difficulty] + random.int(0, 3) * 5;
  const rules: Rule[] = [include(event), include(day), include(time), { kind: 'words', min, max: min + { easy: 60, medium: 40, hard: 25 }[difficulty] }];
  const banned = random.shuffle(['exciting', 'amazing', 'join', 'welcome', 'fun', 'great', 'free']);
  if (difficulty !== 'easy') rules.push(include(place), include(email), { kind: 'bullets', count: random.int(2, 4) }, { kind: 'excludes', text: banned[0] });
  if (difficulty === 'hard') rules.push({ kind: 'excludes', text: banned[1] }, { kind: 'excludes', text: banned[2] },
    { kind: 'starts-with', text: 'Subject: ' }, { kind: 'sentence-words', max: random.int(12, 15) },
    { kind: 'ends-with', text: random.pick(['See you there.', 'We look forward to it.', 'Thank you for reading.']) });
  return { title: 'Announce the ' + event, files: {}, maxTurns: 1, expect: { rules },
    prompt: writingPrompt('Write an announcement for the ' + event + '. It takes place on ' + day + ' at ' + time + ' at ' + place + '. Questions go to ' + email + '.', rules) };
}

const colors: Record<string, Color> = { red: [214, 48, 49], blue: [41, 98, 217], green: [39, 150, 78], orange: [240, 147, 30] };

function image(difficulty: Difficulty, random: Random) {
  if (difficulty === 'easy') {
    const picture = new Picture(400, 300), names = random.shuffle(Object.keys(colors)).slice(0, 2);
    const counts = [random.int(1, 6), random.int(1, 5)];
    const cells = random.shuffle(Array.from({ length: 12 }, (_, i) => i));
    names.flatMap((name, i) => Array<string>(counts[i]).fill(name)).forEach((name, i) =>
      picture.circle(50 + cells[i] % 4 * 100, 50 + Math.floor(cells[i] / 4) * 100, 28, colors[name]));
    return { title: 'Count ' + names[0] + ' circles', files: {}, ...picture.encode(), maxTurns: 1,
      prompt: 'How many ' + names[0] + ' circles are in the image? Reply with only the number.', expect: { answer: [String(counts[0])] } };
  }
  const items = random.shuffle(['BREAD', 'MILK', 'APPLES', 'COFFEE', 'CHEESE', 'RICE', 'SOAP', 'PASTA', 'TEA', 'EGGS']).slice(0, difficulty === 'hard' ? 8 : 5);
  const rows = items.map(item => ({ item, quantity: random.int(1, 6), cents: random.int(50, 995) }));
  const scale = difficulty === 'hard' ? 2 : 3, line = 14 * scale;
  const picture = new Picture(220 * scale, line * (rows.length + 2));
  const columns = [8, 90, 150].map(x => x * scale);
  ['ITEM', 'QTY', 'PRICE'].forEach((label, i) => picture.text(label, columns[i], 8 * scale, scale));
  picture.rect(8 * scale, 18 * scale, 200 * scale, scale, [20, 20, 20]);
  rows.forEach((row, i) => [row.item, String(row.quantity), '$' + (row.cents / 100).toFixed(2)].forEach((text, column) =>
    picture.text(text, columns[column], (i + 1) * line + 10 * scale, scale)));
  const [a, b] = random.shuffle(rows);
  const base = { files: {}, ...picture.encode(), maxTurns: 1 };
  return difficulty === 'medium'
    ? { ...base, title: 'Read the price of ' + a.item.toLowerCase(), prompt: 'The image is a price list. What is the price of ' + a.item.toLowerCase() + '? Reply with only the price.',
      expect: { answer: [(a.cents / 100).toFixed(2)] } }
    : { ...base, title: 'Add up two lines of a receipt', prompt: 'The image lists items with a quantity and a price for one unit. What do all the ' + a.item.toLowerCase() + ' and all the ' +
      b.item.toLowerCase() + ' cost together? Multiply each price by its quantity first. Reply with only the total.',
      expect: { answer: [((a.cents * a.quantity + b.cents * b.quantity) / 100).toFixed(2)] } };
}

/** The same arguments always give the same challenges. Coding has a fixed set, so it may return fewer than asked. */
export function generateChallenges(type: TaskType, difficulty: Difficulty, count: number, seed: number): Challenge[] {
  if (!Number.isInteger(count) || count < 1 || count > maxChallenges) throw new Error('Count must be a whole number from 1 to ' + maxChallenges);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error('Seed must be a whole number of 0 or more');
  if (type === 'coding') return codingChallenges(difficulty).slice(0, count);
  const make = { 'find-file': findFile, 'sort-files': sortFiles, writing, image }[type];
  return Array.from({ length: count }, (_, index) => {
    const name = [type, difficulty, 's' + seed, index + 1].join('-');
    return { id: name, type, difficulty, ...make(difficulty, new Random(name)) };
  });
}
