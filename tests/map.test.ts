import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const map = (...args: string[]) => execFileSync(process.execPath, ['scripts/map.mjs', ...args], { encoding: 'utf8' });

test('code map links concepts, imports, fixtures, tools and real test declarations to current source', () => {
  const { nodes, edges } = JSON.parse(map('--json')) as {
    nodes: { id: string; kind: string; file?: string; line?: number }[];
    edges: { from: string; relation: string; to: string }[];
  };
  const ids = new Set(nodes.map(node => node.id));
  assert.equal(ids.size, nodes.length);
  for (const { from, to } of edges) assert.ok(ids.has(from) && ids.has(to));
  const has = (from: string, relation: string, to: string) =>
    edges.some(edge => edge.from === from && edge.relation === relation && edge.to === to);
  assert.ok(has('src/cli/index.ts', 'importsName', 'src/harness/runner.ts#runEval'));
  assert.ok(has('web/src/main.tsx', 'imports', 'src/harness/diff.ts'));
  assert.ok(has('fixtures', 'includes', 'src/tasks/suite.ts#async-dag-scheduler'));
  assert.ok(has('execution', 'implementedBy', 'src/harness/tools.ts#run_tests'));
  assert.ok(edges.some(edge => edge.from === 'verification' && edge.relation === 'relatedTest' &&
    edge.to.startsWith('tests/harness.test.ts#')));
  // Ignore fixture test calls embedded inside template strings.
  assert.ok(!ids.has('tests/harness.test.ts#following result'));
  const reporter = nodes.find(node => node.id === 'src/harness/test-reporter.ts#describeFailure');
  assert.ok(reporter?.file && reporter.line);
  assert.match(readFileSync(reporter.file, 'utf8').split('\n')[reporter.line - 1], /function describeFailure/);
});

test('code map finds directed paths and reverse dependencies', () => {
  assert.match(map('--path', 'rerun', 'reporting'), /^rerun .*scripted .*reporting\n$/);
  assert.match(map('runEval'), /← importsName  src\/server\/index.ts/);
});
