import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { codingChallenges, repairs } from '../src/bench/coding/index.js';
import { loadChallenges } from '../src/bench/custom.js';
import { Folder } from '../src/bench/folder.js';
import { generateChallenges } from '../src/bench/generate.js';
import { challengeVersion, grade, normalizeAnswer } from '../src/bench/grade.js';
import { parseAction, parseCode, visibleReply } from '../src/bench/model.js';
import { runBenchmark } from '../src/bench/run.js';
import { difficulties, type Challenge, type Rule } from '../src/bench/types.js';
import { diffRuns, turnUnverifiedReasons, validTurn } from '../src/harness/diff.js';
import { pairedChance, rankRuns } from '../src/harness/ranking.js';
import { readRun, RunStore, writeRun } from '../src/harness/store.js';
import { createApp } from '../src/server/index.js';
import { scriptedEdit } from '../src/tasks/suite.js';
import type { EvalRun } from '../src/types.js';

const js = String.raw;
type Body = { model: string; messages: { role: string; content: string | { text?: string }[] }[] };
type Respond = (body: Body, prompt: string, step: number) => { status?: number; text?: string; raw?: string } | Promise<{ status?: number; text?: string; raw?: string }>;

/** A local model server whose replies come from a function. Step 0 is the warm-up request. */
async function modelServer(t: TestContext, respond: Respond) {
  const bodies: Body[] = [], headers: (string | undefined)[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data) as Body;
    bodies.push(body);
    headers.push(req.headers.authorization);
    const [first] = body.messages, prompt = typeof first.content === 'string' ? first.content : first.content[0].text!;
    const warmUp = prompt === 'Reply with OK.';
    const { status = 200, text = 'OK', raw } = await respond(body, prompt, warmUp ? 0 : (body.messages.length + 1) / 2);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(raw ?? JSON.stringify({ choices: [{ message: { content: text } }], usage: { total_tokens: 10 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { bodies, headers, baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1' };
}
const act = (tool: string, args: object = {}) => ({ text: JSON.stringify({ thought: 'step', tool, args }) });

/** Solves every challenge through the public interface, knowing the answers. */
function solver(challenges: Challenge[]): Respond {
  return (body, prompt, step) => {
    if (!step) return {};
    const image = (body.messages[0].content as { image_url?: { url: string } }[])[1]?.image_url?.url;
    let challenge = challenges.find(item => prompt.endsWith(item.prompt) && (!item.image || item.image === image))!;
    if (challenge.type === 'sort-files') { // These share their wording, so look at the files first.
      if (step === 1) return act('grep_search', { query: 'Date:' });
      challenge = challenges.find(item => new Folder(item.files).run('grep_search', { query: 'Date:' }).output === body.messages[2].content && prompt.endsWith(item.prompt))!;
    }
    const { expect } = challenge;
    if ('rules' in expect) return { text: satisfy(expect.rules) };
    if ('answer' in expect) return challenge.type === 'image' ? { text: '<think>look</think>' + expect.answer[0] } : act('submit', { answer: expect.answer[0] });
    if ('locations' in expect) {
      const folders = [...new Set(Object.values(expect.locations))], folder = folders[step - 2];
      return folder ? act('move_files', { folder, files: Object.keys(expect.locations).filter(name => expect.locations[name] === folder).map(name => 'Inbox/' + name) }) : act('submit');
    }
    const repair = repairs[challenge.difficulty].find(item => item.id === challenge.id);
    const edits = repair ? [{ match: repair.source, replacement: repair.solution }]
      : scriptedEdit(challenge.id, challenge.id === 'semver-range-parser' ? 'baseline-grep-v1' : 'ast-lsp-v2').edits;
    const code = edits.slice(0, step).reduce((text, edit) => text.replace(edit.match, () => edit.replacement), challenge.files['main.mjs']);
    return edits[step - 1] ? { text: 'Here is the fix.\n```js\n' + code.trimEnd() + '\n```' } : act('submit');
  };
}

/** Build text that follows the rules, which shows that they do not contradict each other. */
function satisfy(rules: Rule[]) {
  const find = <K extends Rule['kind']>(kind: K) => rules.filter((rule): rule is Extract<Rule, { kind: K }> => rule.kind === kind);
  const texts = rules.flatMap(rule => rule.kind === 'includes' ? [rule.text] : []);
  const start = rules.flatMap(rule => rule.kind === 'starts-with' ? [rule.text] : [])[0] ?? '';
  const end = rules.flatMap(rule => rule.kind === 'ends-with' ? [rule.text] : [])[0] ?? '';
  const lines = [start + 'News', ...texts, ...Array.from({ length: find('bullets')[0]?.count ?? 0 }, () => '- point')];
  const length = () => [...lines, end].join('\n').match(/[\p{L}\p{N}]+(?:['’.:@-][\p{L}\p{N}]+)*/gu)!.length;
  while (length() < find('words')[0].min) lines.push('Details follow.');
  return [...lines, end].join('\n').trim();
}

test('generated file challenges have exactly one right answer that their text determines', () => {
  const synonyms: Record<string, string> = { bill: 'INVOICE', invoice: 'INVOICE', agreement: 'CONTRACT', contract: 'CONTRACT', report: 'REPORT', 'written summary of results': 'REPORT' };
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  for (const difficulty of difficulties) {
    for (const { prompt, files, expect } of generateChallenges('find-file', difficulty, 40, 7)) {
      const [, kind, company, month, year, rest] = /^Find the (.+?) for (\w+) from (\w+) (\d+)(.*?)\. Submit/.exec(prompt)!;
      const open = /still|nobody|not finished/.test(rest);
      const matches = Object.entries(files).filter(([, text]) => text.startsWith(synonyms[kind] + '\n') && text.includes('Company: ' + company + '\n') &&
        text.includes('Date: ' + year + '-' + String(months.indexOf(month) + 1).padStart(2, '0') + '-') &&
        (!rest || /Status: (unpaid|unsigned|draft)/.test(text) === open));
      assert.deepEqual(matches.map(([path]) => path), (expect as { answer: string[] }).answer, prompt);
    }
    for (const { files, expect } of generateChallenges('sort-files', difficulty, 40, 7)) {
      const { locations } = expect as { locations: Record<string, string> };
      assert.equal(Object.keys(locations).length, Object.keys(files).length);
      for (const [path, text] of Object.entries(files)) {
        const folder = text[0] + text.slice(1, text.indexOf('\n')).toLowerCase() + 's';
        assert.equal(locations[path.slice(6)], difficulty !== 'hard' ? folder :
          /Status: (unpaid|unsigned|draft)/.test(text) ? 'To do' : folder + '/' + /Date: (\d+)/.exec(text)![1]);
      }
    }
  }
});

test('the same seed gives every model the same challenges and a new seed gives new ones', () => {
  for (const type of ['find-file', 'sort-files', 'writing', 'image'] as const) {
    const versions = (seed: number, count = 5) => generateChallenges(type, 'medium', count, seed).map(challengeVersion);
    assert.deepEqual(versions(1), versions(1));
    assert.deepEqual(versions(1, 3), versions(1).slice(0, 3));
    assert.equal(versions(1).filter(version => versions(2).includes(version)).length, 0);
  }
  for (const [count, seed] of [[0, 1], [501, 1], [1.5, 1], [1, -1]]) assert.throws(() => generateChallenges('image', 'easy', count, seed), /must be/);
});

test('every task type and difficulty can be solved, and doing nothing never passes', async t => {
  const challenges = (['find-file', 'sort-files', 'writing', 'image', 'coding'] as const)
    .flatMap(type => difficulties.flatMap(difficulty => generateChallenges(type, difficulty, 5, 3)));
  const good = await modelServer(t, solver(challenges));
  const idle = await modelServer(t, (_body, prompt) => prompt.includes('\nTools:\n') ? act('submit') : { text: '' });
  const options = { challenges, name: 'all', trustModelCode: true };
  const [solved, skipped] = await Promise.all([runBenchmark({ ...options, model: 'solver', baseUrl: good.baseUrl }), runBenchmark({ ...options, model: 'idle', baseUrl: idle.baseUrl })]);
  assert.deepEqual(solved.tasks.filter(task => !task.passed).map(task => task.taskId + '\n' + task.hidden!.output), []);
  assert.ok(solved.tasks.every(task => task.score === 1));
  assert.deepEqual(skipped.tasks.filter(task => task.passed).map(task => task.taskId), []);
  for (const task of [...solved.tasks, ...skipped.tasks]) {
    assert.ok(task.turns.every(turn => validTurn(turn) && !turnUnverifiedReasons(turn).length), task.taskId);
    assert.equal(task.latencyMs, task.turns.reduce((sum, turn) => sum + turn.latencyMs, 0));
  }
  assert.ok(diffRuns(solved, skipped).tasks.every(task => !task.mixedScoring));
  assert.equal(rankRuns([skipped, solved]).rows[0].label, 'solver');
  // Coding requests must not contain the hidden tests.
  const requests = JSON.stringify([...good.bodies, ...idle.bodies]);
  for (const { expect } of challenges.filter(item => item.type === 'coding')) {
    for (const line of (expect as { tests: string }).tests.split('\n').slice(3).filter(line => /assert/.test(line))) {
      assert.ok(!requests.includes(JSON.stringify(line.trim()).slice(1, -1)), line);
    }
  }
});

test('malformed replies cost a turn, are explained to the model and stay in the trace', async t => {
  const challenges = generateChallenges('find-file', 'easy', 1, 1), [{ expect }] = challenges;
  const replies = ['I would list the files.', '{"tool": "delete_all", "args": {}}', '{"tool": "read_file", "args": "x"}', '',
    '<think>{"tool":"submit","args":{"answer":"wrong"}}</think>Here:\n```json\n{"tool":"submit","args":{"answer":"./' + (expect as { answer: string[] }).answer[0] + '"}}\n```'];
  const { baseUrl, bodies } = await modelServer(t, (_body, _prompt, step) => step ? { text: replies[step - 1] } : {});
  const run = await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl });
  assert.deepEqual(run.tasks[0].turns.map(turn => turn.tool.name), [...Array(4).fill('invalid_reply'), 'submit']);
  assert.ok(run.tasks[0].passed);
  assert.match(String(bodies.at(-1)!.messages[4].content), /Unknown tool: delete_all/);
  // A model that never makes sense runs out of turns and fails.
  const noise = await modelServer(t, () => ({ text: 'no' }));
  const lost = await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: noise.baseUrl });
  assert.equal(lost.tasks[0].turns.length, challenges[0].maxTurns);
  assert.equal(lost.tasks[0].passed, false);
});

test('server trouble is retried, and is blamed on the model only when it is the model', async t => {
  const challenges = generateChallenges('find-file', 'easy', 2, 1), solve = solver(challenges);
  let calls = 0;
  const flaky = await modelServer(t, (body, prompt, step) => ++calls % 3 ? { status: calls % 3 === 1 ? 503 : 429 } : solve(body, prompt, step));
  const run = await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: flaky.baseUrl, retryMs: 1 });
  assert.ok(run.tasks.every(task => task.passed && task.turns.length === 1));
  // Nothing is recorded when the server stays down or refuses the model outright.
  const down = await modelServer(t, () => ({ status: 500 }));
  await assert.rejects(runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: down.baseUrl, retryMs: 1 }), /failed: HTTP 500/);
  assert.equal(down.bodies.length, 4);
  const unknown = await modelServer(t, () => ({ status: 404, raw: 'no such model' }));
  await assert.rejects(runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: unknown.baseUrl }), /no such model/);
  const blind = await modelServer(t, (_body, _prompt, step) => step ? { status: 400, raw: 'images are not supported' } : {});
  await assert.rejects(runBenchmark({ challenges: generateChallenges('image', 'easy', 1, 1), name: 'x', model: 'm', baseUrl: blind.baseUrl }), /images are not supported/);
  // A full context or an endless reply part-way through fails that challenge and moves on.
  const [first] = challenges;
  const full = await modelServer(t, async (body, prompt, step) => {
    if (!prompt.endsWith(first.prompt)) return solve(body, prompt, step);
    return step === 1 ? act('list_files') : { status: 400, raw: 'context length exceeded' };
  });
  const partial = await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: full.baseUrl });
  assert.deepEqual(partial.tasks.map(task => task.passed), [false, true]);
  assert.match(partial.tasks[0].turns[1].output, /context length exceeded/);
  const slow = await modelServer(t, async (body, prompt, step) => {
    if (step && prompt.endsWith(first.prompt)) await new Promise(resolve => setTimeout(resolve, 2000).unref());
    return solve(body, prompt, step);
  });
  const late = await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: slow.baseUrl, timeoutMs: 500 });
  assert.deepEqual(late.tasks.map(task => task.passed), [false, true]);
});

