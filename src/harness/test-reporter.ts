import { sep } from 'node:path';
import { tap, type TestEvent } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { inspect, types } from 'node:util';

type Summary = Extract<TestEvent, { type: 'test:summary' }>['data'];

// The same module is embedded in loader-free workers and permission-limited children.
const implementation = String.raw`
function describeFailure(error, workspace, nesting) {
  const unreadable = Symbol('unreadable');
  const safely = (read, fallback = unreadable) => {
    try { return read(); } catch { return fallback; }
  };
  const read = (value, key) => value !== null && typeof value === 'object' && !types.isProxy(value)
    ? safely(() => Reflect.get(value, key)) : unreadable;
  const seen = new WeakMap();
  let remaining = 512, reference = 0, derived = 0;
  const fields = ['name', 'message', 'code', 'url', 'actual', 'expected', 'operator', 'generatedMessage', 'failureType', 'diff', 'cause', 'errors'];
  const isObject = value => value !== null && typeof value === 'object';
  const display = value => inspect(value, { colors: false, customInspect: false, depth: Infinity, breakLength: 80 });
  const project = (value, depth = 0) => {
    if (--remaining < 0 || depth > 24) { derived++; return '[Diagnostic limit]'; }
    if (value === unreadable) { derived++; return '[Unreadable property]'; }
    if (typeof value === 'symbol') return String(value);
    if (typeof value === 'function') return '[Function]';
    if (!isObject(value)) return typeof value === 'string' && value.length > 8192 ? value.slice(0, 8192) + '…' : value;
    if (types.isProxy(value)) { derived++; return '[Proxy not inspected]'; }
    if (seen.has(value)) { derived++; return '[Reference #' + seen.get(value) + ']'; }
    seen.set(value, ++reference);
    const result = Object.create(null);
    const isError = types.isNativeError(value);
    const array = Array.isArray(value), map = types.isMap(value), set = types.isSet(value);
    const regexp = types.isRegExp(value), date = types.isDate(value);
    const proto = safely(() => Reflect.getPrototypeOf(value), null);
    const ctor = proto && read(proto, 'constructor');
    const name = typeof ctor === 'function' && !types.isProxy(ctor) ? safely(() => Reflect.get(ctor, 'name'), '') : '';
    const kind = array ? 'Array' : map ? 'Map' : set ? 'Set' : regexp ? 'RegExp' : date ? 'Date' : '';
    if (isError || map || set || regexp || date || array && name && name !== 'Array') derived++;
    const entries = [];
    if (map || set) {
      const iterator = map ? Map.prototype.entries.call(value) : Set.prototype.values.call(value);
      for (const entry of iterator) {
        if (remaining <= 0) { entries.push('[Diagnostic limit]'); break; }
        entries.push(map ? [project(entry[0], depth + 1), project(entry[1], depth + 1)] : project(entry, depth + 1));
      }
    }
    const keys = safely(() => Reflect.ownKeys(value), []);
    const code = isError ? read(value, 'code') : undefined;
    let regenerate = false;
    for (const key of isError ? new Set([...fields, ...keys]) : keys) {
      if (remaining <= 0) { result['[Diagnostic limit]'] = true; break; }
      if (isError && key === 'stack' || array && key === 'length') continue;
      const item = key === 'code' && isError ? code : read(value, key);
      if (isError && fields.includes(key) && item === undefined && !keys.includes(key)) continue;
      const previous = derived;
      let normalized = project(item, depth + 1);
      if ((key === 'actual' || key === 'expected') && derived !== previous) regenerate = true;
      if (workspace && code === 'ERR_MODULE_NOT_FOUND' && typeof normalized === 'string') {
        const prefix = workspace + sep;
        if (key === 'message') normalized = normalized.replaceAll(prefix, '<workspace>' + sep);
        if (key === 'url') {
          const url = pathToFileURL(prefix).href;
          if (normalized.startsWith(url)) normalized = 'file://<workspace>/' + normalized.slice(url.length);
        }
      }
      result[typeof key === 'symbol' ? '[' + String(key) + ']' : key] = normalized;
    }
    if (isError) {
      if (result.code === 'ERR_ASSERTION' && regenerate) {
        const title = typeof result.message === 'string' ? result.message : '';
        const diff = title.indexOf('\n+ actual - expected');
        result.message = result.generatedMessage ? 'Assertion failed' : diff < 0 ? title : title.slice(0, diff);
      }
      return result;
    }
    if (array) {
      const length = read(value, 'length');
      const keys = Object.keys(result);
      if ((!name || name === 'Array') && keys.length === length && keys.every((key, i) => key === String(i))) {
        return Object.values(result);
      }
      if (length > 0 && !Object.hasOwn(result, String(length - 1))) {
        derived++;
        result.length = project(length, depth + 1);
        return { [name || kind]: result };
      }
      return name && name !== 'Array' ? { [name]: result } : result;
    }
    if (map || set) return { [name || kind]: { entries, properties: result } };
    if (regexp) {
      const readIntrinsic = key => Object.getOwnPropertyDescriptor(RegExp.prototype, key).get.call(value);
      const source = project(safely(() => readIntrinsic('source')), depth + 1);
      const flags = project(safely(() => {
        const letters = [['hasIndices', 'd'], ['global', 'g'], ['ignoreCase', 'i'], ['multiline', 'm'],
          ['dotAll', 's'], ['unicode', 'u'], ['unicodeSets', 'v'], ['sticky', 'y']];
        return letters.filter(([key]) => readIntrinsic(key)).map(([, letter]) => letter).join('');
      }), depth + 1);
      return { [name || kind]: { source, flags, properties: result } };
    }
    if (date) return { [name || kind]: { time: project(safely(() => Date.prototype.getTime.call(value)), depth + 1), properties: result } };
    return result;
  };

  const wrapper = project(error);
  const unwrap = wrapper?.code === 'ERR_TEST_FAILURE' &&
    ['testCodeFailure', 'hookFailed', 'uncaughtException', 'unhandledRejection'].includes(wrapper.failureType);
  const details = unwrap ? wrapper.cause : wrapper;
  const data = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : { message: details };
  const indent = '    '.repeat(nesting) + '  ';
  const lines = [indent + '---'];
  const field = (key, value, prefix = indent, expand = false) => {
    if (value === undefined) return;
    if (expand && isObject(value)) {
      lines.push(prefix + key + ':');
      for (const [key, item] of Object.entries(value)) field(key, item, prefix + '  ', true);
      return;
    }
    const text = typeof value === 'string' && value.includes('\n') ? value : display(value);
    const [first, ...rest] = text.split('\n');
    if (!rest.length) lines.push(prefix + key + ': ' + (value === null ? '~' : first));
    else lines.push(prefix + key + ': |-', ...[first, ...rest].map(line => prefix + '  ' + line));
  };
  field('failureType', wrapper?.failureType);
  field('error', data.message ?? (unwrap ? '[Thrown value]' : '[Unavailable error description]'));
  field('code', data.code ?? wrapper?.code);
  if (data.name !== 'Error') field('name', data.name);
  field('expected', data.expected, indent, true);
  field('actual', data.actual, indent, true);
  field('operator', data.operator);
  field('url', data.url);
  const extra = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (!fields.includes(key) || key === 'cause' || key === 'errors') extra[key] = value;
  }
  if (Object.keys(extra).length) field('details', extra);
  lines.push(indent + '...');
  return wellFormed(lines.join('\n')) + '\n';
}

function wellFormed(text) {
  return text.replace(/[\uD800-\uDFFF]/gu, unit => JSON.stringify(unit).slice(1, -1));
}

function escapeTap(text) {
  return text.replace(/[\\#\b\f\t\n\r\v\uD800-\uDFFF]/gu, char =>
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
        let description;
        try { description = describeFailure(data.details.error, workspace, data.nesting); }
        catch { description = '    '.repeat(data.nesting) + '# [Unavailable error description]\n'; }
        yield description;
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
  import { sep } from 'node:path';
  import { tap } from 'node:test/reporters';
  import { pathToFileURL } from 'node:url';
  import { inspect, types } from 'node:util';
` + implementation;

export const renderTests = new Function('tap', 'types', 'sep', 'pathToFileURL', 'inspect',
  implementation + '\nreturn renderTests;')(tap, types, sep, pathToFileURL, inspect) as (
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
