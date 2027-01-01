import { dirname } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { reporterSource, type ReportRecord } from './test-reporter.js';

const entry = new URL('data:text/javascript,' + encodeURIComponent(reporterSource + `
  import { once } from 'node:events';
  import { dirname } from 'node:path';
  import { run } from 'node:test';
  import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
  if (!workerData) captureHeadersProbe();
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
  const source = run({ files: [file], isolation: 'none' });
  const summary = ({counts}) => parentPort.postMessage(counts.tests > 0 && counts.passed === counts.tests && counts.failed === 0);
  const log = (channel, message) => (channel === 'stdout' ? process.stdout : process.stderr).write(message);
  for await (const chunk of renderTests(source, summary, log, dirname(file), value => parentPort.postMessage(value))) {
    parentPort.postMessage(String(chunk));
  }
`));

export class TestWorker {
  private readonly worker: Worker;
  private readonly exited: Promise<number>;
  private readonly ready: Promise<void>;
  private done = false;
  private error = '';

  constructor(certifiedFixture = false) {
    this.worker = new Worker(entry, {
      workerData: certifiedFixture,
      execArgv: [],
      env: { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' },
      stdout: true,
      stderr: true,
    });
    this.worker.on('error', error => { this.error = error.message; });
    this.exited = new Promise(resolve => this.worker.once('exit', code => {
      this.done = true;
      resolve(code);
    }));
    this.ready = new Promise(resolve => this.worker.once('online', resolve));
  }

  async run(file: string, timeout: number, stdout: (text: string) => void, stderr: (text: string) => void,
    parseImports?: (file: string, source: string) => string[], summary?: (passed: boolean) => void,
    streams?: { stdout: (bytes: Buffer) => void; stderr: (bytes: Buffer) => void }, record?: (value: ReportRecord) => void) {
    this.worker.on('message', (message: string | boolean | ReportRecord) => {
      if (typeof message === 'string') stdout(message);
      else if (typeof message === 'boolean') summary?.(message);
      else record?.(message);
    });
    if (streams) {
      this.worker.stdout.on('data', streams.stdout);
      this.worker.stderr.on('data', streams.stderr);
    } else {
      this.worker.stdout.setEncoding('utf8').on('data', stderr);
      this.worker.stderr.setEncoding('utf8').on('data', stderr);
    }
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
