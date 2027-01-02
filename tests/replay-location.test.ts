import assert from 'node:assert/strict';
import test from 'node:test';
import { configs } from '../src/harness/runner.js';
import { providerLabel } from '../web/src/provider.js';
import { readReplayLocation, replayNavigationSearch, replaySearch } from '../web/src/replay-location.js';
import { runOptionLabel } from '../web/src/run-label.js';

test('replay URLs round-trip both runs, the view, task and one-based turn', () => {
  const state = { runA: 'user-run', runB: 'another-run', view: 'diff', task: 'json-patch-rfc6902', turn: 4 } as const;
  const search = replaySearch('?flag=keep&turn=2', state);
  assert.deepEqual(readReplayLocation(search), state);
  assert.equal(new URLSearchParams(search).get('flag'), 'keep');
  assert.equal(new URLSearchParams(search).getAll('turn').length, 1);
  assert.equal(readReplayLocation(replaySearch(search, { ...state, runB: '', task: '' })).task, '');
});

test('missing or malformed replay URL values default safely', () => {
  assert.deepEqual(readReplayLocation(''), { runA: '', runB: '', view: 'overview', task: '', turn: 1 });
  for (const turn of ['-1', '0', '2.5', '3abc', '99999999999999999999999']) {
    assert.equal(readReplayLocation('?view=future&turn=' + turn).turn, 1);
    assert.equal(readReplayLocation('?view=future&turn=' + turn).view, 'overview');
  }
});

test('provider labels distinguish local fixtures from live and support legacy recordings', () => {
  assert.equal(configs['baseline-grep-v1'].provider, 'scripted-replay');
  assert.equal(providerLabel(configs['baseline-grep-v1']), 'Local fixture');
  assert.equal(providerLabel({ ...configs['ast-lsp-v2'], provider: undefined }), 'Local fixture');
  assert.equal(providerLabel(configs['openai-compatible']), 'Live LLM');
  assert.equal(providerLabel({ ...configs['openai-compatible'], provider: undefined }), 'Live LLM');
  assert.equal(providerLabel(undefined), undefined);
});

test('the chosen attempt is linkable and omitted for the first attempt', () => {
  const state = { ...readReplayLocation('?runA=a&runB=b&view=diff&task=x&turn=2'), attemptB: 3 };
  const search = replaySearch('', state);
  assert.deepEqual(readReplayLocation(search), state);
  const { attemptB, ...first } = state;
  assert.equal(new URLSearchParams(replaySearch(search, first)).has('attemptB'), false);
  assert.equal(new URLSearchParams(replaySearch(search, { ...state, attemptB: 1 })).has('attemptB'), false);
  assert.equal(readReplayLocation('?attemptA=0&attemptB=x').attemptA, undefined);
});

test('only view or task navigation produces a new replay history URL', () => {
  const state = readReplayLocation('?flag=keep&runA=a&runB=b&view=diff&task=lru-ttl-cache&turn=4');
  const search = replaySearch('?flag=keep', state);
  assert.equal(replayNavigationSearch(search, { ...state, turn: 6 }), undefined);
  assert.equal(replayNavigationSearch(search, { ...state, runB: 'new-run' }), undefined);
  assert.equal(replayNavigationSearch('', readReplayLocation('')), undefined);
  for (const next of [{ ...state, view: 'overview' as const }, { ...state, task: 'cron-next-run', turn: 1 }]) {
    const navigation = replayNavigationSearch(search, next)!;
    assert.deepEqual(readReplayLocation(navigation), next);
    assert.equal(new URLSearchParams(navigation).get('flag'), 'keep');
  }
});

test('run labels prioritize the agent and score and shorten generated ids', () => {
  const config = configs['ast-lsp-v2'];
  const run = { config, createdAt: '', passedCount: 7, taskCount: 8, attemptCount: 8 };
  assert.equal(runOptionLabel({ ...run, id: config.id + '-a1b2c3d4-abcd-abcd-abcd-abcdef012345' }), 'AST + Diagnostics · 7/8 · a1b2c3');
  assert.equal(runOptionLabel({ ...run, id: 'five', passedCount: 33, attemptCount: 40 }), 'AST + Diagnostics · 33/40 (8 tasks × 5) · five');
  assert.equal(runOptionLabel({ ...run, id: config.id }), 'AST + Diagnostics · 7/8 · Demo');
  assert.equal(runOptionLabel({ ...run, id: 'comparison-2', passedCount: 0, taskCount: 0, attemptCount: 0 }), 'AST + Diagnostics · 0/0 · comparison-2');
});
