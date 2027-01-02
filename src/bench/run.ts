import { createHash, randomUUID } from 'node:crypto';
import { maxAttempts, validAttempts } from '../harness/attempts.js';
import { Workspace } from '../harness/tools.js';
import type { Benchmark, EvalRun, TaskTrace, TaskType, ToolName, TraceTurn } from '../types.js';
import { Folder } from './folder.js';
import { challengeVersion, grade } from './grade.js';
import { modelClient, parseAction, parseCode, RejectedRequest, ReplyTimeout, visibleReply, type Message, type ModelOptions } from './model.js';
import type { Challenge } from './types.js';

const toolHelp: Partial<Record<ToolName, string>> = {
  list_files: 'list_files {} - list the path of every file',
  read_file: 'read_file {"file": "path"} - read one file',
  grep_search: 'grep_search {"query": "text"} - find lines inside files that contain exactly this text (upper or lower case, no patterns; file names are not searched)',
  move_files: 'move_files {"files": ["path", "path"], "folder": "Folder"} - move one or more files into a folder',
  run_tests: 'run_tests {} - run the tests in main.test.mjs, which cannot be changed',
};
const browse: ToolName[] = ['list_files', 'read_file', 'grep_search'];
/** Types without tools are answered with one plain reply, so JSON skills do not affect them. */
const toolsFor: Record<TaskType, ToolName[]> = {
  'find-file': browse, 'sort-files': [...browse, 'move_files'], coding: [...browse, 'run_tests'], writing: [], image: [],
};
/** Code is sent as plain text, because escaping it for JSON would be a test of its own. */
const codeHelp = 'To change main.mjs, reply with its complete new content in one ```js code block and no JSON.';
/** Part of the benchmark's identity. Raise it when the same reply would be understood differently. */
const replyRules = 2;
const maxToolOutput = 12_000;

function instructions({ type, prompt, maxTurns }: Challenge) {
  const tools = toolsFor[type];
  if (!tools.length) return prompt;
  const submit = type === 'find-file' ? 'submit {"answer": "your answer"} - finish with your answer' : 'submit {} - finish';
  return 'Complete the task by using tools, one per reply. Reply with only a JSON object: {"thought": "short reason", "tool": "name", "args": {}}\n\nTools:\n' +
    [...tools.map(tool => toolHelp[tool]), submit].map(line => '- ' + line).join('\n') +
    (type === 'coding' ? '\n\n' + codeHelp : '') + '\n\nYou have at most ' + maxTurns + ' replies.' + (type === 'coding' ? ' Fix the behavior in general. Further tests with other inputs decide the result.' : '') +
    '\n\nTask: ' + prompt;
}

type Ask = ReturnType<typeof modelClient>;

