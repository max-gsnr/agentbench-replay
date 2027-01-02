import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createTwoFilesPatch } from 'diff';
import ts from 'typescript';
import type { EvalTask, HiddenResult, ToolName, TraceTurn } from '../types.js';
import { codeSide, importedNames, standInModule } from './isolation.js';
import { childReporter, type ReportRecord } from './test-reporter.js';

const typescriptRoot = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const testTimeout = 5000;
const outputLimit = 48_000;
const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';

type Result = Pick<TraceTurn, 'output' | 'exitCode' | 'diff' | 'testStatus' | 'testOutput' |
  'unverifiedReasons' | 'outputSegments'> & { context?: TraceTurn['context'] };

function capture() {
  let prefix = '';
  let overflow: ReturnType<typeof createHash> | undefined;
  return {
    write(text: string) {
      if (!overflow && prefix.length + text.length > outputLimit) {
        overflow = createHash('sha256').update(prefix, 'utf16le');
      }
      overflow?.update(text, 'utf16le');
      prefix += text.slice(0, Math.max(0, outputLimit - prefix.length));
    },
    close: () => ({ prefix, digest: overflow?.digest('hex') ?? '' }),
  };
}

function captureStream() {
  const text = capture();
  const decoder = new StringDecoder('utf8');
  const validator = new TextDecoder('utf-8', { fatal: true });
  let hash: ReturnType<typeof createHash> | undefined;
  let invalid = false;
  return {
    write(bytes: Buffer) {
      (hash ??= createHash('sha256')).update(bytes);
      if (!invalid) {
        try { validator.decode(bytes, { stream: true }); } catch { invalid = true; }
      }
      text.write(decoder.write(bytes));
    },
    close() {
      text.write(decoder.end());
      if (!invalid) {
        try { validator.decode(); } catch { invalid = true; }
      }
      return { ...text.close(), invalidBytes: invalid ? hash?.digest('hex') : undefined };
    },
  };
}

function reportRecords() {
  const canonical = capture(), authored = capture();
  const reasons = new Set<string>();
  let results = '';
  return {
    write(value: ReportRecord) {
      if ('result' in value) results += value.result;
      else if ('canonical' in value) canonical.write(value.canonical + '\n');
      else if ('authored' in value) authored.write(JSON.stringify(value.authored) + '\n');
      else reasons.add(value.unverified);
    },
    close(overflow: boolean, complete: boolean) {
      const data = canonical.close(), text = authored.close();
      if (data.digest) reasons.add('canonical diagnostics truncated');
      if (text.digest) reasons.add('authored messages truncated');
      if (overflow) reasons.add('report truncated');
      if (!complete) reasons.add('summary not delivered');
      return { canonical: data.prefix.trimEnd().split('\n').filter(Boolean),
        ...(results && { results: results.trimEnd() }),
        ...(text.prefix && { authored: text.prefix }),
        unverified: [...reasons].sort() };
    },
  };
}

function testResult(code: number, passed: boolean, report: string, stdout = '', stderr = '', digest = '',
  stdoutBytes?: string, stderrBytes?: string, records?: ReturnType<typeof reportRecords>, complete = false,
  stdoutSegments?: string[], stderrSegments?: string[]): Result {
  const incomplete = (digest ? '[output truncated]' : '') + (code === 124 ? '[command timed out]' : '');
  const reportOverflow = Boolean(digest.split(':')[2]);
  const outputOverflow = Boolean(digest || stdout.length + stderr.length + report.length > outputLimit);
  const metadata = records?.close(reportOverflow, complete);
  const output = [stdout, stderr, report].join('').slice(0, outputLimit) +
    (outputOverflow ? '\n[output truncated]' : '') +
    (outputOverflow && metadata?.results ? '\n[retained test results]\n' + metadata.results : '') +
    (code === 124 ? '\n[command timed out]' : '');
  if (metadata) {
    if (outputOverflow) metadata.unverified.push('captured output truncated');
    if (code === 124) metadata.unverified.push('command timed out');
    if (stdoutBytes || stderrBytes) metadata.unverified.push('output includes undecodable bytes');
  }
  const retained = reportOverflow && metadata?.results ? report + '\n[report truncated; retained test results]\n' + metadata.results : report;
  return { output, testOutput: { report: retained, stdout, stderr, incomplete: incomplete + digest, ...metadata,
    ...(stdoutBytes && { stdoutBytes }), ...(stderrBytes && { stderrBytes }), ...(stdoutSegments && { stdoutSegments }), ...(stderrSegments && { stderrSegments }) },
    exitCode: passed ? 0 : code || 1, testStatus: passed ? 'passed' : 'failed' };
}

