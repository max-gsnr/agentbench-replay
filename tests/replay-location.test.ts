import assert from 'node:assert/strict';
import test from 'node:test';
import { configs } from '../src/harness/runner.js';
import { providerLabel } from '../web/src/provider.js';
import { readReplayLocation, replaySearch } from '../web/src/replay-location.js';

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
