import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestEvent } from 'node:test/reporters';
import { types } from 'node:util';
import vm from 'node:vm';
import { capturePrototypes, renderTests, type ReportRecord } from './test-reporter.js';

const timeout = 1000;
const invoke = new vm.Script('fixtureCurrentTest()', { filename: 'fixture-vm' });

// Only the source shapes used by the audited bundled fixtures belong here.
export function compileFixture(source: string, filename: string) {
  const imports = new Map([
    ["import test from 'node:test';", 'const test = fixtureTest;'],
    ["import assert from 'node:assert/strict';", 'const assert = fixtureAssert;'],
    ["import path from 'node:path';", 'const path = fixturePath;'],
    ["import ts from 'typescript';", 'const ts = undefined;'],
  ]);
  const script = source.replace(/^import .*;$/gm, line => {
    const builtin = imports.get(line);
    if (builtin) return builtin;
    const local = /^import \{ (\w+) \} from '\.\/main\.mjs';$/.exec(line);
    if (local) return 'const { ' + local[1] + ' } = fixtureMain;';
    throw new Error('Unsupported fixture import');
  });
  const exports: string[] = [];
  const body = script.replace(/^export ((?:async )?function|class) (\w+)/gm, (_, kind, name) => {
    exports.push(name);
    return kind + ' ' + name;
  });
  return new vm.Script('(function () {\n"use strict";\n' + body +
    '\nreturn { ' + exports.join(', ') + ' };\n})()', { filename });
}

// Only the audited JSON Patch documents cross this bridge. Native structuredClone
// produces host objects. Re-home the fresh clone before strict assertions inspect it.
function cloneDocument(input: unknown, objectProto: object, arrayProto: object) {
  const copy = structuredClone(input);
  const seen = new Set<object>();
  function adopt(value: unknown) {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const array = Array.isArray(value);
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
      throw new Error('Unsupported fixture clone');
    }
    Object.setPrototypeOf(value, array ? arrayProto : objectProto);
    for (const child of Object.values(value)) adopt(child);
  }
  adopt(copy);
  return copy;
}

type FixtureAdapter = 'json-patch' | ((file: string, source: string) => string[]);

export async function runFixture(source: string, tests: string, adapter?: FixtureAdapter) {
  const cases: { name: string; run: () => unknown }[] = [];
  const context = vm.createContext({
    fixtureAssert: assert,
    fixtureTest: (name: string, run: () => unknown) => {
      if (typeof name !== 'string' || typeof run !== 'function') throw new Error('Unsupported test signature');
      cases.push({ name, run });
    },
  });
  const constructors: [ObjectConstructor, ArrayConstructor, ...Function[]] = vm.runInContext(
    '[Object, Array, Map, Set, RegExp, Date, Error, TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, AggregateError]', context);
  const prototypes = capturePrototypes(constructors);
  const [realmObject, realmArray] = constructors;
  let adapterFailed = false;
  if (adapter === 'json-patch') {
    context.structuredClone = (input: unknown) => {
      try { return cloneDocument(input, realmObject.prototype, realmArray.prototype); }
      catch (error) { adapterFailed = true; throw error; }
    };
  } else if (adapter) {
    const { dirname, join, normalize } = path.posix;
    context.fixturePath = { posix: { dirname, join, normalize } };
    // The subsequent .map must create an array in the test's own realm.
    context.fixtureImportSpecifiers = (file: string, source: string) => {
      try { return realmArray.from(adapter(file, source)); }
      catch (error) { adapterFailed = true; throw error; }
    };
  }
  context.fixtureMain = compileFixture(source, 'main.mjs').runInContext(context, { timeout });
  compileFixture(tests, 'main.test.mjs').runInContext(context, { timeout });
  if (!cases.length) throw new Error('No supported fixture tests');
  const events: TestEvent[] = [];
  const record = (index: number, name: string, error?: Error & { cause: Error }) => {
    const test = { nesting: 0, testNumber: index + 1, name };
    events.push(error
      ? { type: 'test:fail', data: { ...test, details: { duration_ms: 0, error } } }
      : { type: 'test:pass', data: { ...test, details: { duration_ms: 0 } } });
  };
  let pass = 0;
  for (const [index, item] of cases.entries()) {
    context.fixtureCurrentTest = item.run;
    try {
      await invoke.runInContext(context, { timeout });
      record(index, item.name);
      pass++;
    } catch (error) {
      if (!types.isNativeError(error) || ('code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')) throw error;
      const failure = Object.assign(new Error(error.message, { cause: error }), {
        code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure',
      });
      record(index, item.name, failure as Error & { cause: Error });
    }
  }
  if (adapterFailed) throw new Error('Retry fixture with native APIs');
  const failed = cases.length - pass;
  const counts = { tests: cases.length, suites: 0, passed: pass, failed, cancelled: 0, skipped: 0, todo: 0, topLevel: cases.length };
  async function* entries(): AsyncIterable<TestEvent> {
    yield* events;
    yield { type: 'test:plan', data: { nesting: 0, count: cases.length } };
    for (const message of ['tests ' + counts.tests, 'suites 0', 'pass ' + pass, 'fail ' + failed,
      'cancelled 0', 'skipped 0', 'todo 0']) yield { type: 'test:diagnostic', data: { nesting: 0, level: 'info', message } };
    yield { type: 'test:summary', data: { counts, duration_ms: 0, success: !failed, file: undefined } };
  }
  const records: ReportRecord[] = [];
  let output = '';
  for await (const chunk of renderTests(entries(), () => {}, () => {}, undefined, value => records.push(value), prototypes)) output += chunk;
  return { exitCode: failed ? 1 : 0, testStatus: failed ? 'failed' as const : 'passed' as const, output: output.trimEnd(), records };
}