async function attempt(challenge: Challenge, ask: Ask, started: { value: boolean }): Promise<TaskTrace> {
  const tools = [...toolsFor[challenge.type], 'submit' as const], oneReply = tools.length === 1;
  const workspace = 'tests' in challenge.expect ? await Workspace.create({ ...challenge, description: challenge.prompt }) : undefined;
  const folder = new Folder(challenge.files);
  const text = instructions(challenge);
  const messages: Message[] = [{ role: 'user', content: challenge.image
    ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: challenge.image } }] : text }];
  const turns: TraceTurn[] = [];
  let answer: string | undefined;
  try {
    for (let done = false; !done && turns.length < challenge.maxTurns;) {
      const turn = (name: ToolName, args: Record<string, string>, thought: string, result: Pick<TraceTurn, 'output' | 'exitCode' | 'diff'> & Partial<TraceTurn>,
        latencyMs: number, tokens: number) => turns.push({ step: turns.length + 1, thought, context: [], tool: { name, args }, ...result, tokens, cost: 0, latencyMs: Math.round(latencyMs) });
      const sent = performance.now();
      let reply;
      try {
        reply = await ask(messages);
        started.value = true;
      } catch (error) {
        // A server that refuses the very first request is misconfigured. Later on,
        // refusing or stalling is how this model fails this challenge.
        if (!(error instanceof ReplyTimeout) && !(error instanceof RejectedRequest && started.value)) throw error;
        turn('invalid_reply', {}, '', { output: error.message, exitCode: 1 }, performance.now() - sent, 0);
        break;
      }
      const visible = visibleReply(reply.text), tokens = reply.tokens ?? Math.ceil(reply.text.length / 4);
      if (oneReply) {
        answer = visible;
        turn('submit', { answer }, '', { output: 'Submitted', exitCode: 0 }, reply.latencyMs, tokens);
        break;
      }
      let output: string;
      try {
        const code = workspace && parseCode(visible), start = performance.now();
        const action = code ? { tool: 'apply_edit' as const, thought: visible.slice(0, visible.indexOf('```')).trim().slice(0, 1000),
          args: { file: 'main.mjs', match: (await workspace.run('read_file', { file: 'main.mjs' })).output, replacement: code } } : parseAction(visible, tools);
        if (action.tool === 'submit') {
          answer = action.args.answer;
          done = true;
          turn('submit', action.args, action.thought, { output: output = 'Submitted', exitCode: 0 }, reply.latencyMs, tokens);
        } else {
          const result = workspace ? await workspace.run(action.tool, action.args) : folder.run(action.tool, action.args);
          turn(action.tool, action.args, action.thought, { ...result, context: result.context ?? [] }, reply.latencyMs + performance.now() - start, tokens);
          output = (result.exitCode ? 'Error: ' : '') + (result.output || '(no output)');
        }
      } catch (error) {
        output = 'Error: ' + (error as Error).message + '. Reply with only {"thought": "...", "tool": "...", "args": {}}.' + (workspace ? ' ' + codeHelp : '');
        turn('invalid_reply', {}, visible.slice(0, 1000), { output, exitCode: 1 }, reply.latencyMs, tokens);
      }
      messages.push({ role: 'assistant', content: visible || '(empty)' }, { role: 'user', content: output.length > maxToolOutput ? output.slice(0, maxToolOutput) + '\n[cut off]' : output });
    }

    // The model is done. Grading adds no turns and no latency.
    const version = challengeVersion(challenge);
    let passed: boolean, score: number, output: string, unverified: string[] = [];
    if (workspace && 'tests' in challenge.expect) {
      const visible = await workspace.run('run_tests', {}), hidden = await workspace.score(challenge.expect.tests);
      const results = [visible.testStatus === 'passed', hidden.passed];
      passed = results.every(Boolean);
      score = results.filter(Boolean).length / 2;
      output = 'Visible tests\n' + visible.output + '\n\nHidden tests\n' + hidden.output;
      unverified = hidden.unverified;
    } else {
      const result = grade(challenge, { answer, locations: folder.locations() });
      ({ passed, score } = result);
      output = result.checks.map(check => (check.passed ? '[met] ' : '[missed] ') + check.name).join('\n') +
        ('answer' in challenge.expect ? '\nExpected: ' + challenge.expect.answer.join(' or ') + '\nGiven: ' + (answer ?? '(nothing submitted)') : '');
    }
    const sum = (key: 'tokens' | 'latencyMs') => turns.reduce((total, item) => total + item[key], 0);
    return { taskId: challenge.id, title: challenge.title, passed, hidden: { passed, version, output, unverified }, score,
      challenge: { type: challenge.type, difficulty: challenge.difficulty, prompt: challenge.prompt },
      turns, tokens: sum('tokens'), cost: 0, latencyMs: sum('latencyMs') };
  } finally { await workspace?.close(); }
}

/** The key covers all that a model is told and how it is graded, so runs rank together only if both were the same. */
export function describeBenchmark(challenges: Challenge[], name: string): Benchmark {
  const digest = createHash('sha256').update(JSON.stringify(challenges.map(item => [item.id, challengeVersion(item), instructions(item), ...(toolsFor[item.type].length ? [replyRules] : [])]))).digest('hex').slice(0, 10);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'custom';
  return { key: slug + '-' + digest, name, challenges: challenges.length };
}

export interface BenchmarkOptions extends ModelOptions {
  challenges: Challenge[]; name: string; attempts?: number; trustModelCode?: boolean;
  onResult?: (trace: TaskTrace, done: number, total: number) => void;
}

/** Run one model through the challenges, one at a time, so that it is not competing with itself for the machine. */
export async function runBenchmark({ challenges, name, attempts = 1, trustModelCode, onResult, ...options }: BenchmarkOptions): Promise<EvalRun> {
  if (!challenges.length) throw new Error('No challenges selected');
  if (!validAttempts(attempts)) throw new Error('Attempts must be a whole number from 1 to ' + maxAttempts);
  if (!trustModelCode && challenges.some(item => item.type === 'coding')) throw new Error('Coding challenges run model-written code and require --trust-model-code');
  const ask = modelClient(options), started = { value: false }, tasks: TaskTrace[] = [];
  const createdAt = new Date().toISOString();
  // Load the model now, so that the first challenge does not pay for it.
  await ask([{ role: 'user', content: 'Reply with OK.' }], 5);
  for (let round = 0; round < attempts; round++) for (const challenge of challenges) {
    tasks.push(await attempt(challenge, ask, started));
    onResult?.(tasks.at(-1)!, tasks.length, challenges.length * attempts);
  }
  return { id: 'openai-compatible-' + randomUUID(), createdAt, attempts, benchmark: describeBenchmark(challenges, name), tasks,
    config: { id: 'openai-compatible', provider: 'openai-compatible', label: options.model, description: name, model: options.model,
      ...(options.temperature !== undefined && { temperature: options.temperature }) } };
}
