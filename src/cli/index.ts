import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadChallenges } from '../bench/custom.js';
import { generateChallenges, maxChallenges } from '../bench/generate.js';
import { runBenchmark } from '../bench/run.js';
import { difficulties, taskTypes, type Challenge } from '../bench/types.js';
import { rankRuns, type Ranking } from '../harness/ranking.js';
import { groupAttempts, maxAttempts, passRate, tally, validAttempts } from '../harness/attempts.js';
import { diffRuns } from '../harness/diff.js';
import { isConfig, runEval } from '../harness/runner.js';
import { readRun, requireUnusedRunPath, RunStore, validRunId, writeRun } from '../harness/store.js';
import { createApp } from '../server/index.js';
import { suite } from '../tasks/suite.js';

const commands = new Map([
  ['list-tasks', ['list-tasks', 'List task IDs and titles.']],
  ['run', ['run --config <baseline-grep-v1|ast-lsp-v2|openai-compatible> [--task <id>] [--attempts <n>] [--out <path> [--force]] [--trust-provider-code]', 'Run one task or the suite and save a recording. --attempts repeats every task, so live runs cost that many times more.']],
  ['bench', ['bench (--type <find-file|sort-files|writing|image|coding> --difficulty <easy|medium|hard> [--count 10] [--seed 1] | --tasks <file.json> [--difficulty <level>]) --model <name> [--model <name> ...] [--base-url http://localhost:1234/v1] [--attempts <n>] [--temperature <t>] [--timeout <seconds>] [--trust-model-code]',
    'Run any number of models on the same challenges, save a recording of each and rank them.']],
  ['rank', ['rank <run.json> [<run.json> ...]', 'Rank recordings of the same benchmark.']],
  ['diff', ['diff <runA.json> <runB.json>', 'Compare two recordings and print the result as JSON.']],
  ['serve', ['serve [--port 4173]', 'Serve the local replay UI.']],
]);
const usage = [...commands.values()].map(([command]) => 'agentbench-replay ' + command).join('\n');

