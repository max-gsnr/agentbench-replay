import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { suite, scriptedEdit } from '../tasks/suite.js';
import type { AgentConfig, ConfigId, EvalRun, EvalTask, TaskTrace, TraceTurn } from '../types.js';
import { openAIProvider, type AgentAction } from './providers.js';
import { prestartsTestWorker, Workspace } from './tools.js';

export const configs: Record<ConfigId, AgentConfig> = {
  'baseline-grep-v1': { id: 'baseline-grep-v1', provider: 'scripted-replay', label: 'Baseline · Grep', description: 'Scripted agent using line search and full-file reads.' },
  'ast-lsp-v2': { id: 'ast-lsp-v2', provider: 'scripted-replay', label: 'AST + Diagnostics', description: 'Scripted agent using syntax-tree retrieval and diagnostics.' },
  'openai-compatible': { id: 'openai-compatible', provider: 'openai-compatible', label: 'OpenAI-compatible', description: 'Optional live model using an OpenAI-compatible endpoint.' },
};

export function isConfig(value: unknown): value is ConfigId {
  return typeof value === 'string' && Object.hasOwn(configs, value);
}

export function selectTasks(ids?: string[]) {
  if (ids === undefined) return suite;
  if (!ids.length) throw new Error('Select at least one task');
  if (new Set(ids).size !== ids.length) throw new Error('Task IDs must be unique');
  return ids.map(id => {
    const found = suite.find(task => task.id === id);
    if (!found) throw new Error('Unknown task: ' + id);
    return found;
  });
}

const estimatedCost = 0.0000015;

async function runTask(task: EvalTask, config: ConfigId, provider?: ReturnType<typeof openAIProvider>): Promise<TaskTrace> {
  const workspace = await Workspace.create(task, config !== 'openai-compatible');
  const turns: TraceTurn[] = [];
  let passed = false;
  async function perform({ tool, args, thought, usage }: AgentAction, providerMs = 0) {
    if (tool === 'finish') return;
    const start = performance.now();
    const result = await workspace.run(tool, args);
    const tokens = usage ?? Math.ceil((JSON.stringify(args).length + thought.length + result.output.length) / 4);
    const { context = [], ...data } = result;
    turns.push({ step: turns.length + 1, thought, context, tool: { name: tool, args }, ...data,
      tokens, cost: tokens * estimatedCost, latencyMs: Math.round(performance.now() - start + providerMs) });
    if ((tool === 'apply_edit' && result.exitCode === 0) || tool === 'run_tests') passed = result.testStatus === 'passed';
  }

  try {
    await perform({ tool: 'list_files', args: {}, thought: 'Locate the starter source and the fixture tests.' });
    if (config === 'openai-compatible' && provider) {
      let lastTool: AgentAction['tool'] = 'list_files';
      for (let turn = 0; turn < 10; turn++) {
        const start = performance.now();
        const action = await provider(task, turns);
        const providerMs = performance.now() - start;
        if (action.tool === 'finish') {
          await perform({ ...action, tool: 'run_tests', args: {} }, providerMs);
          lastTool = 'run_tests';
          break;
        }
        await perform(action, providerMs);
        lastTool = action.tool;
      }
      if (lastTool !== 'run_tests') {
        await perform({ tool: 'run_tests', args: {}, thought: 'Verify the final workspace against the fixture.' });
      }
    } else if (config !== 'openai-compatible') {
      const plan = scriptedEdit(task.id, config);
      if (config === 'baseline-grep-v1') {
        await perform({ tool: 'grep_search', args: { query: plan.query }, thought: 'Find the relevant implementation by symbol name.' });
        await perform({ tool: 'read_file', args: { file: 'main.mjs' }, thought: 'Read the surrounding implementation before editing.' });
      } else {
        await perform({ tool: 'ast_chunk_search', args: { query: plan.query }, thought: 'Retrieve the complete declaration instead of isolated matching lines.' });
        await perform({ tool: 'read_file', args: { file: 'main.test.mjs' }, thought: 'Review the full behavior expected by the tests.' });
      }
      for (const edit of plan.edits) {
        await perform({ tool: 'apply_edit', args: { file: 'main.mjs', ...edit },
          thought: plan.partial ? 'Apply the first candidate fix; remaining edge cases will be checked by tests.' : 'Apply the targeted fix for the reported behavior.' });
      }
      if (config === 'ast-lsp-v2') {
        await perform({ tool: 'lsp_diagnostics', args: {}, thought: 'Check that the edited source still parses.' });
      }
      await perform({ tool: 'run_tests', args: {}, thought: 'Run the unchanged fixture tests and record their result.' });
    }
  } finally {
    await workspace.close();
  }

  return {
    taskId: task.id, title: task.title, passed, turns,
    tokens: turns.reduce((sum, turn) => sum + turn.tokens, 0),
    cost: turns.reduce((sum, turn) => sum + turn.cost, 0),
    latencyMs: turns.reduce((sum, turn) => sum + turn.latencyMs, 0),
  };
}

export async function runEval(config: ConfigId, options: { taskIds?: string[]; id?: string; trustProviderCode?: boolean } = {}): Promise<EvalRun> {
  if (!isConfig(config)) throw new Error('Unknown config: ' + config);
  const selection = selectTasks(options.taskIds);
  if (config === 'openai-compatible' && !options.trustProviderCode) throw new Error('Live model execution requires --trust-provider-code');
  const provider = config === 'openai-compatible' ? openAIProvider() : undefined;
  const createdAt = new Date().toISOString();
  const tasks = new Array<TaskTrace>(selection.length);
  const workers = provider ? 1 : Math.min(selection.length, availableParallelism(), 4);
  const indices = selection.map((_, index) => index);
  if (workers > 1) indices.sort((a, b) => Number(prestartsTestWorker(selection[b])) - Number(prestartsTestWorker(selection[a])));
  let next = 0;
  let stopped = false;
  const results = await Promise.allSettled(Array.from({ length: workers }, async () => {
    while (!stopped && next < selection.length) {
      const index = indices[next++];
      try { tasks[index] = await runTask(selection[index], config, provider); }
      catch (error) {
        stopped = true;
        throw error;
      }
    }
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return { id: options.id ?? config + '-' + randomUUID(), config: configs[config], createdAt, tasks };
}

export async function runScriptedPair() {
  const [baseline, ast] = await Promise.allSettled([runEval('baseline-grep-v1'), runEval('ast-lsp-v2')]);
  if (baseline.status === 'rejected') throw baseline.reason;
  if (ast.status === 'rejected') throw ast.reason;
  return [baseline.value, ast.value] as const;
}
