import type { EvalTask, ToolName, TraceTurn } from '../types.js';

export interface AgentAction {
  thought: string;
  tool: ToolName | 'finish';
  args: Record<string, string>;
  usage?: number;
}

const toolNames = new Set(['list_files', 'read_file', 'grep_search', 'ast_chunk_search',
  'lsp_diagnostics', 'apply_edit', 'run_tests', 'finish']);

export function decodeAction(input: unknown, usage?: number): AgentAction {
  if (!input || typeof input !== 'object') throw new Error('Provider action must be an object');
  const { tool, thought, args } = input as Partial<AgentAction>;
  if (typeof tool !== 'string' || !toolNames.has(tool) || typeof thought !== 'string' ||
      !args || typeof args !== 'object' || Array.isArray(args) || Object.values(args).some(value => typeof value !== 'string')) {
    throw new Error('Provider returned an invalid action');
  }
  return { tool, thought: thought.slice(0, 1000), args, usage };
}

// Keep the original agent-visible history stable. Replay evidence can include
// duplicate diagnostics and bytes beyond the tool's visible output limit.
function providerTurn({ step, thought, context, tool, output, exitCode, diff, tokens, cost, latencyMs, testStatus }: TraceTurn) {
  return { step, thought, context, tool, output, exitCode, diff, tokens, cost, latencyMs, testStatus };
}

export function openAIProvider() {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('Set OPENAI_API_KEY to use openai-compatible');
  const base = new URL(process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1/');
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) {
    throw new Error('Provider URL must use HTTPS (HTTP is allowed for loopback)');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const url = new URL('chat/completions', base);
  return async (task: EvalTask, turns: TraceTurn[]) => {
    const response = await fetch(url, {
      method: 'POST', signal: AbortSignal.timeout(45000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Repair the coding fixture. Reply with JSON {thought,tool,args}. thought is a short action summary, not private reasoning. Tools: list_files {}; read_file {file}; grep_search {query}; ast_chunk_search {query}; lsp_diagnostics {}; apply_edit {file:"main.mjs",match,replacement} (match exactly one literal); run_tests {}; finish {}. Args must be strings. Tests are read-only. Run tests after edits. Fix the described behavior in general: further tests with other inputs decide the result.' },
          { role: 'user', content: JSON.stringify({ task: { title: task.title, description: task.description }, turns: turns.map(providerTurn) }) },
        ],
      }),
    });
    if (!response.ok) throw new Error('Provider returned HTTP ' + response.status);
    const result = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: { total_tokens?: number } };
    return decodeAction(JSON.parse(result.choices?.[0]?.message?.content ?? 'null'), result.usage?.total_tokens);
  };
}