function printRanking({ benchmark, rows }: Ranking) {
  const percent = (value: number) => Math.round(value * 100) + '%';
  const verdicts = { first: '', behind: 'behind first', unclear: 'no clear difference from first' };
  const table = [['#', 'Model', 'Passed', '95% interval', 'Score', 'Time', 'Tokens', 'Replies', ''], ...rows.map((row, index) => [String(index + 1), row.label + (row.temperature === undefined ? '' : ' (temperature ' + row.temperature + ')'), percent(row.passRate),
    percent(row.interval.low) + ' to ' + percent(row.interval.high), percent(row.score), (row.latencyMs / 1000).toFixed(1) + ' s', String(Math.round(row.tokens)), row.turns.toFixed(1), verdicts[row.verdict]])];
  const widths = table[0].map((_, column) => Math.max(...table.map(cells => cells[column].length)));
  console.log('\n' + benchmark.name + '\n' + table.map(cells => cells.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n'));
  if (benchmark.challenges < 20) console.log('\nOnly ' + benchmark.challenges + (benchmark.challenges === 1 ? ' challenge' : ' challenges') + ': small differences will not show. Use 50 or more to compare similar models.');
}

async function bench(args: string[]) {
  const { values } = parseArgs({ args, options: {
    type: { type: 'string' }, difficulty: { type: 'string' }, count: { type: 'string' }, seed: { type: 'string', default: '1' }, tasks: { type: 'string' },
    model: { type: 'string', multiple: true }, 'base-url': { type: 'string' }, attempts: { type: 'string', default: '1' }, temperature: { type: 'string' },
    timeout: { type: 'string', default: '300' }, 'trust-model-code': { type: 'boolean' },
  } });
  const number = (name: 'count' | 'seed' | 'attempts' | 'timeout' | 'temperature') => {
    const value = values[name] ?? '';
    if (!/^\d+(\.\d+)?$/.test(value)) throw new Error('--' + name + ' requires a number');
    return Number(value);
  };
  const models = values.model ?? [];
  if (!models.length || models.some(model => !model.trim())) throw new Error('Name at least one --model');
  if (new Set(models).size !== models.length) throw new Error('Each --model must be different');
  const difficulty = difficulties.find(item => item === values.difficulty);
  if (values.difficulty !== undefined && !difficulty) throw new Error('--difficulty must be one of: ' + difficulties.join(', '));
  let name: string, challenges: Challenge[];
  if (values.tasks !== undefined) {
    if (values.type !== undefined) throw new Error('Use either --tasks or --type');
    ({ name, challenges } = await loadChallenges(values.tasks));
    if (difficulty) {
      challenges = challenges.filter(item => item.difficulty === difficulty);
      name += ' · ' + difficulty;
    }
  } else {
    const type = taskTypes.find(item => item === values.type);
    if (!type) throw new Error('--type must be one of: ' + taskTypes.join(', '));
    if (!difficulty) throw new Error('Choose a --difficulty: ' + difficulties.join(', '));
    challenges = generateChallenges(type, difficulty, values.count !== undefined ? number('count') : type === 'coding' ? maxChallenges : 10, number('seed'));
    name = type + ' · ' + difficulty + ' · ' + challenges.length + (challenges.length === 1 ? ' challenge' : ' challenges') + (type === 'coding' ? '' : ' · seed ' + number('seed'));
  }
  const store = new RunStore(resolve('runs')), runs = [];
  const options = { challenges, name, attempts: number('attempts'), baseUrl: values['base-url'], timeoutMs: number('timeout') * 1000,
    ...(values.temperature !== undefined && { temperature: number('temperature') }), trustModelCode: values['trust-model-code'] };
  for (const model of models) {
    console.log('\n' + model);
    const run = await runBenchmark({ ...options, model, onResult: (trace, done, total) =>
      console.log('  ' + done + '/' + total + ' ' + (trace.passed ? 'passed' : 'failed') + ' ' + trace.taskId + ' (' + (trace.latencyMs / 1000).toFixed(1) + ' s)') });
    // Save each model as it finishes, so that a later failure does not lose it.
    await store.save(run);
    console.log('  saved runs/' + run.id + '.json');
    runs.push(run);
  }
  printRanking(rankRuns(runs));
}

async function main(command: string | undefined, args: string[]) {
  const help = command && commands.get(command);
  const delimiter = args.indexOf('--');
  if (help && args.slice(0, delimiter < 0 ? undefined : delimiter).some(arg => arg === '--help' || arg === '-h')) {
    console.log('Usage: agentbench-replay ' + help[0] + '\n\n' + help[1]);
    return;
  }
  switch (command) {
    case 'list-tasks':
      if (args.length) throw new Error(usage);
      for (const task of suite) console.log(task.id + '\t' + task.title);
      break;
    case 'run': {
      const { values } = parseArgs({ args, options: {
        config: { type: 'string' }, task: { type: 'string' }, attempts: { type: 'string' }, out: { type: 'string' },
        force: { type: 'boolean' }, 'trust-provider-code': { type: 'boolean' },
      } });
      if (!isConfig(values.config)) throw new Error('Unknown or missing --config\n' + usage);
      if (values.task !== undefined && !values.task.trim()) throw new Error('--task requires a non-empty task ID');
      const attempts = values.attempts === undefined ? 1 : /^\d+$/.test(values.attempts) ? Number(values.attempts) : NaN;
      if (!validAttempts(attempts)) throw new Error('--attempts requires a whole number from 1 to ' + maxAttempts);
      if (values.out !== undefined && !values.out.trim()) throw new Error('--out requires a non-empty path');
      if (values.force && values.out === undefined) throw new Error('--force requires --out');
      if (values.out !== undefined && !values.force) await requireUnusedRunPath(values.out);
      const name = values.out && basename(values.out, '.json');
      const result = await runEval(values.config, {
        taskIds: values.task === undefined ? undefined : [values.task],
        attempts,
        id: name && validRunId(name) ? name : undefined,
        trustProviderCode: values['trust-provider-code'],
      });
      const path = values.out ?? resolve('runs', result.id + '.json');
      if (values.out !== undefined) await writeRun(path, result, values.force);
      else await new RunStore(resolve('runs')).save(result);
      console.log(result.tasks.filter(task => task.passed).length + '/' + result.tasks.length + (attempts > 1 ? ' attempts' : '') + ' passed · ' + path);
      const groups = groupAttempts(result);
      if (attempts > 1) {
        const { rate, low, high } = passRate([...groups.values()].map(tally));
        const percent = (value: number) => Math.round(value * 100) + '%';
        console.log('Pass rate ' + percent(rate) + ', approximate 95% interval ' + percent(low) + ' to ' + percent(high) +
          ' for repeating these tasks');
      }
      for (const [taskId, tries] of groups) {
        const { passed, total } = tally(tries);
        if (total > 1 && passed < total) console.log(taskId + ': ' + passed + '/' + total + ' attempts passed');
        const fitted = tries.filter(task => task.hidden && !task.hidden.passed && task.turns.at(-1)?.testStatus === 'passed').length;
        if (fitted) console.log(taskId + ': passed the visible tests but failed the hidden tests' + (total > 1 ? ' in ' + fitted + ' of ' + total + ' attempts' : ''));
      }
      break;
    }
    case 'bench': {
      await bench(args);
      break;
    }
    case 'rank': {
      if (!args.length) throw new Error(usage);
      printRanking(rankRuns(await Promise.all(args.map(readRun))));
      break;
    }
    case 'diff': {
      if (args.length !== 2) throw new Error(usage);
      const [a, b] = await Promise.all(args.map(readRun));
      console.log(JSON.stringify(diffRuns(a, b), null, 2));
      break;
    }
    case 'serve': {
      const { values } = parseArgs({ args, options: { port: { type: 'string', default: '4173' } } });
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
      const host = process.env.HOST ?? '127.0.0.1';
      const app = createApp({ host });
      app.on('error', error => { console.error(error.message); process.exitCode = 1; });
      app.listen(port, host, () => console.log('AgentBench Replay listening on http://' + host + ':' + port));
      break;
    }
    case undefined:
    case '--help':
    case '-h':
      console.log(usage);
      break;
    default:
      throw new Error(usage);
  }
}

main(process.argv[2], process.argv.slice(3)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
