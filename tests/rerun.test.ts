import assert from 'node:assert/strict';
import test from 'node:test';
import { rerunConfig } from '../web/src/rerun.js';

test('web re-runs preserve scripted configs and start empty workspaces with AST', () => {
  assert.equal(rerunConfig('baseline-grep-v1', false), 'baseline-grep-v1');
  assert.equal(rerunConfig('ast-lsp-v2', false), 'ast-lsp-v2');
  assert.equal(rerunConfig(undefined, true), 'ast-lsp-v2');
});

test('web re-runs do not substitute a scripted config for an unsupported recording', () => {
  assert.equal(rerunConfig('openai-compatible', false), undefined);
  assert.equal(rerunConfig('external-provider', false), undefined);
  assert.equal(rerunConfig(undefined, false), undefined);
});
