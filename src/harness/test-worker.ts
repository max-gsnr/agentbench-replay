import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';

const entry = new URL('data:text/javascript,' + encodeURIComponent(`
  import { once } from 'node:events';
  import { run } from 'node:test';
  import { tap } from 'node:test/reporters';
  import { parentPort } from 'node:worker_threads';
  const [file] = await once(parentPort, 'message');
  for await (const chunk of run({ files: [file], isolation: 'none' }).compose(tap)) {
    parentPort.postMessage(String(chunk));
  }
`));

export class TestWorker {
  private readonly worker = new Worker(entry, {
    execArgv: [],
    env: { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' },
    stdout: true,
    stderr: true,
  });
  private readonly exited: Promise<number>;
  private readonly ready: Promise<void>;
  private done = false;
  private error = '';

  constructor() {
    this.worker.on('error', error => { this.error = error.message; });
    this.exited = new Promise(resolve => this.worker.once('exit', code => {
      this.done = true;
      resolve(code);
    }));
    this.ready = new Promise(resolve => this.worker.once('online', resolve));
  }

  async run(file: string, timeout: number, stdout: (text: string) => void, stderr: (text: string) => void) {
    this.worker.on('message', stdout);
    for (const stream of [this.worker.stdout, this.worker.stderr]) stream.setEncoding('utf8').on('data', stderr);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.close();
    }, timeout);
    try {
      void this.ready.then(() => { if (!timedOut && !this.done) this.worker.postMessage(file); });
      const code = await this.exited;
      if (this.error) stderr(this.error);
      return timedOut ? 124 : code;
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    if (!this.done) await this.worker.terminate();
  }
}
