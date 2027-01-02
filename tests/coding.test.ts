import assert from 'node:assert/strict';
import test from 'node:test';
import { codingChallenges, repairs } from '../src/bench/coding/index.js';
import { Workspace } from '../src/harness/tools.js';
import { difficulties } from '../src/bench/types.js';

test('coding has twenty distinct challenges per difficulty', () => {
  const all = difficulties.flatMap(codingChallenges);
  for (const difficulty of difficulties) assert.equal(codingChallenges(difficulty).length, 20, difficulty);
  for (const key of ['id', 'title', 'prompt'] as const) assert.equal(new Set(all.map(item => item[key])).size, all.length, key);
  assert.equal(new Set(all.map(item => item.files['main.mjs'])).size, all.length);
});

for (const difficulty of difficulties) {
  test(difficulty + ' repairs accept the solution and reject the broken module and the shortcut', async () => {
    const challenges = new Map(codingChallenges(difficulty).map(item => [item.id, item]));
    const problems: string[] = [], queue = [...repairs[difficulty]];
    const check = async () => {
      for (let repair = queue.shift(); repair; repair = queue.shift()) {
        const challenge = challenges.get(repair.id)!;
        const run = async (code: string) => {
          const workspace = await Workspace.create({ ...challenge, description: challenge.prompt });
          try {
            if (code !== repair.source) {
              const edit = await workspace.run('apply_edit', { file: 'main.mjs', match: repair.source, replacement: code });
              assert.equal(edit.exitCode, 0, edit.output);
            }
            const visible = await workspace.run('run_tests', {});
            const hidden = await workspace.score((challenge.expect as { tests: string }).tests);
            return { visible: visible.testStatus === 'passed', hidden: hidden.passed, output: visible.output + hidden.output };
          } finally { await workspace.close(); }
        };
        const [broken, solved, shortcut] = [await run(repair.source), await run(repair.solution), await run(repair.shortcut)];
        // Every failure must come from an assertion or the code, never from a test that cannot load.
        for (const { output } of [broken, shortcut]) if (/SyntaxError|ERR_MODULE|timed out/.test(output)) problems.push(repair.id + ' did not run: ' + output);
        if (broken.visible) problems.push(repair.id + ': the broken module passes the visible tests');
        if (broken.hidden) problems.push(repair.id + ': the broken module passes the hidden tests');
        if (!solved.visible || !solved.hidden) problems.push(repair.id + ': the solution fails: ' + solved.output);
        if (!shortcut.visible) problems.push(repair.id + ': the shortcut fails the visible tests: ' + shortcut.output);
        if (shortcut.hidden) problems.push(repair.id + ': the shortcut passes the hidden tests');
      }
    };
    await Promise.all([check(), check(), check()]);
    assert.deepEqual(problems, []);
  });
}
