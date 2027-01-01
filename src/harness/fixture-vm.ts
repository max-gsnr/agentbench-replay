import assert from 'node:assert/strict';
import type { TestEvent } from 'node:test/reporters';
import { types } from 'node:util';
import vm from 'node:vm';
import { renderTests } from './test-reporter.js';

const timeout = 1000;
const invoke = new vm.Script('fixtureCurrentTest()', { filename: 'fixture-vm' });

// Only the source shapes used by the audited bundled fixtures belong here.
export function compileFixture(source: string, filename: string) {
  const imports = new Map([
    ["import test from 'node:test';", 'const test = fixtureTest;'],
    ["import assert from 'node:assert/strict';", 'const assert = fixtureAssert;'],
    ["import path from 'node:path';", 'const path = undefined;'],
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

export async function runFixture(source: string, tests: string) {
  const cases: { name: string; run: () => unknown }[] = [];
  const context = vm.createContext({
    fixtureAssert: assert,
    fixtureTest: (name: string, run: () => unknown) => {
      if (typeof name !== 'string' || typeof run !== 'function') throw new Error('Unsupported test signature');
      cases.push({ name, run });
    },
  });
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
  const failed = cases.length - pass;
  async function* entries() { yield* events; }
  let output = '';
  for await (const chunk of renderTests(entries(), () => {}, () => {})) output += chunk;
  output += ['1..' + cases.length, '# tests ' + cases.length, '# suites 0', '# pass ' + pass, '# fail ' + failed,
    '# cancelled 0', '# skipped 0', '# todo 0'].join('\n');
  return { exitCode: failed ? 1 : 0, testStatus: failed ? 'failed' as const : 'passed' as const, output };
}
