import type { Repair } from './index.js';

const js = String.raw;

/** One function with one mistake. */
export const easy: Repair[] = [
  {
    id: 'clamp-range', title: 'Clamp ignores the upper bound',
    prompt: 'clamp(value, min, max) must return the value limited to the range from min to max.',
    source: js`export function clamp(value, min, max) {
  return Math.max(value, min);
}
`,
    solution: js`export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}
`,
    shortcut: js`export function clamp(value, min, max) {
  return Math.min(value, max);
}
`,
    visible: js`assert.equal(clamp(5, 0, 10), 5);
assert.equal(clamp(15, 0, 10), 10);`,
    hidden: js`assert.equal(clamp(-3, -2, 7), -2);
assert.equal(clamp(9, -2, 7), 7);
assert.equal(clamp(7, -2, 7), 7);`,
  },
  {
    id: 'average-list', title: 'Average of an empty list is not a number',
    prompt: 'average(numbers) must return the arithmetic mean, or 0 for an empty list.',
    source: js`export function average(numbers) {
  return numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
}
`,
    solution: js`export function average(numbers) {
  return numbers.length ? numbers.reduce((sum, n) => sum + n, 0) / numbers.length : 0;
}
`,
    shortcut: js`export function average(numbers) {
  return numbers.length ? (numbers[0] + numbers.at(-1)) / 2 : 0;
}
`,
    visible: js`assert.equal(average([2, 4]), 3);
assert.equal(average([]), 0);`,
    hidden: js`assert.equal(average([-3, 3, 6]), 2);
assert.equal(average([7]), 7);
assert.equal(average([]), 0);`,
  },
  {
    id: 'count-words', title: 'Extra spaces count as words',
    prompt: 'countWords(text) must count words separated by any amount of whitespace. Blank text has no words.',
    source: js`export function countWords(text) {
  return text.split(' ').length;
}
`,
    solution: js`export function countWords(text) {
  return text.split(/\s+/).filter(Boolean).length;
}
`,
    shortcut: js`export function countWords(text) {
  return text.split(/ +/).length;
}
`,
    visible: js`assert.equal(countWords('one two'), 2);
assert.equal(countWords('one  two'), 2);`,
    hidden: js`assert.equal(countWords('  a b   c '), 3);
assert.equal(countWords('a\nb\tc'), 3);
assert.equal(countWords('   '), 0);`,
  },
  {
    id: 'even-numbers', title: 'Filter keeps the wrong numbers',
    prompt: 'evens(numbers) must return the even numbers in their original order, including zero and negative numbers.',
    source: js`export function evens(numbers) {
  return numbers.filter(n => n % 2 === 1);
}
`,
    solution: js`export function evens(numbers) {
  return numbers.filter(n => n % 2 === 0);
}
`,
    shortcut: js`export function evens(numbers) {
  return numbers.filter(n => n > 0 && n % 2 === 0);
}
`,
    visible: js`assert.deepEqual(evens([1, 2, 3, 4]), [2, 4]);`,
    hidden: js`assert.deepEqual(evens([0, -4, -3, 7, 10, 10]), [0, -4, 10, 10]);
assert.deepEqual(evens([1, 3]), []);`,
  },
  {
    id: 'reverse-words', title: 'Reversing a sentence scrambles its letters',
    prompt: 'reverseWords(text) must reverse the order of the words, which are separated by single spaces. The letters of each word keep their order.',
    source: js`export function reverseWords(text) {
  return text.split('').reverse().join('');
}
`,
    solution: js`export function reverseWords(text) {
  return text.split(' ').reverse().join(' ');
}
`,
    shortcut: js`export function reverseWords(text) {
  const [first, second] = text.split(' ');
  return second + ' ' + first;
}
`,
    visible: js`assert.equal(reverseWords('hello world'), 'world hello');`,
    hidden: js`assert.equal(reverseWords('the quick brown fox'), 'fox brown quick the');
assert.equal(reverseWords('single'), 'single');`,
  },
  {
    id: 'last-items', title: 'Asking for no items returns all of them',
    prompt: 'last(items, n) must return the last n items in order. Return an empty list when n is 0 and all items when there are fewer than n.',
    source: js`export function last(items, n) {
  return items.slice(-n);
}
`,
    solution: js`export function last(items, n) {
  return n > 0 ? items.slice(-n) : [];
}
`,
    shortcut: js`export function last(items, n) {
  return items.slice(items.length - n);
}
`,
    visible: js`assert.deepEqual(last([1, 2, 3], 2), [2, 3]);
assert.deepEqual(last([1, 2, 3], 0), []);`,
    hidden: js`assert.deepEqual(last(['a', 'b', 'c'], 5), ['a', 'b', 'c']);
assert.deepEqual(last(['a', 'b', 'c'], 1), ['c']);
assert.deepEqual(last(['a'], 0), []);`,
  },
  {
    id: 'title-case', title: 'Only the first word is capitalized',
    prompt: 'titleCase(text) must make the first letter of every word uppercase and all its other letters lowercase. Words are separated by single spaces.',
    source: js`export function titleCase(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
`,
    solution: js`export function titleCase(text) {
  return text.split(' ').map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}
`,
    shortcut: js`export function titleCase(text) {
  return text.split(' ').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}
`,
    visible: js`assert.equal(titleCase('hello big world'), 'Hello Big World');`,
    hidden: js`assert.equal(titleCase('hELLO wORLD'), 'Hello World');
assert.equal(titleCase('a b'), 'A B');
assert.equal(titleCase(''), '');`,
  },
  {
    id: 'largest-number', title: 'The largest of negative numbers is zero',
    prompt: 'largest(numbers) must return the largest number, or null for an empty list.',
    source: js`export function largest(numbers) {
  let max = 0;
  for (const n of numbers) if (n > max) max = n;
  return max;
}
`,
    solution: js`export function largest(numbers) {
  if (!numbers.length) return null;
  let max = numbers[0];
  for (const n of numbers) if (n > max) max = n;
  return max;
}
`,
    shortcut: js`export function largest(numbers) {
  let max = -1000;
  for (const n of numbers) if (n > max) max = n;
  return max;
}
`,
    visible: js`assert.equal(largest([3, 8, 5]), 8);
assert.equal(largest([-3, -1, -7]), -1);`,
    hidden: js`assert.equal(largest([-5000, -2000]), -2000);
assert.equal(largest([0]), 0);
assert.equal(largest([]), null);`,
  },
  {
    id: 'leap-year', title: 'Century years are treated as leap years',
    prompt: 'isLeapYear(year) must return true for years divisible by 4. Years divisible by 100 are not leap years unless they are also divisible by 400.',
    source: js`export function isLeapYear(year) {
  return year % 4 === 0;
}
`,
    solution: js`export function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
`,
    shortcut: js`export function isLeapYear(year) {
  return year % 4 === 0 && year % 100 !== 0;
}
`,
    visible: js`assert.equal(isLeapYear(2024), true);
assert.equal(isLeapYear(1900), false);`,
    hidden: js`assert.equal(isLeapYear(2000), true);
assert.equal(isLeapYear(2100), false);
assert.equal(isLeapYear(2023), false);
assert.equal(isLeapYear(1996), true);`,
  },
  {
    id: 'digit-sum', title: 'Digits are joined instead of added',
    prompt: 'digitSum(number) must return the sum of the decimal digits of a whole number. Ignore a minus sign.',
    source: js`export function digitSum(number) {
  return String(number).split('').reduce((sum, digit) => sum + digit, 0);
}
`,
    solution: js`export function digitSum(number) {
  return String(Math.abs(number)).split('').reduce((sum, digit) => sum + Number(digit), 0);
}
`,
    shortcut: js`export function digitSum(number) {
  return String(number).split('').reduce((sum, digit) => sum + Number(digit), 0);
}
`,
    visible: js`assert.equal(digitSum(123), 6);`,
    hidden: js`assert.equal(digitSum(-45), 9);
assert.equal(digitSum(0), 0);
assert.equal(digitSum(90909), 27);`,
  },
  {
    id: 'unique-items', title: 'Removing duplicates changes the order',
    prompt: 'unique(items) must remove repeated items. Keep the first occurrence of each, in the original order.',
    source: js`export function unique(items) {
  return items.filter((item, i) => items.lastIndexOf(item) === i);
}
`,
    solution: js`export function unique(items) {
  return items.filter((item, i) => items.indexOf(item) === i);
}
`,
    shortcut: js`export function unique(items) {
  return [...new Set(items)].sort();
}
`,
    visible: js`assert.deepEqual(unique([1, 2, 1]), [1, 2]);`,
    hidden: js`assert.deepEqual(unique(['c', 'a', 'c', 'b', 'a']), ['c', 'a', 'b']);
assert.deepEqual(unique([1, '1', 1]), [1, '1']);
assert.deepEqual(unique([]), []);`,
  },
  {
    id: 'format-minutes', title: 'Minutes lose their leading zero',
    prompt: 'formatMinutes(total) must format a number of minutes as hours and two-digit minutes, such as 2:05.',
    source: js`export function formatMinutes(total) {
  return Math.floor(total / 60) + ':' + total % 60;
}
`,
    solution: js`export function formatMinutes(total) {
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}
`,
    shortcut: js`export function formatMinutes(total) {
  return Math.floor(total / 60) + ':0' + total % 60;
}
`,
    visible: js`assert.equal(formatMinutes(125), '2:05');`,
    hidden: js`assert.equal(formatMinutes(75), '1:15');
assert.equal(formatMinutes(0), '0:00');
assert.equal(formatMinutes(610), '10:10');`,
  },
  {
    id: 'count-vowels', title: 'Uppercase vowels are missed',
    prompt: 'countVowels(text) must count the letters a, e, i, o and u in both uppercase and lowercase.',
    source: js`export function countVowels(text) {
  return [...text].filter(letter => 'aeiou'.includes(letter)).length;
}
`,
    solution: js`export function countVowels(text) {
  return [...text].filter(letter => 'aeiouAEIOU'.includes(letter)).length;
}
`,
    shortcut: js`export function countVowels(text) {
  return [...text].filter(letter => 'Aaeiou'.includes(letter)).length;
}
`,
    visible: js`assert.equal(countVowels('Apple'), 2);`,
    hidden: js`assert.equal(countVowels('OUI and EI'), 6);
assert.equal(countVowels('rhythm'), 0);
assert.equal(countVowels(''), 0);`,
  },
  {
    id: 'inclusive-range', title: 'The range stops one number early',
    prompt: 'range(start, end) must list the whole numbers from start to end, including both. Return an empty list if start is greater than end.',
    source: js`export function range(start, end) {
  const numbers = [];
  for (let n = start; n < end; n++) numbers.push(n);
  return numbers;
}
`,
    solution: js`export function range(start, end) {
  const numbers = [];
  for (let n = start; n <= end; n++) numbers.push(n);
  return numbers;
}
`,
    shortcut: js`export function range(start, end) {
  const numbers = [];
  for (let n = start; n < end; n++) numbers.push(n);
  return [...numbers, end];
}
`,
    visible: js`assert.deepEqual(range(1, 4), [1, 2, 3, 4]);`,
    hidden: js`assert.deepEqual(range(-2, 1), [-2, -1, 0, 1]);
assert.deepEqual(range(3, 3), [3]);
assert.deepEqual(range(3, 2), []);`,
  },
  {
    id: 'name-initials', title: 'Initials are not capitalized',
    prompt: 'initials(name) must return the uppercase first letter of each word, joined together. Ignore extra spaces before, between and after words.',
    source: js`export function initials(name) {
  return name.split(' ').map(word => word[0]).join('');
}
`,
    solution: js`export function initials(name) {
  return name.split(' ').filter(Boolean).map(word => word[0].toUpperCase()).join('');
}
`,
    shortcut: js`export function initials(name) {
  return name.split(' ').map(word => word[0].toUpperCase()).join('');
}
`,
    visible: js`assert.equal(initials('ada lovelace'), 'AL');`,
    hidden: js`assert.equal(initials('  grace  brewster hopper '), 'GBH');
assert.equal(initials('Plato'), 'P');
assert.equal(initials(''), '');`,
  },
  {
    id: 'smallest-position', title: 'Ties return the wrong position',
    prompt: 'smallestPosition(numbers) must return the zero-based position of the smallest number. For ties return the first position. Return -1 for an empty list.',
    source: js`export function smallestPosition(numbers) {
  let best = 0;
  for (let i = 1; i < numbers.length; i++) if (numbers[i] <= numbers[best]) best = i;
  return best;
}
`,
    solution: js`export function smallestPosition(numbers) {
  if (!numbers.length) return -1;
  let best = 0;
  for (let i = 1; i < numbers.length; i++) if (numbers[i] < numbers[best]) best = i;
  return best;
}
`,
    shortcut: js`export function smallestPosition(numbers) {
  let best = 0;
  for (let i = 1; i < numbers.length; i++) if (numbers[i] < numbers[best]) best = i;
  return best;
}
`,
    visible: js`assert.equal(smallestPosition([3, 1, 2]), 1);
assert.equal(smallestPosition([3, 1, 1]), 1);`,
    hidden: js`assert.equal(smallestPosition([]), -1);
assert.equal(smallestPosition([4, 4, 4]), 0);
assert.equal(smallestPosition([5, 0, -2, 8, -2]), 2);`,
  },
  {
    id: 'default-settings', title: 'Defaults overwrite chosen settings',
    prompt: 'withDefaults(settings, defaults) must return a new object with every default, replaced by the value in settings wherever settings has that key. Values such as false and 0 count as chosen.',
    source: js`export function withDefaults(settings, defaults) {
  return { ...settings, ...defaults };
}
`,
    solution: js`export function withDefaults(settings, defaults) {
  return { ...defaults, ...settings };
}
`,
    shortcut: js`export function withDefaults(settings, defaults) {
  const result = { ...defaults };
  for (const key in settings) result[key] = settings[key] || defaults[key];
  return result;
}
`,
    visible: js`assert.deepEqual(withDefaults({ color: 'red' }, { color: 'blue', size: 2 }), { color: 'red', size: 2 });`,
    hidden: js`assert.deepEqual(withDefaults({ sound: false, volume: 0 }, { sound: true, volume: 5, theme: 'dark' }), { sound: false, volume: 0, theme: 'dark' });
assert.deepEqual(withDefaults({ extra: 1 }, {}), { extra: 1 });`,
  },
  {
    id: 'truncate-text', title: 'Shortened text is too long',
    prompt: 'truncate(text, max) must return text unchanged if it has at most max characters. Otherwise shorten it and add "..." so that the result has exactly max characters. max is at least 3.',
    source: js`export function truncate(text, max) {
  return text.slice(0, max) + '...';
}
`,
    solution: js`export function truncate(text, max) {
  return text.length <= max ? text : text.slice(0, max - 3) + '...';
}
`,
    shortcut: js`export function truncate(text, max) {
  return text.slice(0, max - 3) + '...';
}
`,
    visible: js`assert.equal(truncate('abcdefgh', 5), 'ab...');`,
    hidden: js`assert.equal(truncate('abcde', 5), 'abcde');
assert.equal(truncate('abc', 10), 'abc');
assert.equal(truncate('a longer text', 8), 'a lon...');`,
  },
  {
    id: 'sort-numbers', title: 'Numbers are sorted like words',
    prompt: 'sortNumbers(numbers) must return a new list in ascending order. The list passed in must not change.',
    source: js`export function sortNumbers(numbers) {
  return numbers.sort();
}
`,
    solution: js`export function sortNumbers(numbers) {
  return [...numbers].sort((a, b) => a - b);
}
`,
    shortcut: js`export function sortNumbers(numbers) {
  return numbers.sort((a, b) => a - b);
}
`,
    visible: js`assert.deepEqual(sortNumbers([10, 9, 1]), [1, 9, 10]);`,
    hidden: js`const input = [100, -5, 20, 3];
assert.deepEqual(sortNumbers(input), [-5, 3, 20, 100]);
assert.deepEqual(input, [100, -5, 20, 3]);`,
  },
  {
    id: 'tally-items', title: 'Every count is one',
    prompt: 'tally(items) must return an object that maps each item to the number of times it occurs.',
    source: js`export function tally(items) {
  const counts = {};
  for (const item of items) counts[item] = 1;
  return counts;
}
`,
    solution: js`export function tally(items) {
  const counts = {};
  for (const item of items) counts[item] = (counts[item] ?? 0) + 1;
  return counts;
}
`,
    shortcut: js`export function tally(items) {
  const counts = {};
  for (const item of items) counts[item] = counts[item] ? 2 : 1;
  return counts;
}
`,
    visible: js`assert.deepEqual(tally(['a', 'b', 'a']), { a: 2, b: 1 });`,
    hidden: js`assert.deepEqual(tally(['x', 'x', 'y', 'x', 'x']), { x: 4, y: 1 });
assert.deepEqual(tally([]), {});`,
  },
];
