import assert from 'node:assert/strict';
import test from 'node:test';
import { openAIProvider } from '../src/harness/providers.js';
import type { TraceTurn } from '../src/types.js';

test('provider history preserves public turns without sending replay-only evidence', async t => {
  for (const [key, value] of Object.entries({ OPENAI_API_KEY: 'test', OPENAI_BASE_URL: 'https://provider.invalid/v1/' })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    requests.push(JSON.parse(messages[1].content));
    const action = { tool: 'run_tests', thought: 'Check the edit', args: {} };
    return Response.json({ choices: [{ message: { content: JSON.stringify(action) } }] });
  });
  const task = { id: 'example', title: 'Example', description: 'Repair the fixture', files: {} };
  const visibleTask = { title: task.title, description: task.description };
  const edit: TraceTurn = {
    step: 1, thought: 'Update the source', context: [{ file: 'main.mjs', label: 'L1', content: 'old' }],
    tool: { name: 'apply_edit', args: { file: 'main.mjs', match: 'old', replacement: 'new' } },
    output: 'Updated main.mjs', exitCode: 0, diff: '-old\n+new', tokens: 12, cost: 0.000018, latencyMs: 1,
  };
  const result: TraceTurn = {
    step: 2, thought: 'Check the edit', context: [], tool: { name: 'run_tests', args: {} },
    output: 'not ok 1\n[output truncated]', exitCode: 1, testStatus: 'failed', tokens: 22, cost: 0.000033, latencyMs: 23,
  };
  const history: TraceTurn[] = [
    { ...edit, unverifiedReasons: ['replay-only reason'] },
    { ...result, outputSegments: ['private segment'], testOutput: {
      report: 'full report', stdout: 'extra output', stderr: '', incomplete: 'truncated', canonical: ['private record'],
    } },
  ];
  const before = structuredClone(history);
  const provider = openAIProvider();
  await provider(task, history.slice(0, 1));
  await provider(task, history);
  assert.deepEqual(requests, [{ task: visibleTask, turns: [edit] }, { task: visibleTask, turns: [edit, result] }]);
  assert.deepEqual(history, before);
});
