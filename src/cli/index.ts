import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { groupAttempts, maxAttempts, passRate, tally, validAttempts } from '../harness/attempts.js';
import { diffRuns } from '../harness/diff.js';
import { isConfig, runEval } from '../harness/runner.js';
import { readRun, requireUnusedRunPath, RunStore, validRunId, writeRun } from '../harness/store.js';
import { createApp } from '../server/index.js';
import { suite } from '../tasks/suite.js';

const commands = new Map([
  ['list-tasks', ['list-tasks', 'List task IDs and titles.']],
  ['run', ['run --config <baseline-grep-v1|ast-lsp-v2|openai-compatible> [--task <id>] [--attempts <n>] [--out <path> [--force]] [--trust-provider-code]', 'Run one task or the suite and save a recording. --attempts repeats every task, so live runs cost that many times more.']],
  ['diff', ['diff <runA.json> <runB.json>', 'Compare two recordings and print the result as JSON.']],
  ['serve', ['serve [--port 4173]', 'Serve the local replay UI.']],
]);
const usage = [...commands.values()].map(([command]) => 'agentbench-replay ' + command).join('\n');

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
