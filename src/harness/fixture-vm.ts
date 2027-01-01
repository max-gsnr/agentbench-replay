import assert from 'node:assert/strict';
import vm from 'node:vm';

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
  const lines = ['TAP version 13'];
  let pass = 0;
  for (const [index, item] of cases.entries()) {
    const start = performance.now();
    context.fixtureCurrentTest = item.run;
    try {
      await invoke.runInContext(context, { timeout });
      lines.push('ok ' + (index + 1) + ' - ' + item.name, '  ---');
      pass++;
    } catch (error) {
      const detail = error as { name?: string; message?: string; code?: string } | null | undefined;
      if (detail?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      lines.push('not ok ' + (index + 1) + ' - ' + item.name, '  ---',
        '  error: ' + JSON.stringify(detail?.message ?? String(error)),
        '  name: ' + JSON.stringify(detail?.name ?? 'Error'));
    }
    lines.push('  duration_ms: ' + (performance.now() - start).toFixed(6), '  ...');
  }
  const failed = cases.length - pass;
  lines.push('1..' + cases.length, '# tests ' + cases.length, '# suites 0', '# pass ' + pass, '# fail ' + failed,
    '# cancelled 0', '# skipped 0', '# todo 0');
  return { exitCode: failed ? 1 : 0, testStatus: failed ? 'failed' as const : 'passed' as const, output: lines.join('\n') };
}