async function nativeTests(cwd: string, testRoot: string, sources: string[], isolated: boolean): Promise<Result> {
  const permissions = (...paths: string[]) => ['--disable-warning=ExperimentalWarning', permissionFlag,
    ...[...paths, typescriptRoot].map(path => '--allow-fs-read=' + path)];
  const env = { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' };
  const child = spawn(process.execPath, [...permissions(cwd),
    '--test', '--experimental-test-isolation=none', '--test-reporter=' + childReporter, 'main.test.mjs',
  ], { cwd: testRoot, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', isolated ? 'pipe' : 'ignore'] });
  // Authenticate reporter records.
  const key = randomUUID();
  const pipes = child.stdio as unknown as (Socket | null)[];
  pipes[5]?.on('error', () => {}).end(key);
  // The code under test gets one end of a socket and no other descriptor of
  // the test process. It can read its own source but no tests, which would
  // give away expected values. Drop our copy so that either side notices the other exit.
  const code = isolated && pipes[6] ? spawn(process.execPath, [...permissions(join(cwd, 'node_modules'), ...sources), '--input-type=module', '--eval', codeSide],
    { cwd, env, stdio: [pipes[6], 'pipe', 'pipe'] }) : undefined;
  pipes[6]?.destroy();

  const children = [child, ...(code ? [code] : [])];
  // Capture each process separately. Their relative timing is not evidence.
  const streams = children.map(() => [captureStream(), captureStream()]);
  const report = capture(), records = reportRecords();
  let passed = false, complete = false, timedOut = false;
  const stop = () => children.forEach(process => process.kill('SIGKILL'));
  const timer = setTimeout(() => { timedOut = true; stop(); }, testTimeout);
  children.forEach((process, i) => {
    process.stdout?.on('data', streams[i][0].write);
    process.stderr?.on('data', streams[i][1].write);
  });
  pipes[3]?.setEncoding('utf8').on('data', report.write);
  if (pipes[4]) createInterface({ input: pipes[4] }).on('line', line => {
    try {
      if (!line.startsWith(key)) throw new Error('Unauthenticated record');
      const value = JSON.parse(line.slice(key.length));
      if (typeof value === 'boolean') { passed = value; complete = true; }
      else records.write(value);
    } catch { records.write({ unverified: 'invalid reporter record' }); }
  });
  let codes: (number | null)[];
  try {
    codes = await Promise.all(children.map(async process => (await once(process, 'close'))[0] as number | null));
  } catch (error) {
    stop();
    return testResult(1, false, '', '', (error as Error).message, '', undefined, undefined, records);
  } finally { clearTimeout(timer); }

  const combine = (index: number) => {
    const parts = streams.map(pair => pair[index].close());
    return { prefix: parts.map(part => part.prefix).join(''), digest: parts.map(part => part.digest).filter(Boolean).join('+'),
      invalidBytes: parts.map(part => part.invalidBytes).filter(Boolean).join('+') || undefined };
  };
  const a = combine(0), b = combine(1), c = report.close();
  const stdoutSegments = workspaceSegments(a.prefix, testRoot, cwd), stderrSegments = workspaceSegments(b.prefix, testRoot, cwd);
  const exitCode = timedOut ? 124 : codes.every(value => value === 0) ? 0 : codes.find(value => value) ?? 1;
  return testResult(exitCode, exitCode === 0 && passed,
    c.prefix.trimEnd(), stdoutSegments?.join('<workspace>') ?? a.prefix, stderrSegments?.join('<workspace>') ?? b.prefix,
    [a.digest, b.digest, c.digest].some(Boolean) ? [a.digest, b.digest, c.digest].join(':') : '',
    a.invalidBytes, b.invalidBytes, records, complete, stdoutSegments, stderrSegments);
}

function workspaceSegments(text: string, ...roots: string[]) {
  const segments = roots.reduce((parts, root) => parts.flatMap(part => part.split(root)), [text]);
  return segments.length > 1 ? segments : undefined;
}

async function nativeSyntaxCheck(cwd: string): Promise<Result> {
  // On macOS Node 22 can exit before a pipe drains, silently losing all but
  // 8192 bytes. A file descriptor receives synchronous diagnostics on exit.
  const path = join(cwd, '.syntax-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    const child = spawn(process.execPath, ['--check', 'main.mjs'], {
      cwd,
      env: { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' },
      stdio: ['ignore', file.fd, file.fd],
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, testTimeout);
    let code: number | null;
    try { [code] = await once(child, 'close'); }
    catch (error) {
      return { output: (error as Error).message, exitCode: 1, unverifiedReasons: ['syntax-check subprocess failed to start'] };
    } finally { clearTimeout(timer); }

    const stream = captureStream();
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) stream.write(chunk);
    const { prefix, digest, invalidBytes } = stream.close();
    const outputSegments = workspaceSegments(prefix, cwd) ?? (prefix || code !== 0 ? [prefix] : undefined);
    const unverifiedReasons = [
      ...(digest ? ['syntax-check output truncated'] : []),
      ...(code && !timedOut && !prefix ? ['syntax check failed without diagnostics'] : []),
      ...(invalidBytes ? ['syntax-check output contains undecodable bytes'] : []),
      ...(timedOut ? ['syntax check timed out'] : code === null ? ['syntax check terminated without an exit code'] : []),
    ];
    return {
      output: (outputSegments?.join('<workspace>') ?? prefix).trimEnd() +
        (digest ? '\n[output truncated]' : '') + (timedOut ? '\n[command timed out]' : ''),
      exitCode: timedOut ? 124 : code ?? 1,
      ...(outputSegments && { outputSegments }),
      ...(unverifiedReasons.length && { unverifiedReasons }),
    };
  } finally {
    try { await file.close(); }
    finally { await rm(path, { force: true }); }
  }
}

export class Workspace {
  private constructor(private readonly cwd: string, private readonly paths: string[],
    private readonly tests: string | undefined) {}

  static async create(task: EvalTask) {
    const cwd = await mkdtemp(join(tmpdir(), 'agentbench-'));
    const paths = Object.keys(task.files);
    try {
      for (const file of paths) {
        if (!/^[\w.-]+\.mjs$/.test(file)) throw new Error('Invalid fixture file: ' + file);
        await writeFile(join(cwd, file), task.files[file]);
      }
      await mkdir(join(cwd, 'node_modules'));
      await symlink(typescriptRoot, join(cwd, 'node_modules/typescript'), 'junction');
      return new Workspace(cwd, paths, task.files['main.test.mjs']);
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
  }

  async close() {
    await rm(this.cwd, { recursive: true, force: true });
  }

  private async execute(tests: string) {
    // Node resolves imported modules through symlinks before enforcing read permissions.
    const cwd = await realpath(this.cwd), testRoot = join(cwd, '.tests');
    const names = importedNames(tests);
    await mkdir(testRoot, { recursive: true });
    await writeFile(join(testRoot, 'main.test.mjs'), tests);
    if (names) await writeFile(join(testRoot, 'main.mjs'), standInModule(names, cwd));
    const sources = this.paths.filter(path => path !== 'main.test.mjs').map(path => join(cwd, path));
    return await nativeTests(cwd, testRoot, sources, names !== undefined);
  }

  /** Run tests the agent never sees. Call once, after its last action. */
  async score(tests: string): Promise<HiddenResult> {
    const version = createHash('sha256').update(tests).digest('hex').slice(0, 16);
    try {
      const { output, testStatus, testOutput } = await this.execute(tests);
      return { passed: testStatus === 'passed', version, output, unverified: testOutput?.unverified ?? [] };
    } catch (error) {
      return { passed: false, version, output: error instanceof Error ? error.message : String(error),
        unverified: ['hidden tests did not run'] };
    }
  }

  async run(name: ToolName, args: Record<string, string>): Promise<Result> {
    const ok = (output: string, context?: TraceTurn['context']): Result =>
      context === undefined ? { output, exitCode: 0 } : { output, exitCode: 0, context };
    const unverifiedReasons: string[] = [];
    const read = async (file: string) => {
      const bytes = await readFile(join(this.cwd, file));
      if (!isUtf8(bytes)) unverifiedReasons.push('fixture source contains undecodable bytes: ' + file);
      return bytes.toString('utf8');
    };
    const run = async (): Promise<Result> => {
      switch (name) {
        case 'list_files':
          return ok(this.paths.join('\n'));
        case 'read_file': {
          if (!this.paths.includes(args.file)) throw new Error('Not a fixture file: ' + args.file);
          const content = await read(args.file);
          return ok(content, [{ file: args.file, label: 'full file', content }]);
        }
        case 'grep_search': {
          if (!args.query) throw new Error('Query required');
          const matches = [];
          for (const file of this.paths) {
            for (const [i, line] of (await read(file)).split('\n').entries()) {
              if (line.includes(args.query)) matches.push({ file, label: 'L' + (i + 1), content: line });
            }
          }
          return ok(matches.map(match => match.file + ':' + match.label + ': ' + match.content.trim()).join('\n') || 'No matches', matches);
        }
        case 'ast_chunk_search': {
          if (!args.query) throw new Error('Query required');
          const matches: TraceTurn['context'] = [];
          for (const file of this.paths) {
            const tree = ts.createSourceFile(file, await read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
            const visit = (node: ts.Node) => {
              if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
                   ts.isVariableDeclaration(node) || ts.isFunctionExpression(node)) &&
                   node.name?.getText(tree) === args.query) {
                const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
                matches.push({ file, label: args.query + ' · L' + line, content: node.getText(tree) });
              }
              ts.forEachChild(node, visit);
            };
            visit(tree);
          }
          return ok(matches.map(match => match.file + ' · ' + match.label + '\n' + match.content).join('\n\n') || 'No matching declarations', matches);
        }
        case 'lsp_diagnostics': {
          const output = 'Node syntax check: no diagnostics in main.mjs';
          try { await read('main.mjs'); }
          catch { unverifiedReasons.push('could not validate syntax-check source bytes'); }
          const result = await nativeSyntaxCheck(await realpath(this.cwd));
          return { ...result, output: result.exitCode === 0 && !result.output ? output : result.output };
        }
        case 'apply_edit': {
          if (args.file !== 'main.mjs' || !args.match || typeof args.replacement !== 'string' || args.replacement.length > 24_000) {
            throw new Error('Expected a source edit with a nonempty match and replacement text');
          }
          const before = await read(args.file);
          const index = before.indexOf(args.match);
          if (index === -1 || before.indexOf(args.match, index + 1) !== -1) throw new Error('Match must occur exactly once');
          const after = before.slice(0, index) + args.replacement + before.slice(index + args.match.length);
          if (before === after) throw new Error('Edit would not change the file');
          await writeFile(join(this.cwd, args.file), after);
          return { output: 'Updated ' + args.file, exitCode: 0,
            diff: createTwoFilesPatch('a/' + args.file, 'b/' + args.file, before, after, '', '') };
        }
        case 'run_tests': {
          // Apply the same preflight to every policy. Run only the staged files.
          const tests = await readFile(join(this.cwd, 'main.test.mjs'));
          if (this.tests === undefined || !tests.equals(Buffer.from(this.tests))) {
            throw new Error('Fixture test bytes changed');
          }
          if (this.paths.includes('main.mjs')) await read('main.mjs');
          return await this.execute(this.tests);
        }
        default: throw new Error('Tool not available: ' + name);
      }
    };
    try {
      const result = await run();
      return unverifiedReasons.length ? { ...result, unverifiedReasons: [...unverifiedReasons, ...(result.unverifiedReasons ?? [])] } : result;
    } catch (error) {
      return { output: error instanceof Error ? error.message : String(error), exitCode: 1,
        ...(unverifiedReasons.length && { unverifiedReasons }),
        ...(name === 'run_tests' ? { testStatus: 'failed' } : {}) };
    }
  }
}
