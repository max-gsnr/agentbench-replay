import { dirname } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';

const entry = new URL('data:text/javascript,' + encodeURIComponent(`
  import { once } from 'node:events';
  import { run } from 'node:test';
  import { tap } from 'node:test/reporters';
  import { parentPort, receiveMessageOnPort } from 'node:worker_threads';
  const [{ file, parser }] = await once(parentPort, 'message');
  if (parser) {
    const { port, signal } = parser;
    globalThis.fixtureImportSpecifiers = (file, source) => {
      Atomics.store(signal, 0, 0);
      port.postMessage({ file, source });
      Atomics.wait(signal, 0, 0);
      const { imports, error } = receiveMessageOnPort(port).message;
      if (error !== undefined) throw new Error(error);
      return imports;
    };
    port.unref();
  }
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

  async run(file: string, timeout: number, stdout: (text: string) => void, stderr: (text: string) => void,
    parseImports?: (file: string, source: string) => string[]) {
    this.worker.on('message', stdout);
    for (const stream of [this.worker.stdout, this.worker.stderr]) stream.setEncoding('utf8').on('data', stderr);
    const channel = parseImports && new MessageChannel();
    const signal = channel && new Int32Array(new SharedArrayBuffer(4));
    const notify = (result: { imports: string[] } | { error: string }) => {
      if (!channel || !signal) return;
      channel.port1.postMessage(result);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    };
    if (channel && parseImports) {
      channel.port1.on('message', ({ file, source }: { file: string; source: string }) => {
        try {
          notify({ imports: parseImports(file, source) });
        } catch (error) {
          notify({ error: error instanceof Error ? error.message : String(error) });
        }
      });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.close();
    }, timeout);
    try {
      void this.ready.then(() => {
        if (timedOut || this.done) return;
        if (channel) this.worker.postMessage({ file, parser: { port: channel.port2, signal } }, [channel.port2]);
        else this.worker.postMessage({ file });
      });
      const code = await this.exited;
      if (this.error) stderr(this.error);
      return timedOut ? 124 : code;
    } finally {
      clearTimeout(timer);
      channel?.port1.close();
      channel?.port2.close();
    }
  }

  async close() {
    if (!this.done) await this.worker.terminate();
  }
}
