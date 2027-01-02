import { AssertionError } from 'node:assert';
import { sep } from 'node:path';
import { tap, type TestEvent } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { inspect, types } from 'node:util';

type Summary = Extract<TestEvent, { type: 'test:summary' }>['data'];
export type ReportRecord = { result: string } | { canonical: string } | { unverified: string } | { authored: string };

// The same module is embedded in loader-free workers and permission-limited children.
const implementation = String.raw`
const loadBuiltin = process.getBuiltinModule.bind(process);
const nativeStack = Object.getOwnPropertyDescriptor(new Error(), 'stack');
const prepareStackTrace = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.value;
const constructors = [Object, Array, Map, Set, RegExp, Date, Error, TypeError, RangeError, SyntaxError,
  ReferenceError, URIError, EvalError, AggregateError, AssertionError];
function capturePrototypes(constructors) {
  return new Map(constructors.map(ctor => {
    const proto = ctor.prototype;
    return [proto, [Reflect.getPrototypeOf(proto), Object.getOwnPropertyDescriptors(proto), ctor.name]];
  }));
}
const prototypes = capturePrototypes(constructors);
const weakDeref = WeakRef.prototype.deref;
const unregister = FinalizationRegistry.prototype.unregister;
const unusedToken = {};
const intrinsicBrandProbes = [
  [URL.prototype, 'href'], [URLSearchParams.prototype, 'size'], [Intl.Locale.prototype, 'baseName'],
  [AbortController.prototype, 'signal'], [AbortSignal.prototype, 'aborted'],
  ...Object.values(Object.getOwnPropertyDescriptors(Intl)).flatMap(({ value }) =>
    value?.prototype ? [[value.prototype, 'resolvedOptions']] : []),
].flatMap(([proto, key]) => {
  const descriptor = Object.getOwnPropertyDescriptor(proto, key);
  const probe = descriptor?.get ?? descriptor?.value;
  return typeof probe === 'function' ? [Function.prototype.call.bind(probe)] : [];
});
let headersInspect;
function captureHeadersProbe() {
  headersInspect ??= Function.prototype.call.bind(Headers.prototype[inspect.custom]);
}
const clone = structuredClone;
function cloneableOwnData(value, keys) {
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable) continue;
    if (!Object.hasOwn(descriptor, 'value')) return false;
    const field = descriptor.value;
    if (field !== null && (typeof field === 'object' || typeof field === 'function' || typeof field === 'symbol')) return false;
  }
  return true;
}
function unsupportedBrand(value, keys) {
  if (types.isBoxedPrimitive(value) || types.isPromise(value) || types.isAnyArrayBuffer(value) ||
      types.isArrayBufferView(value) || types.isWeakMap(value) || types.isWeakSet(value) ||
      types.isMapIterator(value) || types.isSetIterator(value) || types.isGeneratorObject(value) ||
      types.isArgumentsObject(value) || types.isModuleNamespaceObject(value) || types.isExternal(value) ||
      types.isKeyObject(value) || types.isCryptoKey(value)) return true;
  if (cloneableOwnData(value, keys)) {
    try {
      const copied = clone(value);
      if (!copied || Reflect.getPrototypeOf(copied) !== Object.prototype) return true;
    } catch { return true; }
  }
  for (const probe of intrinsicBrandProbes) {
    try { probe(value); return true; } catch {}
  }
  try { weakDeref.call(value); return true; } catch {}
  try { unregister.call(value, unusedToken); return true; } catch {}
  try {
    captureHeadersProbe();
    headersInspect(value, -1, { depth: -1, customInspect: false, maxArrayLength: 0, maxStringLength: 0 });
    return true;
  } catch { return false; }
}
// Inspect every live descriptor, including symbols, without building a second
// descriptor map or enumerating each descriptor's fixed set of fields.
const readDescriptor = Object.getOwnPropertyDescriptor;
function unchangedPrototype(proto, table) {
  if (proto === null) return true;
  const original = table.get(proto);
  if (!original) return false;
  const [parent, before] = original;
  if (Reflect.getPrototypeOf(proto) !== parent) return false;
  const keys = Reflect.ownKeys(before);
  if (keys.length !== Reflect.ownKeys(proto).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const a = before[key], b = readDescriptor(proto, key);
    if (!b || a.enumerable !== b.enumerable || a.configurable !== b.configurable) return false;
    if (Object.hasOwn(a, 'value')) {
      if (!Object.hasOwn(b, 'value') || a.writable !== b.writable || !Object.is(a.value, b.value)) return false;
    } else if (Object.hasOwn(b, 'value') || a.get !== b.get || a.set !== b.set) return false;
  }
  return unchangedPrototype(parent, table);
}

function isTestWrapper(value, proto) {
  if (!proto || types.isProxy(proto) || Reflect.getPrototypeOf(proto) !== Error.prototype ||
      Object.getOwnPropertyDescriptor(value, 'code')?.value !== 'ERR_TEST_FAILURE') return false;
  const descriptors = Object.getOwnPropertyDescriptors(proto);
  const keys = Reflect.ownKeys(descriptors);
  const nodeError = keys.find(key => typeof key === 'symbol' && key.description === 'kIsNodeError');
  return keys.length === 3 && !!nodeError && typeof descriptors.toString?.value === 'function' &&
    typeof descriptors.constructor?.get === 'function' && typeof descriptors[nodeError].get === 'function' &&
    keys.every(key => !descriptors[key].enumerable);
}

function matchesGeneratedMessage(message, actual, expected, operator, diff, allowed) {
  if (typeof operator !== 'string' || (diff !== undefined && diff !== 'simple' && diff !== 'full')) return false;
  const seen = new WeakSet();
  let remaining = 512;
  const safeToInspect = (value, depth = 0) => {
    if (--remaining < 0 || depth > 40 || typeof value === 'function' || types.isProxy(value)) return false;
    if (typeof value === 'string') return value.length <= 8192;
    if (value === null || typeof value !== 'object' || seen.has(value)) return true;
    const proto = Reflect.getPrototypeOf(value);
    const nativeError = types.isNativeError(value);
    if (!unchangedPrototype(proto, allowed)) return false;
    if (proto === null || allowed.get(proto)?.[2] === 'Object') {
      if (nativeError || types.isArgumentsObject(value) || types.isModuleNamespaceObject(value)) return false;
    } else if (!(allowed.get(proto)?.[2] === 'Array' && Array.isArray(value)) &&
      !(nativeError && prototypes.has(proto) && proto !== Array.prototype)) return false;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if ('value' in descriptor) {
        if (!safeToInspect(descriptor.value, depth + 1)) return false;
      } else if (!(nativeError && key === 'stack' && !descriptor.enumerable &&
        descriptor.get === nativeStack?.get && descriptor.set === nativeStack?.set)) return false;
    }
    return true;
  };
  try {
    if (Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.value !== prepareStackTrace ||
        typeof Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')?.value !== 'number') return false;
    if (![...prototypes.keys()].every(proto => unchangedPrototype(proto, prototypes))) return false;
    return safeToInspect(actual) && safeToInspect(expected) &&
      new AssertionError({ actual, expected, operator, diff }).message === message;
  } catch {
    return false;
  }
}

function describeFailure(error, workspace, nesting, record, allowed) {
  const unreadable = Symbol('unreadable');
  const safely = (read, fallback = unreadable) => {
    try { return read(); } catch { return fallback; }
  };
  const read = (value, key) => value !== null && typeof value === 'object' && !types.isProxy(value)
    ? safely(() => Reflect.get(value, key)) : unreadable;
  const seen = new WeakMap();
  const symbols = new Map();
  const tags = new WeakMap();
  const normalizedPaths = new WeakMap();
  const reasons = new Set();
  let remaining = 512, reference = 0, derived = 0;
  const fields = ['name', 'message', 'code', 'url', 'actual', 'expected', 'operator', 'generatedMessage', 'failureType', 'diff', 'cause', 'errors'];
  const isObject = value => value !== null && typeof value === 'object';
  const display = value => inspect(value, { colors: false, customInspect: false, depth: Infinity,
    maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: 80 });
  const tag = (value, kind) => { tags.set(value, kind); return value; };
  const marker = (text, detail = true) => {
    if (!text.startsWith('[Reference #') && text !== '[Symbol value]') reasons.add(text);
    return tag({ '[Diagnostic]': text, ...(detail === true ? {} : { detail }) }, 'marker');
  };
  const symbolName = value => {
    const registry = Symbol.keyFor(value);
    if (registry !== undefined) return 'global ' + JSON.stringify(registry);
    if (!symbols.has(value)) symbols.set(value, symbols.size + 1);
    // Local identity is relative to this graph, not comparable across processes.
    reasons.add('local symbol identity');
    return 'local ' + symbols.get(value) + ' ' + JSON.stringify(value.description);
  };
  const keyName = key => typeof key === 'symbol' ? '[Symbol key] ' + symbolName(key) :
    key.startsWith('[') ? '[' + key : key;
  const projectBranch = (item, depth, siblings) => {
    const reserve = Math.min(remaining >> 1, siblings * 16);
    remaining -= reserve;
    const result = project(item, depth);
    remaining += reserve;
    return result;
  };
  const project = (value, depth = 0, pathParts) => {
    try { return projectValue(value, depth, pathParts); }
    catch { derived++; return marker('[Unreadable value]'); }
  };
  const projectValue = (value, depth, pathParts) => {
    if (--remaining < 0 || depth > 40) { derived++; return marker('[Diagnostic limit]'); }
    if (value === unreadable) { derived++; return marker('[Unreadable property]'); }
    if (typeof value === 'symbol') return marker('[Symbol value]', symbolName(value));
    if (typeof value === 'function') return marker('[Function]');
    if (!isObject(value)) {
      if (typeof value !== 'string' || value.length <= 8192) return value;
      derived++;
      const truncated = marker('[String truncated]', {
        prefix: value.slice(0, 8192), length: value.length,
        digest: loadBuiltin('node:crypto').createHash('sha256')
          .update(pathParts ? JSON.stringify(pathParts) : value, 'utf16le').digest('hex'),
      });
      return pathParts ? tag(truncated, 'truncated workspace path') : truncated;
    }
    if (types.isProxy(value)) { derived++; return marker('[Proxy not inspected]'); }
    if (seen.has(value)) { derived++; return marker('[Reference #' + seen.get(value) + ']'); }
    seen.set(value, ++reference);
    const result = Object.create(null);
    const isError = types.isNativeError(value);
    const array = Array.isArray(value), map = types.isMap(value), set = types.isSet(value);
    const regexp = types.isRegExp(value), date = types.isDate(value);
    const kind = array ? 'Array' : map ? 'Map' : set ? 'Set' : regexp ? 'RegExp' : date ? 'Date' : '';
    const proto = safely(() => Reflect.getPrototypeOf(value));
    const expected = allowed.get(proto)?.[2];
    const checkPrototype = () => unchangedPrototype(proto, allowed) ||
      (value === error && isError && isTestWrapper(value, proto) && unchangedPrototype(Error.prototype, allowed));
    const own = safely(() => Reflect.ownKeys(value));
    const keys = own === unreadable ? [] : own;
    const supported = kind ? expected === kind : isError ? !!expected && expected.endsWith('Error') ||
      (value === error && isTestWrapper(value, proto)) :
      expected === 'Object' && own !== unreadable && checkPrototype() && !unsupportedBrand(value, keys);
    if (!supported || !checkPrototype()) reasons.add('unsupported object prototype or brand');
    const ctor = proto && read(proto, 'constructor');
    const label = typeof ctor === 'function' && !types.isProxy(ctor) ? safely(() => Reflect.get(ctor, 'name')) : '';
    const name = typeof label === 'string' ? label : '';
    if (!kind) tag(result, isError ? ['error', name] : proto === null ? 'null prototype' : 'object');
    if (kind && (label !== name || ctor === unreadable || types.isProxy(ctor))) result['[Constructor name]'] = marker('[Unreadable property]');
    if (kind && name && name !== kind || isError && !['Error', 'AggregateError', 'AssertionError', 'TypeError', 'RangeError',
      'SyntaxError', 'ReferenceError', 'URIError', 'EvalError'].includes(name)) reasons.add('unsupported subclass state');
    if (isError || map || set || regexp || date || array && name && name !== 'Array') derived++;
    const entries = [];
    if (map || set) {
      const iterator = map ? Map.prototype.entries.call(value) : Set.prototype.values.call(value);
      for (const entry of iterator) {
        if (remaining <= 0) { entries.push(marker('[Diagnostic limit]')); break; }
        entries.push(map ? [project(entry[0], depth + 1), project(entry[1], depth + 1)] : project(entry, depth + 1));
      }
    }
    if (own === unreadable) result['[Own properties]'] = marker('[Unreadable property]');
    const code = isError ? read(value, 'code') : undefined;
    let regenerate = false, visited = 0;
    let deferred, assertions, message;
    for (const key of isError ? new Set([...fields, ...keys]) : keys) {
      if (isError && key === 'stack' || array && key === 'length') continue;
      if (remaining <= 0 || ++visited > 512) { result['[Diagnostic limit]'] = marker('[Diagnostic limit]'); derived++; break; }
      const item = key === 'code' && isError ? code : read(value, key);
      if (isError && fields.includes(key) && item === undefined && !keys.includes(key)) continue;
      if (isError && (key === 'actual' || key === 'expected')) {
        (assertions ??= []).push([key, item]);
        continue;
      }
      if (isError && isObject(item)) {
        (deferred ??= []).push([key, item]);
        continue;
      }
      if (code === 'ERR_ASSERTION' && key === 'message' && typeof item === 'string') {
        message = item;
        continue;
      }
      let normalized = item, pathParts;
      if (workspace && code === 'ERR_MODULE_NOT_FOUND' && typeof item === 'string') {
        const prefix = workspace + sep;
        const path = key === 'message' ? prefix : key === 'url' ? pathToFileURL(prefix).href : undefined;
        if (path && (key === 'message' ? item.includes(path) : item.startsWith(path))) {
          pathParts = key === 'message' ? item.split(path) : ['', item.slice(path.length)];
          normalized = pathParts.join(key === 'message' ? '<workspace>' + sep : 'file://<workspace>/');
        }
      }
      const projected = project(normalized, depth + 1, pathParts);
      if (pathParts && typeof projected === 'string') {
        let paths = normalizedPaths.get(result);
        if (!paths) normalizedPaths.set(result, paths = new Map());
        paths.set(key, pathParts);
      }
      result[keyName(key)] = projected;
    }
    if (assertions) {
      const previous = derived;
      for (const [index, [key, item]] of assertions.entries()) {
        if (remaining <= 0) { result[key] = marker('[Diagnostic limit]'); derived++; continue; }
        result[key] = projectBranch(item, depth + 1,
          assertions.length - index - 1 + (deferred?.length ?? 0) + Number(message !== undefined));
      }
      regenerate = derived !== previous;
    }
    if (supported && !checkPrototype()) reasons.add('unsupported object prototype or brand');
    if (isError) {
      if (message !== undefined) {
        const authentic = () => {
          const actual = assertions?.find(([key]) => key === 'actual')?.[1];
          const expected = assertions?.find(([key]) => key === 'expected')?.[1];
          return result.generatedMessage === true && name === 'AssertionError' &&
            matchesGeneratedMessage(message, actual, expected, result.operator, result.diff, allowed);
        };
        if (regenerate && result.generatedMessage === true) {
          if (!authentic()) {
            reasons.add('assertion message does not match reproducible generated text');
            record({ authored: message });
          }
          message = 'Assertion failed';
        } else if (message.endsWith('\n') &&
          ['deepStrictEqual', 'strictEqual', 'partialDeepStrictEqual'].includes(result.operator)) {
          const header = '\n+ actual - expected';
          for (let start = message.lastIndexOf(header); start >= 0;
            start = start === 0 ? -1 : message.lastIndexOf(header, start - 1)) {
            const suffix = message.slice(start + header.length);
            if (/^(?:\n\.\.\. Skipped lines)?\n\n/.test(suffix) && /^[+-] /m.test(suffix)) {
              if (authentic()) break;
              reasons.add('assertion message contains an unauthenticated diff');
              record({ authored: message });
              if (regenerate) message = message.slice(0, start);
              break;
            }
          }
        }
        result.message = project(message, depth + 1);
      }
      if (deferred) for (const [index, [key, item]] of deferred.entries()) {
        if (remaining <= 0) { result['[Diagnostic limit]'] = marker('[Diagnostic limit]'); derived++; break; }
        result[keyName(key)] = projectBranch(item, depth + 1, deferred.length - index - 1);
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
        return tag({ [name || kind]: result }, 'sparse array');
      }
      return tag(name && name !== 'Array' ? { [name]: result } : result, 'array properties');
    }
    if (map || set) return tag({ [name || kind]: { entries, properties: result } }, kind);
    if (regexp) {
      const readIntrinsic = key => Object.getOwnPropertyDescriptor(RegExp.prototype, key).get.call(value);
      const source = project(safely(() => readIntrinsic('source')), depth + 1);
      const flags = project(safely(() => {
        const letters = [['hasIndices', 'd'], ['global', 'g'], ['ignoreCase', 'i'], ['multiline', 'm'],
          ['dotAll', 's'], ['unicode', 'u'], ['unicodeSets', 'v'], ['sticky', 'y']];
        return letters.filter(([key]) => readIntrinsic(key)).map(([, letter]) => letter).join('');
      }), depth + 1);
      return tag({ [name || kind]: { source, flags, properties: result } }, kind);
    }
    if (date) return tag({ [name || kind]: { time: project(safely(() => Date.prototype.getTime.call(value)), depth + 1), properties: result } }, kind);
    return result;
  };

  const wrapper = project(error);
  const unwrap = wrapper?.code === 'ERR_TEST_FAILURE' &&
    ['testCodeFailure', 'hookFailed', 'uncaughtException', 'unhandledRejection'].includes(wrapper.failureType);
  const details = unwrap ? wrapper.cause : wrapper;
  const encode = value => {
    if (isObject(value)) return [tags.get(value) ?? (Array.isArray(value) ? 'array' : 'record'),
      Object.entries(value).map(([key, item]) => [key, normalizedPaths.get(value)?.has(key)
        ? ['workspace path', normalizedPaths.get(value).get(key)] : encode(item)])];
    return [typeof value, typeof value === 'number' && Object.is(value, -0) ? '-0' : String(value)];
  };
  if (unwrap) {
    const { message, ...fields } = wrapper;
    record({ canonical: JSON.stringify(['test runner failure', encode(fields)]) });
  } else {
    record({ canonical: JSON.stringify(encode(wrapper)) });
  }
  for (const reason of reasons) record({ unverified: reason });
  const data = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : { message: details };
  const indent = '    '.repeat(nesting) + '  ';
  const lines = [indent + '---'];
  const field = (key, value, prefix = indent, expand = false) => {
    if (value === undefined) return;
    if (!/^(?:[\w.-]+|-)$/u.test(key)) key = JSON.stringify(key);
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
  if (Object.hasOwn(data, 'failureType') && data !== wrapper) field('failureType', data.failureType);
  const extra = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (!fields.includes(key) || key === 'cause' || key === 'errors' ||
      (key === 'diff' || key === 'generatedMessage') && (data.code !== 'ERR_ASSERTION' || key === 'diff' &&
        value !== 'simple' && value !== 'full' || key === 'generatedMessage' && typeof value !== 'boolean')) extra[key] = value;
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

async function* renderTests(source, reportSummary, log, workspace, record = () => {}, extraPrototypes) {
  const allowed = extraPrototypes ? new Map([...prototypes, ...extraPrototypes]) : prototypes;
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
      record({ result: counts.map(message => '# ' + message + '\n').join('') });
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
      record({ result: line + '\n' });
      const identity = [data.testNumber, data.nesting, data.name, data.skip, data.todo, data.expectFailure, type];
      record({ canonical: JSON.stringify(identity) });
      yield line + '\n';
      if (type === 'test:fail') {
        let description;
        try { description = describeFailure(data.details.error, workspace, data.nesting, record, allowed); }
        catch {
          record({ unverified: 'unavailable error description' });
          description = '    '.repeat(data.nesting) + '# [Unavailable error description]\n';
        }
        yield description;
      }
    } else if (type === 'test:plan') {
      const plan = '    '.repeat(data.nesting) + '1..' + data.count + '\n';
      record({ result: plan });
      yield plan;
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

type PrototypeTable = ReadonlyMap<object, readonly [object | null, PropertyDescriptorMap, string]>;
export const { renderTests, capturePrototypes } = new Function('tap', 'types', 'sep', 'pathToFileURL', 'inspect', 'AssertionError',
  implementation + '\nreturn { renderTests, capturePrototypes };')(tap, types, sep, pathToFileURL, inspect, AssertionError) as {
  capturePrototypes: (constructors: Function[]) => PrototypeTable;
  renderTests: (
  source: AsyncIterable<TestEvent>, summary: (value: Summary) => void,
  log: (channel: 'stdout' | 'stderr', text: string) => void, workspace?: string, record?: (value: ReportRecord) => void,
  extraPrototypes?: PrototypeTable,
  ) => AsyncIterable<string>;
};

export const childReporter = 'data:text/javascript,' + encodeURIComponent(reporterSource + String.raw`
  captureHeadersProbe();
  import { writeSync } from 'node:fs';
  export default async function* (source) {
    for await (const chunk of renderTests(source, ({counts}) => {
      writeSync(4, JSON.stringify(counts.tests > 0 && counts.passed === counts.tests && counts.failed === 0) + '\n');
    }, (channel, message) => writeSync(channel === 'stdout' ? 1 : 2, message), process.cwd(),
    value => writeSync(4, JSON.stringify(value) + '\n'))) writeSync(3, chunk);
  }
`);