test('model servers get no unrelated API key and plain HTTP stays on this computer', async t => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'placeholder';
  t.after(() => { if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; });
  const challenges = generateChallenges('writing', 'easy', 1, 1);
  const { baseUrl, headers } = await modelServer(t, () => ({}));
  await runBenchmark({ challenges, name: 'x', model: 'm', baseUrl });
  assert.ok(headers.length === 2 && headers.every(value => value === undefined));
  await assert.rejects(runBenchmark({ challenges, name: 'x', model: 'm', baseUrl: 'http://example.test/v1' }), /must use HTTPS/);
  await assert.rejects(runBenchmark({ challenges: codingChallenges('easy'), name: 'x', model: 'm', baseUrl }), /--trust-model-code/);
});

test('grading is strict about content and lenient about formatting', () => {
  for (const [a, b] of [['$1,234.50', '1234.5'], ['./A/b.txt', 'a/b.txt'], ['"7"', '7'], ['3.', '3']]) assert.equal(normalizeAnswer(a), normalizeAnswer(b));
  for (const [a, b] of [['about 7', '7'], ['a/b.txt or a/c.txt', 'a/b.txt'], ['b.txt', 'a/b.txt']]) assert.notEqual(normalizeAnswer(a), normalizeAnswer(b));
  const check = (rule: Rule, answer: string) => grade({ id: 'x', title: '', type: 'writing', difficulty: 'easy', prompt: '', files: {}, maxTurns: 1, expect: { rules: [rule] } }, { answer }).passed;
  assert.ok(check({ kind: 'excludes', text: 'fun' }, 'A funny day') && !check({ kind: 'excludes', text: 'fun' }, 'Such FUN!'));
  assert.ok(check({ kind: 'words', min: 3, max: 3 }, "It's 10:30 now") && !check({ kind: 'words', min: 0, max: 5 }, ''));
  assert.ok(check({ kind: 'bullets', count: 2 }, 'a\n- b\n- c') && !check({ kind: 'bullets', count: 2 }, 'a - b - c'));
  assert.ok(check({ kind: 'sentence-words', max: 3 }, 'One two three. Four five!') && !check({ kind: 'sentence-words', max: 3 }, 'One two three four.'));
  assert.deepEqual(parseAction('x {not json} {"tool":"read_file","args":{"file":"a {b}"}} {"tool":"submit"}', ['read_file', 'submit']).args, { file: 'a {b}' });
  assert.equal(parseAction(js`{"tool":"grep_search","args":{"query":"\d\n\\d"}}`, ['grep_search']).args.query, js`\d` + '\n' + js`\d`);
  assert.throws(() => parseAction('{"tool": "submit", "args": {"a": 1,}}', ['submit']), /not valid JSON/);
  assert.equal(visibleReply('<think>still going'), '');
  // Code arrives exactly as written, and JSON in a code block is still an action.
  const code = js`export const f = text => text.replace(/^\?/, "\n{a}");` + '\n';
  assert.equal(parseCode('Fix:\n```js\n' + code + '```\nDone.'), code);
  assert.equal(parseCode('```json\n{"tool":"submit"}\n```'), undefined);
  assert.equal(parseCode('```\n{"tool":"submit"}\n```'), undefined);
  assert.throws(() => parseCode('```js\na\n```\n```js\nb\n```'), /exactly one/);
});

