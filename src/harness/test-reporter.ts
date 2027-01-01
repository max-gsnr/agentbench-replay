import { sep } from 'node:path';
import { tap, type TestEvent } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';

type Summary = Extract<TestEvent, { type: 'test:summary' }>['data'];

// The same module is embedded in loader-free workers and permission-limited children.
const implementation = String.raw`
function withoutStack(error, workspace) {
  const missingModule = workspace && error.code === 'ERR_MODULE_NOT_FOUND';
  const prefix = missingModule && workspace + sep;
  const clean = Object.assign(new Error(error.message), error);
  delete clean.stack;
  if (missingModule) {
    clean.message = error.message.replaceAll(prefix, '<workspace>' + sep);
    const urlPrefix = pathToFileURL(prefix).href;
    if (typeof clean.url === 'string' && clean.url.startsWith(urlPrefix)) {
      clean.url = 'file://<workspace>/' + clean.url.slice(urlPrefix.length);
    }
  }
  for (const key of ['name', 'code', 'actual', 'expected', 'operator', 'failureType', 'cause']) {
    if (key in error) {
      const value = error[key];
      Object.defineProperty(clean, key, { value, enumerable: Object.prototype.propertyIsEnumerable.call(error, key),
        writable: true, configurable: true });
    }
  }
  if (types.isNativeError(clean.cause)) clean.cause = withoutStack(clean.cause, workspace);
  return clean;
}

function escapeTap(text) {
  return text.replace(/[\b\f\t\n\r\v]/g, char => JSON.stringify(char).slice(1, -1))
    .replaceAll('\\', '\\\\').replaceAll('#', '\\#');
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
    if (type === 'test:pass') {
      let line = '    '.repeat(data.nesting) + 'ok ' + data.testNumber;
      if (data.name) line += ' - ' + escapeTap(data.name);
      for (const [key, label] of [['skip', 'SKIP'], ['todo', 'TODO'], ['expectFailure', 'EXPECTED FAILURE']]) {
        if (data[key] === undefined) continue;
        line += ' # ' + label;
        if (typeof data[key] === 'string' && (data[key] || key === 'expectFailure')) line += ' ' + escapeTap(data[key]);
        break;
      }
      yield line + '\n';
    } else if (type === 'test:plan') {
      yield '    '.repeat(data.nesting) + '1..' + data.count + '\n';
    } else if (type === 'test:diagnostic' || type === 'test:log') {
      yield '    '.repeat(data.nesting) + '# ' + escapeTap(data.message) + '\n';
    } else if (type === 'test:fail' || type === 'test:coverage') {
      // Keep Node's assertion-value and coverage formatting, using only reporter events.
      const record = type === 'test:fail'
        ? { type, data: { ...data, file: undefined, details: { error: withoutStack(data.details.error, workspace) } } }
        : event;
      let header = true;
      for await (const chunk of tap([record])) {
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
  import { types } from 'node:util';
` + implementation;

export const renderTests = new Function('tap', 'types', 'sep', 'pathToFileURL',
  implementation + '\nreturn renderTests;')(tap, types, sep, pathToFileURL) as (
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
