import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { diffRuns } from '../harness/diff.js';
import { isConfig, runEval } from '../harness/runner.js';
import { readRun, RunStore, validRunId, writeRun } from '../harness/store.js';
import { createApp } from '../server/index.js';
import { suite } from '../tasks/suite.js';

const usage = [
  'agentbench-replay list-tasks',
  'agentbench-replay run --config <baseline-grep-v1|ast-lsp-v2|openai-compatible> [--task <id>] [--out <path>] [--trust-provider-code]',
  'agentbench-replay diff <runA.json> <runB.json>',
  'agentbench-replay serve [--port 4173]',
].join('\n');

async function main(command: string | undefined, args: string[]) {
  switch (command) {
    case 'list-tasks':
      if (args.length) throw new Error(usage);
      for (const task of suite) console.log(task.id + '\t' + task.title);
      break;
    case 'run': {
      const { values } = parseArgs({ args, options: {
        config: { type: 'string' }, task: { type: 'string' }, out: { type: 'string' }, 'trust-provider-code': { type: 'boolean' },
      } });
      if (!isConfig(values.config)) throw new Error('Unknown or missing --config\n' + usage);
      const name = values.out && basename(values.out, '.json');
      const result = await runEval(values.config, {
        taskIds: values.task ? [values.task] : undefined,
        id: name && validRunId(name) ? name : undefined,
        trustProviderCode: values['trust-provider-code'],
      });
      const path = values.out ?? resolve('runs', result.id + '.json');
      if (values.out) await writeRun(path, result);
      else await new RunStore(resolve('runs')).save(result);
      console.log(result.tasks.filter(task => task.passed).length + '/' + result.tasks.length + ' passed · ' + path);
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
      const app = createApp();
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