test('moving files cannot lose or overwrite any', () => {
  const folder = new Folder({ 'Inbox/a.txt': '1', 'Other/a.txt': '2', 'Inbox/b.txt': '3' });
  assert.equal(folder.run('move_files', { files: 'Inbox/a.txt\nOther/a.txt', folder: 'X' }).exitCode, 1);
  assert.equal(folder.run('move_files', { files: 'Inbox/b.txt\nmissing', folder: 'X' }).exitCode, 1);
  assert.equal(folder.run('list_files', {}).output, 'Inbox/a.txt\nInbox/b.txt\nOther/a.txt');
  assert.equal(folder.run('move_files', { files: './Inbox/b.txt', folder: '/X/' }).exitCode, 0);
  assert.equal(folder.locations().get('b.txt'), 'X');
  assert.equal(folder.run('read_file', { file: '../../etc/hosts' }).exitCode, 1);
});

test('custom challenges load from a file and a real folder, and mistakes are explained', async t => {
  const { name, challenges } = await loadChallenges('examples/my-tasks.json');
  assert.equal(name, 'My file finder');
  const { baseUrl } = await modelServer(t, solver(challenges));
  assert.ok((await runBenchmark({ challenges, name, model: 'solver', baseUrl })).tasks.every(task => task.passed));

  const directory = await mkdtemp(join(tmpdir(), 'agentbench-custom-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'docs/sub'), { recursive: true });
  await writeFile(join(directory, 'docs/sub/a.txt'), 'hello');
  await writeFile(join(directory, 'docs/.secret'), 'hidden');
  await writeFile(join(directory, 'docs/b.bin'), Buffer.from([0, 255]));
  await writeFile(join(directory, 'outside.txt'), 'outside');
  await symlink(join(directory, 'outside.txt'), join(directory, 'docs/link.txt'));
  const path = join(directory, 'tasks.json');
  const load = async (task: object) => { await writeFile(path, JSON.stringify({ tasks: [{ id: 'one', type: 'find-file', prompt: 'Find it', ...task }] })); return loadChallenges(path); };
  const [custom] = (await load({ folder: 'docs', answer: 'sub/a.txt' })).challenges;
  assert.deepEqual(custom.files, { 'b.bin': '(not a text file)', 'sub/a.txt': 'hello' });
  for (const [task, message] of [[{ folder: 'docs', answer: 'nope.txt' }, /not one of its files/], [{ folder: 'missing', answer: 'x' }, /could not use "folder"/],
    [{ type: 'dance' }, /needs a "type"/], [{ type: 'writing', rules: [{ kind: 'nice' }] }, /valid "rules"/], [{ type: 'image', answer: '1', image: 'x.gif' }, /PNG or JPEG/],
    [{ type: 'sort-files', files: { 'a/x': '', 'b/x': '' }, locations: { x: 'c' } }, /same name/], [{ id: 'Bad ID' }, /needs an "id"/]] as const) {
    await assert.rejects(load(task), message);
  }
});

test('any number of runs rank together and only real gaps are called', () => {
  const single = (passed: boolean) => ({ passed: Number(passed), total: 1 });
  const chance = (wins: number, losses: number) => pairedChance([...Array(wins).fill(single(true)), ...Array(losses).fill(single(false)), single(true)],
    [...Array(wins).fill(single(false)), ...Array(losses).fill(single(true)), single(true)]);
  // Exact McNemar values.
  assert.equal(chance(6, 0), .03125);
  assert.equal(chance(5, 0), .0625);
  assert.equal(chance(8, 1), .0390625);
  assert.equal(chance(0, 0), 1);
  const benchmark = { key: 'k', name: 'n', challenges: 30 };
  const run = (id: string, passes: number, attempts = 1): EvalRun => ({ id, createdAt: '', attempts, benchmark, config: { id: 'openai-compatible', label: id, description: '' },
    tasks: Array.from({ length: 30 * attempts }, (_, i) => ({ taskId: 't' + i % 30, title: '', passed: i % 30 < passes, turns: [], tokens: 1, cost: 0, latencyMs: 30 - passes })) });
  const { rows } = rankRuns([run('weak', 4), ...Array.from({ length: 10 }, (_, i) => run('mid' + i, 24)), run('best', 27, 3)]);
  assert.equal(rows.length, 12);
  assert.deepEqual([rows[0].label, rows[0].verdict], ['best', 'first']);
  assert.ok(rows.slice(1, 11).every(row => row.verdict === 'unclear'));
  assert.deepEqual([rows[11].label, rows[11].verdict], ['weak', 'behind']);
  assert.ok(rows[0].interval.low < .9 && rows[0].interval.high > .9);
  assert.throws(() => rankRuns([run('a', 1), { ...run('b', 1), benchmark: { ...benchmark, key: 'other' } }]), /same challenges/);
});

test('equally good models are rarely called different and a clearly weaker one is caught', () => {
  let state = 1;
  const random = () => (state = state * 48271 % 2147483647) / 2147483647;
  const benchmark = { key: 'k', name: 'n', challenges: 50 }, trials = 400;
  // Some challenges are harder than others for every model, as in practice.
  const sample = (rates: number[], attempts: number) => {
    const difficulty = Array.from({ length: 50 }, () => random() * .6 - .3);
    return rankRuns(rates.map((rate, model): EvalRun => ({ id: String(model), createdAt: '', attempts, benchmark, config: { id: 'openai-compatible', label: String(model), description: '' },
      tasks: Array.from({ length: 50 * attempts }, (_, i) => ({ taskId: 't' + i % 50, title: '', passed: random() < rate + difficulty[i % 50], turns: [], tokens: 0, cost: 0, latencyMs: 0 })) })));
  };
  const share = (rates: number[], attempts: number, wrong: (ranking: ReturnType<typeof rankRuns>) => boolean) =>
    Array.from({ length: trials }, () => wrong(sample(rates, attempts))).filter(Boolean).length / trials;
  const called = (ranking: ReturnType<typeof rankRuns>) => ranking.rows.some(row => row.verdict === 'behind');
  for (const [models, attempts] of [[2, 1], [2, 3], [8, 1]]) {
    const rate = share(Array(models).fill(.6), attempts, called);
    assert.ok(rate <= .07, models + ' equal models: ' + rate);
  }
  const caught = share([.7, .3], 1, called);
  assert.ok(caught > .9, 'weaker model caught: ' + caught);
});

test('the CLI benches several models and the server ranks their recordings', async t => {
  const challenges = generateChallenges('find-file', 'easy', 3, 9), solve = solver(challenges);
  const { baseUrl } = await modelServer(t, (body, prompt, step) => body.model === 'good' ? solve(body, prompt, step) : act('submit'));
  const directory = await mkdtemp(join(tmpdir(), 'agentbench-bench-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url)), tsx = import.meta.resolve('tsx');
  const bench = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', tsx, cli, ...args], { cwd: directory });
  const { stdout } = await bench('bench', '--type', 'find-file', '--difficulty', 'easy', '--count', '3', '--seed', '9', '--model', 'bad', '--model', 'good', '--base-url', baseUrl);
  assert.match(stdout, /^1 +good +100%/m);
  assert.match(stdout, /^2 +bad +0%.*no clear difference from first$/m);
  const files = (await readdir(join(directory, 'runs'))).map(name => join(directory, 'runs', name));
  assert.equal(files.length, 2);
  assert.match((await bench('rank', ...files)).stdout, /^1 +good/m);
  for (const [args, message] of [[['--type', 'find-file'], /--model/], [['--model', 'x'], /--type must be/], [['--model', 'x', '--type', 'image'], /--difficulty/]] as const) {
    await assert.rejects(bench('bench', ...args), { code: 1, stderr: message });
  }

  await writeRun(join(directory, 'runs/other.json'), { ...await readRun('runs/ast-lsp-v2.json'), id: 'other' });
  const app = createApp({ runsDir: join(directory, 'runs'), webDir: directory });
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const key = (await new RunStore(join(directory, 'runs')).list()).find(run => run.benchmark)!.benchmark!.key;
  const get = (query: string) => fetch('http://127.0.0.1:' + (app.address() as { port: number }).port + '/api/ranking' + query);
  const ranking = await (await get('?benchmark=' + key)).json();
  assert.deepEqual(ranking.rows.map((row: { label: string }) => row.label), ['good', 'bad']);
  assert.equal((await get('')).status, 400);
  assert.equal((await get('?benchmark=none')).status, 404);
});
