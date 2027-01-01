import { AssertionError } from 'node:assert';
import { sep } from 'node:path';
import { tap, type TestEvent } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { inspect, types } from 'node:util';

type Summary = Extract<TestEvent, { type: 'test:summary' }>['data'];

// The same module is embedded in loader-free workers and permission-limited children.
const implementation = String.raw`
function normalizeError(error, workspace) {
  const seen = new WeakMap();
  const assertions = [];
  const clone = value => {
    if (value === null || typeof value !== 'object') return value;
    const isError = types.isNativeError(value);
    if (seen.has(value)) return seen.get(value);
    const map = types.isMap(value), set = types.isSet(value);
    const proto = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (!isError && !map && !set && !array && proto !== null &&
        Object.prototype.toString.call(value) !== '[object Object]') return value;
    const copy = isError ? new Error() : map ? new Map() : set ? new Set() : array ? [] : Object.create(proto);
    if (isError) {
      delete copy.stack;
      Object.setPrototypeOf(copy, proto);
    }
    seen.set(value, copy);
    if (map) for (const [key, entry] of Map.prototype.entries.call(value)) Map.prototype.set.call(copy, clone(key), clone(entry));
    if (set) for (const entry of Set.prototype.values.call(value)) Set.prototype.add.call(copy, clone(entry));
    const missingModule = isError && workspace && value.code === 'ERR_MODULE_NOT_FOUND';
    for (const key of Reflect.ownKeys(value)) {
      if (isError && key === 'stack') continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if ('value' in descriptor) {
        descriptor.value = clone(descriptor.value);
        if (missingModule && typeof descriptor.value === 'string') {
          const prefix = workspace + sep;
          if (key === 'message') descriptor.value = descriptor.value.replaceAll(prefix, '<workspace>' + sep);
          if (key === 'url') {
            const url = pathToFileURL(prefix).href;
            if (descriptor.value.startsWith(url)) descriptor.value = 'file://<workspace>/' + descriptor.value.slice(url.length);
          }
        }
      }
      Object.defineProperty(copy, key, descriptor);
    }
    if (isError && value.code === 'ERR_ASSERTION') assertions.push([value, copy]);
    return copy;
  };
  const clean = clone(error);
  const inspectValue = value => inspect(value, { colors: false, customInspect: false, depth: Infinity });
  for (const [original, copy] of assertions) {
    if (!('actual' in copy && 'expected' in copy)) continue;
    if (!((typeof copy.actual === 'object' && copy.actual !== null) ||
          (typeof copy.expected === 'object' && copy.expected !== null))) continue;
    if (inspectValue(original.actual) === inspectValue(copy.actual) &&
        inspectValue(original.expected) === inspectValue(copy.expected)) continue;
    const options = { actual: copy.actual, expected: copy.expected, operator: copy.operator, diff: copy.diff };
    let message;
    if (!original.generatedMessage) {
      const marker = '__agentbench_assertion_message__';
      const template = new AssertionError({
        ...options, actual: original.actual, expected: original.expected, message: marker,
      }).message;
      const suffix = template.startsWith(marker) ? template.slice(marker.length) : '';
      message = suffix && original.message.endsWith(suffix) ? original.message.slice(0, -suffix.length) : original.message;
    }
    Object.defineProperty(copy, 'message', { value: new AssertionError({ ...options, message }).message });
  }
  return clean;
}

function escapeTap(text) {
  return text.replace(/[\\#\b\f\t\n\r\v]/g, char =>
    char === '#' ? '\\#' : JSON.stringify(char).slice(1, -1));
}

async function* renderTests(source, reportSummary, log, workspace) {
  yield 'TAP version 13\n';
  let rootDiagnostics = [];
  for await (const event of source) {
    const { type, data } = event;
    if (type === 'test:stdout' || type === 'test:stderr') {
      log(type === 'test:stdout' ? 'stdout' : 'stderr', data.message);
      continue;
    }
    if (type === 'test:diagnostic' && data.nesting === 0 && !data.file && (data.level === 'info' || data.level === undefined)) {
      rootDiagnostics.push(data.message);
      if (rootDiagnostics.length > 8) yield '# ' + escapeTap(rootDiagnostics.shift()) + '\n';
      continue;
    }
    if (type === 'test:summary') {
      // Node follows the unlocated root footer diagnostics with a typed summary.
      const c = data.counts;
      const counts = ['tests ' + c.tests, 'suites ' + c.suites, 'pass ' + c.passed, 'fail ' + c.failed,
        'cancelled ' + c.cancelled, 'skipped ' + c.skipped, 'todo ' + c.todo];
      if (rootDiagnostics.length === 8 && counts.every((line, i) => rootDiagnostics[i] === line) &&
          rootDiagnostics[7] === 'duration_ms ' + data.duration_ms) {
        rootDiagnostics = counts;
      }
      reportSummary(data);
    }
    for (const message of rootDiagnostics) yield '# ' + escapeTap(message) + '\n';
    rootDiagnostics = [];
    if (type === 'test:pass' || type === 'test:fail') {
      let line = '    '.repeat(data.nesting) + (type === 'test:pass' ? 'ok ' : 'not ok ') + data.testNumber;
      if (data.name) line += ' - ' + escapeTap(data.name);
      for (const [key, label] of [['skip', 'SKIP'], ['todo', 'TODO'], ['expectFailure', 'EXPECTED FAILURE']]) {
        if (data[key] === undefined) continue;
        line += ' # ' + label;
        if (typeof data[key] === 'string' && (data[key] || key === 'expectFailure')) line += ' ' + escapeTap(data[key]);
        break;
      }
      yield line + '\n';
      if (type === 'test:fail') {
        const error = normalizeError(data.details.error, workspace);
        const record = { type, data: { ...data, file: undefined, details: { error } } };
        let index = 0;
        for await (const chunk of tap([record])) if (index++ >= 2) yield chunk;
        const cause = error.cause;
        const details = error.code === 'ERR_TEST_FAILURE' && types.isNativeError(cause) ? cause : error;
        if (Reflect.ownKeys(details).some(key => ![
          'message', 'name', 'code', 'actual', 'expected', 'operator', 'generatedMessage', 'failureType', 'url', 'diff',
        ].includes(key))) {
          yield '    '.repeat(data.nesting) + '# ' + escapeTap(inspect(details, {
            customInspect: false, colors: false, depth: Infinity, maxArrayLength: null, maxStringLength: null,
          })) + '\n';
        }
      }
    } else if (type === 'test:plan') {
      yield '    '.repeat(data.nesting) + '1..' + data.count + '\n';
    } else if (type === 'test:diagnostic' || type === 'test:log') {
      yield '    '.repeat(data.nesting) + '# ' + escapeTap(data.message) + '\n';
    } else if (type === 'test:coverage') {
      let header = true;
      for await (const chunk of tap([event])) {
        if (!header) yield chunk;
        header = false;
      }
    }
  }
  for (const message of rootDiagnostics) yield '# ' + escapeTap(message) + '\n';
}
`;

export const reporterSource = `
  import { AssertionError } from 'node:assert';
  import { sep } from 'node:path';
  import { tap } from 'node:test/reporters';
  import { pathToFileURL } from 'node:url';
  import { inspect, types } from 'node:util';
` + implementation;

export const renderTests = new Function('tap', 'types', 'sep', 'pathToFileURL', 'AssertionError', 'inspect',
  implementation + '\nreturn renderTests;')(tap, types, sep, pathToFileURL, AssertionError, inspect) as (
  source: AsyncIterable<TestEvent>, summary: (value: Summary) => void,
  log: (channel: 'stdout' | 'stderr', text: string) => void, workspace?: string,
) => AsyncIterable<string>;

export const childReporter = 'data:text/javascript,' + encodeURIComponent(reporterSource + `
  import { writeSync } from 'node:fs';
  export default async function* (source) {
    for await (const chunk of renderTests(source, ({counts}) => {
      if (counts.tests > 0 && counts.passed === counts.tests && counts.failed === 0) writeSync(4, '1');
    }, (channel, message) => writeSync(channel === 'stdout' ? 1 : 2, message), process.cwd())) writeSync(3, chunk);
  }
`);
