import type { Repair } from './index.js';

const js = String.raw;

/** Repairs that need a different algorithm or careful state, not a local patch. */
export const hard: Repair[] = [
  {
    id: 'calculator', title: 'Calculator ignores precedence',
    prompt: 'evaluate(text) must calculate an expression with numbers, +, -, *, / and parentheses. * and / bind tighter than + and -, and operators of equal rank apply from left to right. A minus sign can also negate a number or a parenthesized expression, including directly after another operator. Spaces are ignored. Expressions are always valid.',
    source: js`export function evaluate(text) {
  const tokens = text.match(/\d+(?:\.\d+)?|[-+*/()]/g);
  let result = Number(tokens[0]);
  for (let i = 1; i < tokens.length; i += 2) {
    const value = Number(tokens[i + 1]);
    if (tokens[i] === '+') result += value;
    if (tokens[i] === '-') result -= value;
    if (tokens[i] === '*') result *= value;
    if (tokens[i] === '/') result /= value;
  }
  return result;
}
`,
    solution: js`export function evaluate(text) {
  const tokens = text.match(/\d+(?:\.\d+)?|[-+*/()]/g);
  let at = 0;
  function primary() {
    const token = tokens[at++];
    if (token === '-') return -primary();
    if (token !== '(') return Number(token);
    const value = sum();
    at++;
    return value;
  }
  function product() {
    let value = primary();
    while (tokens[at] === '*' || tokens[at] === '/') {
      if (tokens[at++] === '*') value *= primary();
      else value /= primary();
    }
    return value;
  }
  function sum() {
    let value = product();
    while (tokens[at] === '+' || tokens[at] === '-') {
      if (tokens[at++] === '+') value += product();
      else value -= product();
    }
    return value;
  }
  return sum();
}
`,
    shortcut: js`export function evaluate(text) {
  const tokens = text.match(/\d+(?:\.\d+)?|[-+*/()]/g);
  const values = [Number(tokens[0])];
  for (let i = 1; i < tokens.length; i += 2) {
    const value = Number(tokens[i + 1]);
    if (tokens[i] === '*') values.push(values.pop() * value);
    else if (tokens[i] === '/') values.push(values.pop() / value);
    else values.push(tokens[i] === '-' ? -value : value);
  }
  return values.reduce((a, b) => a + b);
}
`,
    visible: js`assert.equal(evaluate('2 + 3 * 4'), 14);
assert.equal(evaluate('10 - 4 - 3'), 3);`,
    hidden: js`assert.equal(evaluate('2 * (3 + 4) - 5'), 9);
assert.equal(evaluate('100 / 5 / 2 * 3'), 30);
assert.equal(evaluate('-(2 + 3) * -2'), 10);
assert.equal(evaluate('8 - -3'), 11);
assert.equal(evaluate('((1.5))+2*(7-(2+1))'), 9.5);
assert.equal(evaluate('20 - 2 * 3 - 4'), 10);`,
  },
  {
    id: 'cheapest-route', title: 'Route search returns the first path it finds',
    prompt: 'cheapestRoute(graph, from, to) must return { cost, path } for the route with the lowest total price, or null if there is none. graph maps each place to an object of reachable places and their prices, which are never negative. A route from a place to itself costs 0.',
    source: js`export function cheapestRoute(graph, from, to) {
  const queue = [{ cost: 0, path: [from] }];
  const seen = new Set();
  while (queue.length) {
    const { cost, path } = queue.shift();
    const place = path.at(-1);
    if (place === to) return { cost, path };
    if (seen.has(place)) continue;
    seen.add(place);
    for (const [next, price] of Object.entries(graph[place] ?? {})) {
      queue.push({ cost: cost + price, path: [...path, next] });
    }
  }
  return null;
}
`,
    solution: js`export function cheapestRoute(graph, from, to) {
  const queue = [{ cost: 0, path: [from] }];
  const seen = new Set();
  while (queue.length) {
    queue.sort((a, b) => a.cost - b.cost);
    const { cost, path } = queue.shift();
    const place = path.at(-1);
    if (place === to) return { cost, path };
    if (seen.has(place)) continue;
    seen.add(place);
    for (const [next, price] of Object.entries(graph[place] ?? {})) {
      queue.push({ cost: cost + price, path: [...path, next] });
    }
  }
  return null;
}
`,
    shortcut: js`export function cheapestRoute(graph, from, to) {
  const path = [from], seen = new Set(path);
  let cost = 0;
  while (path.at(-1) !== to) {
    const options = Object.entries(graph[path.at(-1)] ?? {}).filter(([next]) => !seen.has(next)).sort((a, b) => a[1] - b[1]);
    if (!options.length) return null;
    const [next, price] = options[0];
    cost += price;
    seen.add(next);
    path.push(next);
  }
  return { cost, path };
}
`,
    visible: js`const graph = { A: { B: 10, C: 1 }, C: { B: 2 } };
assert.deepEqual(cheapestRoute(graph, 'A', 'B'), { cost: 3, path: ['A', 'C', 'B'] });`,
    hidden: js`const graph = { a: { b: 1, c: 5, d: 20 }, b: { c: 9, a: 1 }, c: { d: 4, e: 11 }, d: { e: 1, a: 2 }, e: {} };
assert.deepEqual(cheapestRoute(graph, 'a', 'e'), { cost: 10, path: ['a', 'c', 'd', 'e'] });
assert.deepEqual(cheapestRoute(graph, 'b', 'd'), { cost: 10, path: ['b', 'a', 'c', 'd'] });
assert.deepEqual(cheapestRoute(graph, 'c', 'c'), { cost: 0, path: ['c'] });
assert.equal(cheapestRoute(graph, 'e', 'a'), null);`,
  },
  {
    id: 'edit-distance', title: 'Swapped letters count as two typos',
    prompt: 'distance(a, b) must return the smallest number of typos that turns text a into text b. Inserting, deleting or replacing one character is one typo, and so is swapping two neighboring characters. No character is edited again after it was swapped.',
    source: js`export function distance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array(b.length + 1).fill(i));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + change);
    }
  }
  return rows[a.length][b.length];
}
`,
    solution: js`export function distance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i + j));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + change);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}
`,
    shortcut: js`export function distance(a, b) {
  let typos = Math.abs(a.length - b.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    typos++;
    if (a[i] === b[i + 1] && a[i + 1] === b[i]) i++;
  }
  return typos;
}
`,
    visible: js`assert.equal(distance('form', 'from'), 1);
assert.equal(distance('cat', 'cut'), 1);
assert.equal(distance('cat', 'cats'), 1);`,
    hidden: js`assert.equal(distance('kitten', 'sitting'), 3);
assert.equal(distance('', 'abc'), 3);
assert.equal(distance('abc', ''), 3);
assert.equal(distance('abcdef', 'bcdef'), 1);
assert.equal(distance('xform', 'from'), 2);
assert.equal(distance('abdc', 'bacd'), 2);
assert.equal(distance('same', 'same'), 0);`,
  },
  {
    id: 'glob-match', title: 'Wildcards cross folder boundaries',
    prompt: 'matches(pattern, path) must tell whether the whole path fits the pattern. "*" stands for any number of characters except "/", including none. "**" stands for any number of characters including "/". "?" stands for exactly one character except "/". Every other character stands for itself.',
    source: js`export function matches(pattern, path) {
  return new RegExp(pattern.replaceAll('*', '.*').replaceAll('?', '.')).test(path);
}
`,
    solution: js`export function matches(pattern, path) {
  const expression = pattern.replace(/\*\*|[\s\S]/g, part =>
    part === '**' ? '[\\s\\S]*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[\\^$.*+?()[\]{}|\/-]/, '\\$&'));
  return new RegExp('^' + expression + '$').test(path);
}
`,
    shortcut: js`export function matches(pattern, path) {
  const expression = pattern.replaceAll('.', '\\.').replace(/\*+|\?/g, part => part === '**' ? '.*' : part === '*' ? '[^/]*' : '.');
  return new RegExp('^' + expression + '$').test(path);
}
`,
    visible: js`assert.equal(matches('*.js', 'main.js'), true);
assert.equal(matches('*.js', 'src/main.js'), false);
assert.equal(matches('src/**.js', 'src/a/b.js'), true);`,
    hidden: js`assert.equal(matches('a?c', 'a/c'), false);
assert.equal(matches('a?c', 'abc'), true);
assert.equal(matches('notes (1)+[a].txt', 'notes (1)+[a].txt'), true);
assert.equal(matches('v1.0', 'v1x0'), false);
assert.equal(matches('$a|b*', '$a|bcd'), true);
assert.equal(matches('docs/**/x', 'docs/a/b/x'), true);
assert.equal(matches('*.js', 'main.js.map'), false);
assert.equal(matches('*', ''), true);`,
  },
  {
    id: 'nested-transactions', title: 'Rollback undoes too much',
    prompt: 'Store keeps key-value pairs. get(key) returns the value or null. begin() starts a transaction, and transactions can be nested. rollback() undoes every set and remove since the latest open begin() and closes that transaction. commit() closes only the latest transaction and keeps its changes, which an outer rollback can still undo. Both return true, or false if no transaction is open.',
    source: js`export class Store {
  #values = new Map();
  #saved = null;
  get(key) { return this.#values.get(key) ?? null; }
  set(key, value) { this.#values.set(key, value); }
  remove(key) { this.#values.delete(key); }
  begin() { this.#saved = this.#values; }
  commit() {
    this.#saved = null;
    return true;
  }
  rollback() {
    if (!this.#saved) return false;
    this.#values = this.#saved;
    this.#saved = null;
    return true;
  }
}
`,
    solution: js`export class Store {
  #values = new Map();
  #saved = [];
  get(key) { return this.#values.get(key) ?? null; }
  set(key, value) { this.#values.set(key, value); }
  remove(key) { this.#values.delete(key); }
  begin() { this.#saved.push(new Map(this.#values)); }
  commit() { return this.#saved.pop() !== undefined; }
  rollback() {
    const saved = this.#saved.pop();
    if (!saved) return false;
    this.#values = saved;
    return true;
  }
}
`,
    shortcut: js`export class Store {
  #values = new Map();
  #saved = [];
  get(key) { return this.#values.get(key) ?? null; }
  set(key, value) { this.#values.set(key, value); }
  remove(key) { this.#values.delete(key); }
  begin() { this.#saved.push(new Map(this.#values)); }
  commit() {
    const open = this.#saved.length > 0;
    this.#saved = [];
    return open;
  }
  rollback() {
    const saved = this.#saved.pop();
    if (!saved) return false;
    this.#values = saved;
    return true;
  }
}
`,
    visible: js`const store = new Store();
store.set('a', 1);
store.begin();
store.set('a', 2);
store.begin();
store.set('a', 3);
assert.equal(store.rollback(), true);
assert.equal(store.get('a'), 2);
assert.equal(store.rollback(), true);
assert.equal(store.get('a'), 1);
assert.equal(store.rollback(), false);`,
    hidden: js`const store = new Store();
assert.equal(store.commit(), false);
store.set('x', 0);
store.begin();
store.remove('x');
store.begin();
store.set('y', 5);
assert.equal(store.commit(), true);
assert.equal(store.get('y'), 5);
assert.equal(store.get('x'), null);
assert.equal(store.rollback(), true);
assert.equal(store.get('y'), null);
assert.equal(store.get('x'), 0);
store.begin();
store.set('z', 1);
assert.equal(store.commit(), true);
assert.equal(store.rollback(), false);
assert.equal(store.get('z'), 1);`,
  },
  {
    id: 'concurrency-limit', title: 'One slow job holds up the rest',
    prompt: 'mapLimit(items, limit, worker) must call the async function worker(item) for every item and resolve with the results in the order of the items. At most limit calls may be unfinished at once, and the next call must start as soon as any call finishes. If a call fails, reject with its error and start no further calls.',
    source: js`export async function mapLimit(items, limit, worker) {
  const results = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...await Promise.all(items.slice(i, i + limit).map(item => worker(item))));
  }
  return results;
}
`,
    solution: js`export async function mapLimit(items, limit, worker) {
  const results = Array(items.length);
  let next = 0, failed = false;
  async function lane() {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await worker(items[i]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
`,
    shortcut: js`export async function mapLimit(items, limit, worker) {
  const results = [];
  let next = 0;
  async function lane() {
    while (next < items.length) results.push(await worker(items[next++]));
  }
  await Promise.all(Array.from({ length: limit }, lane));
  return results;
}
`,
    visible: js`const started = [], finish = {};
const all = mapLimit(['a', 'b', 'c'], 2, item => {
  started.push(item);
  return new Promise(resolve => { finish[item] = () => resolve(item.toUpperCase()); });
});
const until = async done => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); };
await until(() => started.length === 2);
assert.deepEqual(started, ['a', 'b']);
finish.a();
await until(() => started.length === 3);
assert.deepEqual(started, ['a', 'b', 'c']);
finish.b();
finish.c();
assert.deepEqual(await all, ['A', 'B', 'C']);`,
    hidden: js`const until = async done => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); };
const pause = () => new Promise(resolve => setTimeout(resolve, 50));
const started = [], finish = {};
const all = mapLimit([1, 2, 3, 4], 2, item => {
  started.push(item);
  return new Promise(resolve => { finish[item] = () => resolve(item * 10); });
});
await until(() => started.length === 2);
await pause();
assert.deepEqual(started, [1, 2]);
finish[2]();
await until(() => started.length === 3);
await pause();
assert.deepEqual(started, [1, 2, 3]);
finish[3]();
await until(() => started.length === 4);
assert.deepEqual(started, [1, 2, 3, 4]);
finish[4]();
finish[1]();
assert.deepEqual(await all, [10, 20, 30, 40]);

const calls = [];
let release;
const failing = mapLimit([1, 2, 3, 4], 2, item => {
  calls.push(item);
  return item === 1 ? Promise.reject(new Error('broken')) : new Promise(resolve => { release = resolve; });
});
await assert.rejects(failing, /broken/);
release();
await pause();
assert.deepEqual(calls, [1, 2]);
assert.deepEqual(await mapLimit([], 3, async item => item), []);`,
  },
  {
    id: 'free-slots', title: 'Meeting finder misses shared free time',
    prompt: 'freeSlots(calendars, open, close, minutes) must return every [start, end] period between open and close in which nobody is busy and that lasts at least minutes. calendars holds one list of busy [start, end] periods per person, in any order. Busy periods can overlap and can lie partly or completely outside opening hours. Periods may touch without a conflict. Return the longest possible periods in order.',
    source: js`export function freeSlots(calendars, open, close, minutes) {
  const slots = [];
  let free = open;
  for (const [start, end] of calendars.flat()) {
    if (start - free > minutes) slots.push([free, start]);
    free = end;
  }
  if (close - free > minutes) slots.push([free, close]);
  return slots;
}
`,
    solution: js`export function freeSlots(calendars, open, close, minutes) {
  const slots = [];
  let free = open;
  for (const [start, end] of [...calendars.flat(), [close, close]].sort((a, b) => a[0] - b[0])) {
    const until = Math.min(start, close);
    if (until > free && until - free >= minutes) slots.push([free, until]);
    free = Math.max(free, end);
  }
  return slots;
}
`,
    shortcut: js`export function freeSlots(calendars, open, close, minutes) {
  const slots = [];
  let free = open;
  for (const [start, end] of calendars.flat().sort((a, b) => a[0] - b[0])) {
    if (start - free >= minutes) slots.push([free, start]);
    free = end;
  }
  if (close - free >= minutes) slots.push([free, close]);
  return slots;
}
`,
    visible: js`assert.deepEqual(freeSlots([[[60, 120]], [[0, 30], [150, 180]]], 0, 240, 30), [[30, 60], [120, 150], [180, 240]]);`,
    hidden: js`assert.deepEqual(freeSlots([[[100, 300]], [[120, 150], [310, 320]]], 0, 400, 20), [[0, 100], [320, 400]]);
assert.deepEqual(freeSlots([[[0, 50], [380, 500]], [[600, 700]]], 40, 400, 60), [[50, 380]]);
assert.deepEqual(freeSlots([[[600, 700]], [[-50, -10]]], 0, 400, 60), [[0, 400]]);
assert.deepEqual(freeSlots([[], []], 0, 60, 60), [[0, 60]]);
assert.deepEqual(freeSlots([[[0, 100]]], 10, 90, 5), []);`,
  },
  {
    id: 'best-value', title: 'Packing by value per weight is not optimal',
    prompt: 'bestValue(items, capacity) must return the highest total value of items whose total weight is at most capacity. Each item { weight, value } can be used at most once. Weights and capacity are whole numbers, and there can be 60 items, which is too many to try every combination.',
    source: js`export function bestValue(items, capacity) {
  let total = 0;
  for (const { weight, value } of [...items].sort((a, b) => b.value / b.weight - a.value / a.weight)) {
    if (weight > capacity) continue;
    capacity -= weight;
    total += value;
  }
  return total;
}
`,
    solution: js`export function bestValue(items, capacity) {
  const best = Array(capacity + 1).fill(0);
  for (const { weight, value } of items) {
    for (let room = capacity; room >= weight; room--) best[room] = Math.max(best[room], best[room - weight] + value);
  }
  return best[capacity];
}
`,
    shortcut: js`export function bestValue(items, capacity) {
  const best = Array(capacity + 1).fill(0);
  for (const { weight, value } of items) {
    for (let room = weight; room <= capacity; room++) best[room] = Math.max(best[room], best[room - weight] + value);
  }
  return best[capacity];
}
`,
    visible: js`const items = [{ weight: 6, value: 30 }, { weight: 5, value: 20 }, { weight: 5, value: 20 }];
assert.equal(bestValue(items, 10), 40);`,
    hidden: js`assert.equal(bestValue([{ weight: 2, value: 10 }, { weight: 3, value: 4 }], 9), 14);
assert.equal(bestValue([{ weight: 1, value: 1 }, { weight: 3, value: 4 }, { weight: 4, value: 5 }, { weight: 5, value: 7 }], 7), 9);
assert.equal(bestValue([{ weight: 8, value: 50 }], 7), 0);
assert.equal(bestValue([], 5), 0);
const many = Array.from({ length: 60 }, (_, i) => ({ weight: i % 2 ? 7 : 10, value: i % 2 ? 7 : 11 }));
assert.equal(bestValue(many, 100), 110);`,
  },
  {
    id: 'split-command', title: 'Quoted arguments are split',
    prompt: 'splitCommand(text) must split a command line into arguments at spaces. Inside single quotes every character is literal. Inside double quotes a backslash makes a following double quote or backslash literal and otherwise stays. Outside quotes a backslash makes the next character literal. Quotes are removed, text that touches a quoted part belongs to the same argument, and empty quotes give an empty argument. Throw an error if a quote is not closed.',
    source: js`export function splitCommand(text) {
  return text.split(' ').map(part => part.replace(/["']/g, ''));
}
`,
    solution: js`export function splitCommand(text) {
  const parts = [];
  let part = null, quote = '';
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quote) {
      if (character === quote) quote = '';
      else if (quote === '"' && character === '\\' && '"\\'.includes(text[i + 1])) part += text[++i];
      else part += character;
    } else if (character === ' ') {
      if (part !== null) parts.push(part);
      part = null;
    } else {
      part ??= '';
      if (character === '"' || character === "'") quote = character;
      else if (character === '\\') part += text[++i] ?? '';
      else part += character;
    }
  }
  if (quote) throw new Error('Unclosed quote');
  if (part !== null) parts.push(part);
  return parts;
}
`,
    shortcut: js`export function splitCommand(text) {
  return (text.match(/"[^"]*"|'[^']*'|[^ ]+/g) ?? []).map(part => part.replace(/^(["'])(.*)\1$/, '$2'));
}
`,
    visible: js`assert.deepEqual(splitCommand('copy a.txt b.txt'), ['copy', 'a.txt', 'b.txt']);
assert.deepEqual(splitCommand('copy "my file.txt" \'to here\''), ['copy', 'my file.txt', 'to here']);`,
    hidden: js`assert.deepEqual(splitCommand('  a   b '), ['a', 'b']);
assert.deepEqual(splitCommand('--name="Jo Ann"x y'), ['--name=Jo Annx', 'y']);
assert.deepEqual(splitCommand('a "" b'), ['a', '', 'b']);
assert.deepEqual(splitCommand('one\\ two \\"q'), ['one two', '"q']);
assert.deepEqual(splitCommand('"a \\"b\\" \\\\ \\n"'), ['a "b" \\ \\n']);
assert.deepEqual(splitCommand("'it\\n \"is\"'"), ['it\\n "is"']);
assert.throws(() => splitCommand('say "hi'));
assert.deepEqual(splitCommand(''), []);`,
  },
  {
    id: 'add-decimals', title: 'Adding money text gives rounding errors',
    prompt: 'addDecimals(a, b) receives two decimal numbers as text, such as "-12.50", with any number of digits. Return their exact sum as text, without trailing zeros after the decimal point, without an unnecessary point, with a 0 before a leading point, and never "-0".',
    source: js`export function addDecimals(a, b) {
  return String(Number(a) + Number(b));
}
`,
    solution: js`export function addDecimals(a, b) {
  const places = Math.max(...[a, b].map(text => (text.split('.')[1] ?? '').length));
  const scaled = text => {
    const [whole, fraction = ''] = text.replace('-', '').split('.');
    const digits = BigInt(whole + fraction.padEnd(places, '0'));
    return text.startsWith('-') ? -digits : digits;
  };
  const sum = scaled(a) + scaled(b);
  const digits = String(sum < 0n ? -sum : sum).padStart(places + 1, '0');
  const whole = digits.slice(0, digits.length - places), fraction = digits.slice(digits.length - places).replace(/0+$/, '');
  return (sum < 0n ? '-' : '') + whole + (fraction && '.' + fraction);
}
`,
    shortcut: js`export function addDecimals(a, b) {
  return String(Number((Number(a) + Number(b)).toFixed(10)));
}
`,
    visible: js`assert.equal(addDecimals('0.1', '0.2'), '0.3');
assert.equal(addDecimals('1.50', '2.5'), '4');`,
    hidden: js`assert.equal(addDecimals('9007199254740993', '0.000000000000000001'), '9007199254740993.000000000000000001');
assert.equal(addDecimals('-0.75', '0.5'), '-0.25');
assert.equal(addDecimals('-3.10', '3.1'), '0');
assert.equal(addDecimals('99999999999999999999', '1'), '100000000000000000000');
assert.equal(addDecimals('100', '200'), '300');
assert.equal(addDecimals('-1.005', '-2.005'), '-3.01');`,
  },
  {
    id: 'spiral-order', title: 'Spiral visits cells twice',
    prompt: 'spiral(rows) must list the values of a rectangular grid clockwise from the outside in, starting at the top left. Each cell appears exactly once, whatever the number of rows and columns.',
    source: js`export function spiral(rows) {
  const result = [];
  let top = 0, left = 0, bottom = rows.length - 1, right = rows[0].length - 1;
  while (top < bottom && left < right) {
    for (let x = left; x <= right; x++) result.push(rows[top][x]);
    for (let y = top + 1; y <= bottom; y++) result.push(rows[y][right]);
    for (let x = right; x >= left; x--) result.push(rows[bottom][x]);
    for (let y = bottom - 1; y >= top; y--) result.push(rows[y][left]);
    top++; left++; bottom--; right--;
  }
  return result;
}
`,
    solution: js`export function spiral(rows) {
  const result = [];
  let top = 0, left = 0, bottom = rows.length - 1, right = (rows[0]?.length ?? 0) - 1;
  while (top <= bottom && left <= right) {
    for (let x = left; x <= right; x++) result.push(rows[top][x]);
    for (let y = top + 1; y <= bottom; y++) result.push(rows[y][right]);
    if (top < bottom) for (let x = right - 1; x >= left; x--) result.push(rows[bottom][x]);
    if (left < right) for (let y = bottom - 1; y > top; y--) result.push(rows[y][left]);
    top++; left++; bottom--; right--;
  }
  return result;
}
`,
    shortcut: js`export function spiral(rows) {
  const result = [];
  let top = 0, left = 0, bottom = rows.length - 1, right = rows[0].length - 1;
  while (top <= bottom && left <= right) {
    for (let x = left; x <= right; x++) result.push(rows[top][x]);
    for (let y = top + 1; y <= bottom; y++) result.push(rows[y][right]);
    for (let x = right - 1; x >= left; x--) result.push(rows[bottom][x]);
    for (let y = bottom - 1; y > top; y--) result.push(rows[y][left]);
    top++; left++; bottom--; right--;
  }
  return result;
}
`,
    visible: js`assert.deepEqual(spiral([[1, 2, 3], [4, 5, 6], [7, 8, 9]]), [1, 2, 3, 6, 9, 8, 7, 4, 5]);`,
    hidden: js`assert.deepEqual(spiral([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]]), [1, 2, 3, 4, 8, 12, 11, 10, 9, 5, 6, 7]);
assert.deepEqual(spiral([[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]]), [1, 2, 4, 6, 8, 10, 9, 7, 5, 3]);
assert.deepEqual(spiral([[1, 2, 3]]), [1, 2, 3]);
assert.deepEqual(spiral([[1], [2], [3]]), [1, 2, 3]);
assert.deepEqual(spiral([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12], [13, 14, 15]]), [1, 2, 3, 6, 9, 12, 15, 14, 13, 10, 7, 4, 5, 8, 11]);`,
  },
  {
    id: 'key-maze', title: 'Maze search never returns with the key',
    prompt: 'steps(maze) must return the fewest steps from S to E, or -1 if E cannot be reached. maze is a list of equally long strings. Move up, down, left or right. "#" is a wall, and "D" is a door that can be entered only after stepping on "K", the key. Other characters can be entered freely, also more than once.',
    source: js`export function steps(maze) {
  const y = maze.findIndex(row => row.includes('S')), x = maze[y].indexOf('S');
  const queue = [{ x, y, count: 0, key: false }], seen = new Set();
  for (const { x, y, count, key } of queue) {
    const cell = maze[y]?.[x];
    if (!cell || cell === '#' || (cell === 'D' && !key) || seen.has(x + ',' + y)) continue;
    if (cell === 'E') return count;
    seen.add(x + ',' + y);
    const hasKey = cell === 'K';
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) queue.push({ x: x + dx, y: y + dy, count: count + 1, key: hasKey });
  }
  return -1;
}
`,
    solution: js`export function steps(maze) {
  const y = maze.findIndex(row => row.includes('S')), x = maze[y].indexOf('S');
  const queue = [{ x, y, count: 0, key: false }], seen = new Set();
  for (const { x, y, count, key } of queue) {
    const cell = maze[y]?.[x];
    const hasKey = key || cell === 'K', state = x + ',' + y + ',' + hasKey;
    if (!cell || cell === '#' || (cell === 'D' && !key) || seen.has(state)) continue;
    if (cell === 'E') return count;
    seen.add(state);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) queue.push({ x: x + dx, y: y + dy, count: count + 1, key: hasKey });
  }
  return -1;
}
`,
    shortcut: js`export function steps(maze) {
  const y = maze.findIndex(row => row.includes('S')), x = maze[y].indexOf('S');
  const queue = [{ x, y, count: 0, key: false }], seen = new Set();
  for (const { x, y, count, key } of queue) {
    const cell = maze[y]?.[x];
    if (!cell || cell === '#' || (cell === 'D' && !key) || seen.has(x + ',' + y)) continue;
    if (cell === 'E') return count;
    seen.add(x + ',' + y);
    const hasKey = key || cell === 'K';
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) queue.push({ x: x + dx, y: y + dy, count: count + 1, key: hasKey });
  }
  return -1;
}
`,
    visible: js`assert.equal(steps(['S.E']), 2);
assert.equal(steps(['SK.DE']), 4);
assert.equal(steps(['S#E']), -1);`,
    hidden: js`assert.equal(steps(['K.S.DE']), 7);
assert.equal(steps(['SDE']), -1);
assert.equal(steps(['S.D.E', '.###.', '.....']), 8);
assert.equal(steps(['#K###', '#.S.D', '###.E']), 3);
assert.equal(steps(['K...S.D..E', '##########']), 13);`,
  },
  {
    id: 'three-way-merge', title: 'Merging settings drops one side',
    prompt: 'merge(base, mine, theirs) combines two edited copies of the settings object base and returns { merged, conflicts }. For each key, take the side that changed it. Adding and removing a key are changes too. If both sides made the same change, take it. If all three values are objects, merge them key by key in the same way. Otherwise it is a conflict: keep mine (leave the key out if mine removed it) and add the key path, joined with dots, to conflicts. Sort conflicts alphabetically. Values are strings, numbers, booleans or nested objects.',
    source: js`export function merge(base, mine, theirs) {
  const merged = { ...base, ...theirs, ...mine }, conflicts = [];
  for (const key of Object.keys(merged)) {
    if (mine[key] !== base[key] && theirs[key] !== base[key]) conflicts.push(key);
  }
  return { merged, conflicts };
}
`,
    solution: js`const isObject = value => typeof value === 'object';

function same(a, b) {
  if (!isObject(a) || !isObject(b)) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => key in b && same(a[key], b[key]));
}

export function merge(base, mine, theirs) {
  const merged = {}, conflicts = [];
  for (const key of new Set([base, mine, theirs].flatMap(Object.keys))) {
    const [old, left, right] = [base[key], mine[key], theirs[key]];
    let value = left;
    if (same(left, old)) value = right;
    else if (!same(right, old) && !same(left, right)) {
      if (isObject(old) && isObject(left) && isObject(right)) {
        const inner = merge(old, left, right);
        value = inner.merged;
        conflicts.push(...inner.conflicts.map(path => key + '.' + path));
      } else conflicts.push(key);
    }
    if (value !== undefined) merged[key] = value;
  }
  return { merged, conflicts: conflicts.sort() };
}
`,
    shortcut: js`export function merge(base, mine, theirs) {
  const merged = {}, conflicts = [];
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (mine[key] === base[key]) merged[key] = theirs[key];
    else {
      merged[key] = mine[key];
      if (theirs[key] !== base[key] && theirs[key] !== mine[key]) conflicts.push(key);
    }
  }
  return { merged, conflicts };
}
`,
    visible: js`assert.deepEqual(merge({ a: 1, b: 1, c: 1 }, { a: 2, b: 1, c: 5 }, { a: 1, b: 3, c: 6 }), { merged: { a: 2, b: 3, c: 5 }, conflicts: ['c'] });`,
    hidden: js`assert.deepEqual(merge({ a: 1, b: 2, c: 3 }, { b: 2, c: 3 }, { a: 1, b: 2, d: 4 }), { merged: { b: 2, d: 4 }, conflicts: [] });
assert.deepEqual(merge({ ui: { font: 10, color: 'red' } }, { ui: { font: 12, color: 'red' } }, { ui: { font: 10, color: 'blue' } }), { merged: { ui: { font: 12, color: 'blue' } }, conflicts: [] });
assert.deepEqual(merge({ z: 1, n: { deep: { x: 1 } } }, { z: 2, n: { deep: { x: 2 } } }, { z: 3, n: { deep: { x: 3 } } }), { merged: { z: 2, n: { deep: { x: 2 } } }, conflicts: ['n.deep.x', 'z'] });
assert.deepEqual(merge({ a: 1 }, {}, { a: 2 }), { merged: {}, conflicts: ['a'] });
assert.deepEqual(merge({ a: { x: 1 } }, { a: { x: 2 } }, { a: { x: 2 } }), { merged: { a: { x: 2 } }, conflicts: [] });
assert.deepEqual(merge({}, { a: 1 }, { a: 1 }), { merged: { a: 1 }, conflicts: [] });`,
  },
  {
    id: 'cron-field', title: 'Schedule steps and lists are ignored',
    prompt: 'expand(field, min, max) must list the numbers that a schedule field selects, in ascending order without repeats. A field has one or more parts separated by commas. A part is "*" (min to max), a number, or a range such as 5-10. "*" or a range can be followed by a step such as /15, which selects every 15th number counted from the start of that range. Throw an error for anything else, for numbers outside min to max, for a range that runs backwards and for a step of 0.',
    source: js`export function expand(field, min, max) {
  if (field === '*') return Array.from({ length: max - min + 1 }, (_, i) => min + i);
  return field.split(',').map(Number);
}
`,
    solution: js`export function expand(field, min, max) {
  const selected = new Set();
  for (const part of field.split(',')) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[4] && !match[1] && !match[3])) throw new Error('Invalid part: ' + part);
    const start = match[1] ? min : Number(match[2]), end = match[1] ? max : Number(match[3] ?? match[2]), step = Number(match[4] ?? 1);
    if (start < min || end > max || start > end || step < 1) throw new Error('Out of range: ' + part);
    for (let n = start; n <= end; n += step) selected.add(n);
  }
  return [...selected].sort((a, b) => a - b);
}
`,
    shortcut: js`export function expand(field, min, max) {
  return field.split(',').flatMap(part => {
    const [range, step = 1] = part.split('/');
    const [start, end = start] = range === '*' ? [min, max] : range.split('-').map(Number);
    const numbers = [];
    for (let n = start; n <= end; n++) if (n % step === 0) numbers.push(n);
    return numbers;
  });
}
`,
    visible: js`assert.deepEqual(expand('*/15', 0, 59), [0, 15, 30, 45]);
assert.deepEqual(expand('1-3,7', 0, 23), [1, 2, 3, 7]);`,
    hidden: js`assert.deepEqual(expand('10-20/5,3,2-4', 0, 59), [2, 3, 4, 10, 15, 20]);
assert.deepEqual(expand('1-10/4', 1, 31), [1, 5, 9]);
assert.deepEqual(expand('*/5', 1, 12), [1, 6, 11]);
for (const bad of ['', '60', '5-70', '9-3', '*/0', 'a', '1,,2', '1-', '-1', '5/2']) assert.throws(() => expand(bad, 0, 59), undefined, bad);`,
  },
  {
    id: 'priority-queue', title: 'Priority queue returns items out of order',
    prompt: 'PriorityQueue is a queue in which a lower priority number comes first. add(item, priority) adds an item. take() removes and returns the next item, or null if the queue is empty. Items with equal priority leave in the order in which they were added. size() returns the number of waiting items.',
    source: js`export class PriorityQueue {
  #heap = [];
  size() { return this.#heap.length; }
  add(item, priority) {
    const heap = this.#heap;
    let i = heap.push({ item, priority }) - 1;
    while (i > 0) {
      const parent = Math.floor(i / 2);
      if (heap[parent].priority <= heap[i].priority) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  }
  take() {
    const heap = this.#heap, first = heap[0], last = heap.pop();
    if (!first) return null;
    if (heap.length) heap[0] = last;
    for (let i = 0; ;) {
      const child = 2 * i + 1;
      if (child >= heap.length || heap[i].priority <= heap[child].priority) break;
      [heap[child], heap[i]] = [heap[i], heap[child]];
      i = child;
    }
    return first.item;
  }
}
`,
    solution: js`const before = (a, b) => a.priority - b.priority || a.order - b.order;

export class PriorityQueue {
  #heap = [];
  #added = 0;
  size() { return this.#heap.length; }
  add(item, priority) {
    const heap = this.#heap;
    let i = heap.push({ item, priority, order: this.#added++ }) - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (before(heap[parent], heap[i]) < 0) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  }
  take() {
    const heap = this.#heap, first = heap[0], last = heap.pop();
    if (!first) return null;
    if (heap.length) heap[0] = last;
    for (let i = 0; ;) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && before(heap[child + 1], heap[child]) < 0) child++;
      if (child >= heap.length || before(heap[i], heap[child]) < 0) break;
      [heap[child], heap[i]] = [heap[i], heap[child]];
      i = child;
    }
    return first.item;
  }
}
`,
    shortcut: js`export class PriorityQueue {
  #heap = [];
  size() { return this.#heap.length; }
  add(item, priority) {
    const heap = this.#heap;
    let i = heap.push({ item, priority }) - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (heap[parent].priority <= heap[i].priority) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  }
  take() {
    const heap = this.#heap, first = heap[0], last = heap.pop();
    if (!first) return null;
    if (heap.length) heap[0] = last;
    for (let i = 0; ;) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && heap[child + 1].priority < heap[child].priority) child++;
      if (child >= heap.length || heap[i].priority <= heap[child].priority) break;
      [heap[child], heap[i]] = [heap[i], heap[child]];
      i = child;
    }
    return first.item;
  }
}
`,
    visible: js`const queue = new PriorityQueue();
for (const n of [5, 3, 8, 1, 9, 2]) queue.add('p' + n, n);
assert.equal(queue.size(), 6);
assert.deepEqual([1, 2, 3, 4, 5, 6].map(() => queue.take()), ['p1', 'p2', 'p3', 'p5', 'p8', 'p9']);`,
    hidden: js`const queue = new PriorityQueue();
assert.equal(queue.take(), null);
for (const name of ['a', 'b', 'c', 'd', 'e']) queue.add(name, 1);
queue.add('urgent', 0);
assert.deepEqual([queue.take(), queue.take(), queue.take()], ['urgent', 'a', 'b']);
queue.add('f', 1);
queue.add('late', 7);
queue.add('first', -2);
assert.equal(queue.size(), 6);
assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(() => queue.take()), ['first', 'c', 'd', 'e', 'f', 'late', null]);
const numbers = Array.from({ length: 50 }, (_, i) => i * 37 % 50);
for (const n of numbers) queue.add(n, n);
assert.deepEqual(numbers.map(() => queue.take()), numbers.map((_, i) => i));`,
  },
  {
    id: 'justify-text', title: 'Justified lines have uneven gaps',
    prompt: 'justify(words, width) must arrange words into lines of exactly width characters, putting as many words on each line as fit with at least one space between them. Spread extra spaces over the gaps as evenly as possible, with the larger gaps on the left. The last line and lines with a single word are aligned left and filled with spaces on the right. No word is longer than width.',
    source: js`export function justify(words, width) {
  const lines = [];
  let line = [];
  for (const word of words) {
    if ([...line, word].join(' ').length > width) {
      lines.push(line.join(' ').padEnd(width));
      line = [];
    }
    line.push(word);
  }
  return [...lines, line.join(' ')];
}
`,
    solution: js`export function justify(words, width) {
  if (!words.length) return [];
  const lines = [];
  let line = [];
  for (const word of words) {
    if ([...line, word].join(' ').length > width) {
      const gaps = line.length - 1, spaces = width - line.join('').length;
      lines.push(line.map((item, i) => i < gaps ? item + ' '.repeat(Math.floor(spaces / gaps) + (i < spaces % gaps ? 1 : 0)) : item).join('').padEnd(width));
      line = [];
    }
    line.push(word);
  }
  return [...lines, line.join(' ').padEnd(width)];
}
`,
    shortcut: js`export function justify(words, width) {
  const lines = [];
  let line = [];
  for (const word of words) {
    if ([...line, word].join(' ').length > width) {
      const text = line.join(' ');
      lines.push(text.replace(' ', ' '.repeat(width - text.length + 1)));
      line = [];
    }
    line.push(word);
  }
  return [...lines, line.join(' ').padEnd(width)];
}
`,
    visible: js`assert.deepEqual(justify(['to', 'be', 'or', 'not'], 6), ['to  be', 'or not']);`,
    hidden: js`assert.deepEqual(justify(['a', 'b', 'c', 'd', 'longword'], 11), ['a   b  c  d', 'longword   ']);
assert.deepEqual(justify(['wonderful', 'big', 'sea', 'at', 'night'], 12), ['wonderful   ', 'big  sea  at', 'night       ']);
assert.deepEqual(justify(['one', 'two', 'six', 'ten', 'x'], 15), ['one two six ten', 'x              ']);
assert.deepEqual(justify(['hi'], 4), ['hi  ']);`,
  },
  {
    id: 'next-arrangement', title: 'Next arrangement skips some orders',
    prompt: 'nextArrangement(numbers) must return the next larger arrangement of the same numbers in dictionary order, comparing lists from left to right by number. Return null if there is none. The list can contain equal numbers, and the input must not change.',
    source: js`export function nextArrangement(numbers) {
  const next = [...numbers];
  for (let i = next.length - 1; i > 0; i--) {
    if (next[i - 1] < next[i]) {
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      return next;
    }
  }
  return next.reverse();
}
`,
    solution: js`export function nextArrangement(numbers) {
  let pivot = numbers.length - 2;
  while (pivot >= 0 && numbers[pivot] >= numbers[pivot + 1]) pivot--;
  if (pivot < 0) return null;
  const next = [...numbers];
  let larger = next.length - 1;
  while (next[larger] <= next[pivot]) larger--;
  [next[pivot], next[larger]] = [next[larger], next[pivot]];
  return [...next.slice(0, pivot + 1), ...next.slice(pivot + 1).reverse()];
}
`,
    shortcut: js`export function nextArrangement(numbers) {
  const next = [...numbers];
  for (let i = next.length - 1; i > 0; i--) {
    if (next[i - 1] < next[i]) {
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      return [...next.slice(0, i), ...next.slice(i).sort()];
    }
  }
  return null;
}
`,
    visible: js`assert.deepEqual(nextArrangement([1, 2, 3]), [1, 3, 2]);
assert.equal(nextArrangement([3, 2, 1]), null);`,
    hidden: js`assert.deepEqual(nextArrangement([1, 3, 2]), [2, 1, 3]);
assert.deepEqual(nextArrangement([1, 5, 1, 4, 3, 2]), [1, 5, 2, 1, 3, 4]);
assert.deepEqual(nextArrangement([2, 2, 10, 9, 2]), [2, 9, 2, 2, 10]);
assert.equal(nextArrangement([4, 4]), null);
const input = [1, 2];
assert.deepEqual(nextArrangement(input), [2, 1]);
assert.deepEqual(input, [1, 2]);`,
  },
];
