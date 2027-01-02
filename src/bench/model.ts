import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolName } from '../types.js';

export interface Message { role: 'user' | 'assistant'; content: string | object[] }
export interface ModelOptions { model: string; baseUrl?: string; temperature?: number; timeoutMs?: number; retryMs?: number }
export interface Reply { text: string; tokens?: number; latencyMs: number }

export const defaultBaseUrl = 'http://localhost:1234/v1';
/** The server understood the request and refused it, for example because the context is full. */
export class RejectedRequest extends Error {}
/** The model did not finish its reply in time. */
export class ReplyTimeout extends Error {}

const loopback = ['localhost', '127.0.0.1', '[::1]'];

/** Chat client for any OpenAI-compatible server, such as LM Studio, Ollama, llama.cpp, vLLM or MLX. */
export function modelClient({ model, baseUrl = defaultBaseUrl, temperature, timeoutMs = 300_000, retryMs = 1000 }: ModelOptions) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback.includes(base.hostname))) {
    throw new Error('Model server URL must use HTTPS (HTTP is allowed for this computer)');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const url = new URL('chat/completions', base), key = process.env.AGENTBENCH_API_KEY;

  return async (messages: Message[], maxTokens?: number): Promise<Reply> => {
    for (let attempt = 0; ; attempt++) {
      const start = performance.now();
      let problem: string;
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
          body: JSON.stringify({ model, messages, stream: false, ...(temperature !== undefined && { temperature }), ...(maxTokens && { max_tokens: maxTokens }) }),
        });
        const text = await response.text();
        if (response.ok) {
          const result = JSON.parse(text) as { choices?: { message?: { content?: unknown } }[]; usage?: { total_tokens?: unknown } };
          const message = result.choices?.[0]?.message;
          if (!message) throw new Error('the reply has no message');
          const tokens = result.usage?.total_tokens;
          return { text: typeof message.content === 'string' ? message.content : '', latencyMs: performance.now() - start,
            ...(typeof tokens === 'number' && Number.isFinite(tokens) && { tokens }) };
        }
        problem = 'HTTP ' + response.status + ': ' + text.slice(0, 300);
        if (response.status < 500 && ![408, 429].includes(response.status)) throw new RejectedRequest(problem);
      } catch (error) {
        if (error instanceof RejectedRequest) throw error;
        if ((error as Error).name === 'TimeoutError') throw new ReplyTimeout('No complete reply within ' + timeoutMs / 1000 + ' s');
        problem ??= ((error as Error).cause as Error | undefined)?.message || (error as Error).message;
      }
      // Waiting for a busy or restarting server is not the model's time, so only
      // the request that succeeds is measured.
      if (attempt === 3) throw new Error('Model server at ' + base.origin + ' failed: ' + problem);
      await sleep(retryMs * 2 ** attempt);
    }
  };
}

/** Remove the thinking section that reasoning models put before their answer. */
export function visibleReply(text: string) {
  const end = text.lastIndexOf('</think>');
  return (end >= 0 ? text.slice(end + 8) : /^\s*<think>/.test(text) ? '' : text).trim();
}

/** The new file content, if the reply is a code block and not a JSON action. */
export function parseCode(text: string) {
  const blocks = [...text.matchAll(/^[ \t]*```([\w-]*)[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)]
    .filter(([, language, content]) => language.toLowerCase() !== 'json' && content.trim() && !content.trim().startsWith('{'));
  if (blocks.length > 1) throw new Error('Send exactly one code block, with the complete file');
  return blocks[0]?.[2];
}

/** The first complete JSON object in the reply that names a tool. Surrounding text and code fences are fine. */
export function parseAction(text: string, tools: ToolName[]): { tool: ToolName; args: Record<string, string>; thought: string } {
  let problem: string | undefined;
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0, quoted = false, end = -1;
    for (let i = start; i < text.length; i++) {
      const character = text[i];
      if (quoted) {
        if (character === '\\') i++;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '{') depth++;
      else if (character === '}' && !--depth) { end = i + 1; break; }
    }
    if (end < 0) continue;
    let value: { tool?: unknown; args?: unknown; thought?: unknown };
    const json = text.slice(start, end);
    // A backslash before any other character, as in "\d", can only mean the backslash itself.
    try { value = JSON.parse(json.replace(/\\(["\\/bfnrtu])|\\/g, (match, escaped) => escaped ? match : '\\\\')); }
    catch (error) { problem ??= 'The reply is not valid JSON: ' + (error as Error).message; continue; }
    if (typeof value.tool !== 'string') { problem ??= 'The JSON object has no "tool"'; continue; }
    if (!tools.includes(value.tool as ToolName)) throw new Error('Unknown tool: ' + value.tool.slice(0, 100));
    const args: Record<string, string> = {};
    if (value.args !== undefined && (!value.args || typeof value.args !== 'object' || Array.isArray(value.args))) throw new Error('"args" must be an object');
    for (const [name, item] of Object.entries(value.args ?? {})) {
      args[name] = Array.isArray(item) ? item.join('\n') : typeof item === 'object' ? JSON.stringify(item) : String(item);
    }
    return { tool: value.tool as ToolName, args, thought: typeof value.thought === 'string' ? value.thought.slice(0, 1000) : '' };
  }
  throw new Error(problem ?? 'The reply contains no JSON object');
}
