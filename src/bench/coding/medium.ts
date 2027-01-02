import type { Repair } from './index.js';

const js = String.raw;

/** One function with several cases that interact. */
export const medium: Repair[] = [
  {
    id: 'parse-query', title: 'Repeated query parameters are lost',
    prompt: 'parseQuery(query) must turn a URL query into an object of strings. Ignore a leading "?" and empty parts. Decode percent escapes and "+" (a space) in names and values. Only the first "=" separates name and value, and a name without "=" has an empty value. A name that occurs several times gets a list of its values in order.',
    source: js`export function parseQuery(query) {
  const result = {};
  for (const pair of query.replace(/^\?/, '').split('&')) {
    const [name, value] = pair.split('=');
    result[name] = decodeURIComponent(value);
  }
  return result;
}
`,
    solution: js`export function parseQuery(query) {
  const result = {};
  const decode = text => decodeURIComponent(text.replaceAll('+', ' '));
  for (const pair of query.replace(/^\?/, '').split('&')) {
    if (!pair) continue;
    const cut = pair.indexOf('=');
    const name = decode(cut < 0 ? pair : pair.slice(0, cut));
    const value = cut < 0 ? '' : decode(pair.slice(cut + 1));
    result[name] = name in result ? [result[name], value].flat() : value;
  }
  return result;
}
`,
    shortcut: js`export function parseQuery(query) {
  const result = {};
  for (const pair of query.replace(/^\?/, '').split('&')) {
    const [name, value] = pair.split('=').map(decodeURIComponent);
    result[name] = name in result ? [result[name], value] : value;
  }
  return result;
}
`,
    visible: js`assert.deepEqual(parseQuery('?page=2&name=Ada%20L'), { page: '2', name: 'Ada L' });
assert.deepEqual(parseQuery('tag=a&tag=b'), { tag: ['a', 'b'] });`,
    hidden: js`assert.deepEqual(parseQuery('t=1&t=2&x=0&t=3'), { t: ['1', '2', '3'], x: '0' });
assert.deepEqual(parseQuery('sum=a=b&flag&first+name=Jo+Ann'), { sum: 'a=b', flag: '', 'first name': 'Jo Ann' });
assert.deepEqual(parseQuery('plus=1%2B1&&'), { plus: '1+1' });
assert.deepEqual(parseQuery(''), {});`,
  },
  {
    id: 'flatten-object', title: 'Flattened names start with a dot',
    prompt: 'flatten(object) must return a single-level object whose keys are the nested keys joined with dots. Only non-empty plain objects are flattened. Lists, null and empty objects are kept as values.',
    source: js`export function flatten(object, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    const path = prefix + '.' + key;
    if (typeof value === 'object') Object.assign(result, flatten(value, path));
    else result[path] = value;
  }
  return result;
}
`,
    solution: js`export function flatten(object, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    const path = prefix + key;
    const nested = value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length;
    if (nested) Object.assign(result, flatten(value, path + '.'));
    else result[path] = value;
  }
  return result;
}
`,
    shortcut: js`export function flatten(object, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    const path = prefix ? prefix + '.' + key : key;
    if (value && typeof value === 'object') Object.assign(result, flatten(value, path));
    else result[path] = value;
  }
  return result;
}
`,
    visible: js`assert.deepEqual(flatten({ a: 1, b: { c: 2, d: { e: 3 } } }), { a: 1, 'b.c': 2, 'b.d.e': 3 });`,
    hidden: js`assert.deepEqual(flatten({ list: [1, { a: 2 }], none: null, deep: { empty: {}, off: false } }),
  { list: [1, { a: 2 }], none: null, 'deep.empty': {}, 'deep.off': false });
assert.deepEqual(flatten({}), {});`,
  },
  {
    id: 'roman-numerals', title: 'Roman numerals repeat a letter four times',
    prompt: 'toRoman(number) must convert whole numbers from 1 to 3999 to standard Roman numerals, which write 4, 9, 40, 90, 400 and 900 by subtraction (IV, IX, XL, XC, CD, CM).',
    source: js`const values = [[1000, 'M'], [500, 'D'], [100, 'C'], [50, 'L'], [10, 'X'], [5, 'V'], [1, 'I']];

export function toRoman(number) {
  let text = '';
  for (const [value, letters] of values) {
    while (number >= value) { text += letters; number -= value; }
  }
  return text;
}
`,
    solution: js`const values = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

export function toRoman(number) {
  let text = '';
  for (const [value, letters] of values) {
    while (number >= value) { text += letters; number -= value; }
  }
  return text;
}
`,
    shortcut: js`const values = [[1000, 'M'], [500, 'D'], [100, 'C'], [50, 'L'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

export function toRoman(number) {
  let text = '';
  for (const [value, letters] of values) {
    while (number >= value) { text += letters; number -= value; }
  }
  return text;
}
`,
    visible: js`assert.equal(toRoman(7), 'VII');
assert.equal(toRoman(14), 'XIV');
assert.equal(toRoman(9), 'IX');`,
    hidden: js`assert.equal(toRoman(1994), 'MCMXCIV');
assert.equal(toRoman(3999), 'MMMCMXCIX');
assert.equal(toRoman(444), 'CDXLIV');
assert.equal(toRoman(2020), 'MMXX');`,
  },
  {
    id: 'insert-position', title: 'Binary search misses both ends',
    prompt: 'insertPosition(sorted, value) must return the first position at which value can be inserted so that the ascending list stays sorted. Equal numbers already in the list end up after the new one.',
    source: js`export function insertPosition(sorted, value) {
  let low = 0, high = sorted.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}
`,
    solution: js`export function insertPosition(sorted, value) {
  let low = 0, high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}
`,
    shortcut: js`export function insertPosition(sorted, value) {
  let low = 0, high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle] === value) return middle;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}
`,
    visible: js`assert.equal(insertPosition([1, 3, 5], 4), 2);
assert.equal(insertPosition([1, 3, 5], 6), 3);
assert.equal(insertPosition([1, 3, 5], 3), 1);`,
    hidden: js`assert.equal(insertPosition([2, 2, 2, 2], 2), 0);
assert.equal(insertPosition([1, 2, 2, 2, 9], 2), 1);
assert.equal(insertPosition([], 7), 0);
assert.equal(insertPosition([4], 1), 0);
assert.equal(insertPosition([4], 5), 1);`,
  },
  {
    id: 'moving-average', title: 'Moving average drifts',
    prompt: 'movingAverage(numbers, size) must return the average of every complete window of size neighboring numbers, from left to right. Return an empty list if there are fewer than size numbers.',
    source: js`export function movingAverage(numbers, size) {
  const averages = [];
  let sum = 0;
  for (let i = 0; i < numbers.length; i++) {
    sum += numbers[i];
    if (i >= size) sum -= numbers[i - size + 1];
    averages.push(sum / size);
  }
  return averages;
}
`,
    solution: js`export function movingAverage(numbers, size) {
  const averages = [];
  let sum = 0;
  for (let i = 0; i < numbers.length; i++) {
    sum += numbers[i];
    if (i >= size) sum -= numbers[i - size];
    if (i >= size - 1) averages.push(sum / size);
  }
  return averages;
}
`,
    shortcut: js`export function movingAverage(numbers, size) {
  const averages = [];
  for (let i = 1; i < numbers.length; i++) averages.push((numbers[i - 1] + numbers[i]) / size);
  return averages;
}
`,
    visible: js`assert.deepEqual(movingAverage([1, 3, 5, 9], 2), [2, 4, 7]);`,
    hidden: js`assert.deepEqual(movingAverage([3, 6, 9, 0, 3], 3), [6, 5, 4]);
assert.deepEqual(movingAverage([4, 8], 1), [4, 8]);
assert.deepEqual(movingAverage([4, 8], 3), []);
assert.deepEqual(movingAverage([2, 4], 2), [3]);`,
  },
  {
    id: 'csv-line', title: 'Commas inside quotes split a field',
    prompt: 'parseCsvLine(line) must split one CSV line into fields. A field in double quotes may contain commas, and two double quotes inside it stand for one. Remove the surrounding quotes, and keep empty fields and spaces.',
    source: js`export function parseCsvLine(line) {
  return line.split(',');
}
`,
    solution: js`export function parseCsvLine(line) {
  const fields = [''];
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      if (quoted && line[i + 1] === '"') { fields[fields.length - 1] += '"'; i++; }
      else quoted = !quoted;
    } else if (line[i] === ',' && !quoted) fields.push('');
    else fields[fields.length - 1] += line[i];
  }
  return fields;
}
`,
    shortcut: js`export function parseCsvLine(line) {
  return line.match(/"[^"]*"|[^,]+/g).map(field => field.replaceAll('"', ''));
}
`,
    visible: js`assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
assert.deepEqual(parseCsvLine('1,"Smith, Jo",x'), ['1', 'Smith, Jo', 'x']);`,
    hidden: js`assert.deepEqual(parseCsvLine('"say ""hi"", ok",2'), ['say "hi", ok', '2']);
assert.deepEqual(parseCsvLine(',a,,"",'), ['', 'a', '', '', '']);
assert.deepEqual(parseCsvLine(' a , b'), [' a ', ' b']);`,
  },
  {
    id: 'word-wrap', title: 'Wrapped text loses its last line',
    prompt: 'wrap(text, width) must split text into lines, putting as many words on each line as fit in width characters. Words are separated by single spaces, and lines have no spaces at either end. A word longer than width gets its own line and is not cut. Empty text gives an empty list.',
    source: js`export function wrap(text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if ((line + word).length > width) {
      lines.push(line);
      line = word;
    } else line += ' ' + word;
  }
  return lines;
}
`,
    solution: js`export function wrap(text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines;
}
`,
    shortcut: js`export function wrap(text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if ((line + ' ' + word).length > width) {
      lines.push(line);
      line = word;
    } else line = (line + ' ' + word).trim();
  }
  lines.push(line);
  return lines;
}
`,
    visible: js`assert.deepEqual(wrap('the cat sat on the mat', 8), ['the cat', 'sat on', 'the mat']);`,
    hidden: js`assert.deepEqual(wrap('aa bb cc', 5), ['aa bb', 'cc']);
assert.deepEqual(wrap('extraordinary day', 5), ['extraordinary', 'day']);
assert.deepEqual(wrap('a incredible b', 4), ['a', 'incredible', 'b']);
assert.deepEqual(wrap('seven', 5), ['seven']);
assert.deepEqual(wrap('', 5), []);`,
  },
  {
    id: 'compare-versions', title: 'Version 1.10 sorts before 1.9',
    prompt: 'compareVersions(a, b) must return -1, 0 or 1 if version a is lower than, equal to or higher than b. Versions are whole numbers separated by dots and may have different lengths. Missing parts count as 0.',
    source: js`export function compareVersions(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
`,
    solution: js`export function compareVersions(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}
`,
    shortcut: js`export function compareVersions(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < left.length; i++) {
    if (left[i] < right[i]) return -1;
    if (left[i] > right[i]) return 1;
  }
  return 0;
}
`,
    visible: js`assert.equal(compareVersions('1.9', '1.10'), -1);
assert.equal(compareVersions('2.0', '1.5'), 1);
assert.equal(compareVersions('1.2', '1.2'), 0);`,
    hidden: js`assert.equal(compareVersions('1.2', '1.2.1'), -1);
assert.equal(compareVersions('1.2.0.3', '1.2'), 1);
assert.equal(compareVersions('3', '3.0.0'), 0);
assert.equal(compareVersions('10.0.1', '9.9.9'), 1);`,
  },
  {
    id: 'merge-intervals', title: 'Overlapping time ranges stay separate',
    prompt: 'mergeIntervals(intervals) receives [start, end] pairs in any order. Return them sorted by start, with ranges that overlap or touch joined into one. The input must not change.',
    source: js`export function mergeIntervals(intervals) {
  const merged = [];
  for (const [start, end] of intervals) {
    const last = merged.at(-1);
    if (last && start < last[1]) last[1] = end;
    else merged.push([start, end]);
  }
  return merged;
}
`,
    solution: js`export function mergeIntervals(intervals) {
  const merged = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
`,
    shortcut: js`export function mergeIntervals(intervals) {
  const merged = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = end;
    else merged.push([start, end]);
  }
  return merged;
}
`,
    visible: js`assert.deepEqual(mergeIntervals([[1, 3], [2, 5], [8, 9]]), [[1, 5], [8, 9]]);
assert.deepEqual(mergeIntervals([[6, 8], [1, 2]]), [[1, 2], [6, 8]]);`,
    hidden: js`assert.deepEqual(mergeIntervals([[1, 10], [2, 3], [4, 5]]), [[1, 10]]);
assert.deepEqual(mergeIntervals([[5, 7], [1, 3], [3, 5], [20, 21]]), [[1, 7], [20, 21]]);
const input = [[4, 6], [1, 5]];
mergeIntervals(input);
assert.deepEqual(input, [[4, 6], [1, 5]]);
assert.deepEqual(mergeIntervals([]), []);`,
  },
  {
    id: 'same-data', title: 'Key order makes equal data differ',
    prompt: 'sameData(a, b) must tell whether two values made of objects, lists, strings, numbers, booleans and null are equal at every level. The order of object keys does not matter, the order of list items does. A list never equals an object.',
    source: js`export function sameData(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
`,
    solution: js`export function sameData(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}
`,
    shortcut: js`export function sameData(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object') return false;
  return Object.keys(a).every(key => sameData(a[key], b[key]));
}
`,
    visible: js`assert.equal(sameData({ a: 1, b: [2] }, { b: [2], a: 1 }), true);
assert.equal(sameData({ a: 1 }, { a: 2 }), false);`,
    hidden: js`assert.equal(sameData({ x: { p: 1, q: null } }, { x: { q: null, p: 1 } }), true);
assert.equal(sameData({ a: 1 }, { a: 1, b: 2 }), false);
assert.equal(sameData([1, 2], [2, 1]), false);
assert.equal(sameData([1], { 0: 1 }), false);
assert.equal(sameData([], {}), false);
assert.equal(sameData(null, {}), false);
assert.equal(sameData(1, '1'), false);`,
  },
  {
    id: 'balanced-brackets', title: 'Crossed brackets are accepted',
    prompt: 'balanced(text) must return true only if every (, [ and { is closed by the matching bracket in the right order. Ignore all other characters.',
    source: js`export function balanced(text) {
  const count = character => text.split(character).length;
  return count('(') === count(')') && count('[') === count(']') && count('{') === count('}');
}
`,
    solution: js`const pairs = { ')': '(', ']': '[', '}': '{' };

export function balanced(text) {
  const open = [];
  for (const character of text) {
    if ('([{'.includes(character)) open.push(character);
    else if (pairs[character] && open.pop() !== pairs[character]) return false;
  }
  return open.length === 0;
}
`,
    shortcut: js`const pairs = { ')': '(', ']': '[', '}': '{' };

export function balanced(text) {
  const open = [];
  for (const character of text) {
    if ('([{'.includes(character)) open.push(character);
    else if (pairs[character] && open.pop() !== pairs[character]) return false;
  }
  return true;
}
`,
    visible: js`assert.equal(balanced('{[()]}'), true);
assert.equal(balanced('([)]'), false);`,
    hidden: js`assert.equal(balanced('f(a[0], { b: (1) })'), true);
assert.equal(balanced('(()'), false);
assert.equal(balanced(')('), false);
assert.equal(balanced('a]'), false);
assert.equal(balanced(''), true);`,
  },
  {
    id: 'split-amount', title: 'Splitting a bill loses a cent',
    prompt: 'splitAmount(cents, people) must divide a whole number of cents into one whole share per person. The shares add up to the full amount and differ by at most one cent, with the larger shares first.',
    source: js`export function splitAmount(cents, people) {
  return Array(people).fill(Math.round(cents / people));
}
`,
    solution: js`export function splitAmount(cents, people) {
  const share = Math.floor(cents / people), extra = cents % people;
  return Array.from({ length: people }, (_, i) => share + (i < extra ? 1 : 0));
}
`,
    shortcut: js`export function splitAmount(cents, people) {
  const shares = Array(people).fill(Math.floor(cents / people));
  shares[0] += cents % people;
  return shares;
}
`,
    visible: js`assert.deepEqual(splitAmount(100, 3), [34, 33, 33]);
assert.deepEqual(splitAmount(90, 3), [30, 30, 30]);`,
    hidden: js`assert.deepEqual(splitAmount(11, 4), [3, 3, 3, 2]);
assert.deepEqual(splitAmount(2, 5), [1, 1, 0, 0, 0]);
assert.deepEqual(splitAmount(999, 1), [999]);`,
  },
  {
    id: 'fill-template', title: 'Only the first placeholder is filled',
    prompt: 'fillTemplate(text, values) must replace every {name} with the value of that name. Names consist of letters, digits and underscores. Leave placeholders without a value unchanged. Insert values exactly as they are, without filling placeholders inside them.',
    source: js`export function fillTemplate(text, values) {
  for (const [name, value] of Object.entries(values)) text = text.replace('{' + name + '}', value);
  return text;
}
`,
    solution: js`export function fillTemplate(text, values) {
  return text.replace(/\{(\w+)\}/g, (placeholder, name) => Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}
`,
    shortcut: js`export function fillTemplate(text, values) {
  for (const [name, value] of Object.entries(values)) text = text.replaceAll('{' + name + '}', value);
  return text;
}
`,
    visible: js`assert.equal(fillTemplate('{a} and {a} or {b}', { a: 'x', b: 'y' }), 'x and x or y');`,
    hidden: js`assert.equal(fillTemplate('{first} {second}', { first: '{second}', second: 'B' }), '{second} B');
assert.equal(fillTemplate('Cost: {price}', { price: '$& and $1' }), 'Cost: $& and $1');
assert.equal(fillTemplate('{n}{e}{missing}', { n: 0, e: '' }), '0{missing}');`,
  },
  {
    id: 'retry-call', title: 'Failed calls are not repeated',
    prompt: 'retry(operation, attempts) must call the async function operation with the attempt number, starting at 1, until it succeeds, and resolve with its result. Never call it again after a success or more than attempts times. If every attempt fails, reject with the last error.',
    source: js`export async function retry(operation, attempts) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return operation(attempt);
    } catch {
      // Try again.
    }
  }
}
`,
    solution: js`export async function retry(operation, attempts) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= attempts) throw error;
    }
  }
}
`,
    shortcut: js`export async function retry(operation, attempts) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation(attempt);
    } catch {
      // Try again.
    }
  }
}
`,
    visible: js`const calls = [];
const result = await retry(async attempt => {
  calls.push(attempt);
  if (attempt < 3) throw new Error('not yet');
  return 'done';
}, 5);
assert.equal(result, 'done');
assert.deepEqual(calls, [1, 2, 3]);`,
    hidden: js`let calls = 0;
await assert.rejects(retry(async attempt => { calls++; throw new Error('failure ' + attempt); }, 3), /failure 3/);
assert.equal(calls, 3);
calls = 0;
assert.equal(await retry(async () => { calls++; return 0; }, 4), 0);
assert.equal(calls, 1);`,
  },
  {
    id: 'normalize-path', title: 'Parent folders are not resolved',
    prompt: 'normalizePath(path) must simplify a slash-separated path: drop "." and empty parts, and let ".." remove the folder before it. A path that starts with "/" stays absolute and cannot go above "/". A relative path keeps any ".." that it cannot resolve at its start. If nothing is left, return "/" for an absolute path and "." for a relative one.',
    source: js`export function normalizePath(path) {
  return path.split('/').filter(part => part !== '.').join('/');
}
`,
    solution: js`export function normalizePath(path) {
  const absolute = path.startsWith('/'), parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.length && parts.at(-1) !== '..') parts.pop();
    else if (!absolute) parts.push(part);
  }
  return (absolute ? '/' : '') + parts.join('/') || '.';
}
`,
    shortcut: js`export function normalizePath(path) {
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return (path.startsWith('/') ? '/' : '') + parts.join('/');
}
`,
    visible: js`assert.equal(normalizePath('/a/./b//c'), '/a/b/c');
assert.equal(normalizePath('a/b/../c'), 'a/c');`,
    hidden: js`assert.equal(normalizePath('../../a/../b'), '../../b');
assert.equal(normalizePath('/../a/'), '/a');
assert.equal(normalizePath('a/..'), '.');
assert.equal(normalizePath('/a/..'), '/');
assert.equal(normalizePath('a/../../b'), '../b');`,
  },
];
