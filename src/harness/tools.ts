import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile as readCallback, writeFile as writeCallback } from 'node:fs';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, open, realpath, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createTwoFilesPatch } from 'diff';
import ts from 'typescript';
import type { EvalTask, ToolName, TraceTurn } from '../types.js';
import { compileFixture, runFixture } from './fixture-vm.js';
import { scriptedEdit, suite } from '../tasks/suite.js';
import { TestWorker } from './test-worker.js';
import { childReporter, type ReportRecord } from './test-reporter.js';

const readFile = promisify(readCallback);
const writeFile = promisify(writeCallback);
const typescriptRoot = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const testTimeout = 5000;
const outputLimit = 48_000;
const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
// Only explicitly audited scripted fixtures may use a VM.
const syncFixtures = new Set([
  'lru-ttl-cache', 'semver-range-parser', 'cron-next-run', 'sql-builder-escape',
  'json-patch-rfc6902', 'ast-import-resolver',
]);
const asyncFixtures = new Set(['sliding-window-limiter', 'async-dag-scheduler']);

function usesFixtureVM(task: EvalTask) {
  if (task.id === 'json-patch-rfc6902' || task.id === 'ast-import-resolver') {
    if (process.env.AGENTBENCH_FIXTURE_WORKERS === '1' || process.env.AGENTBENCH_COLD_TEST_WORKERS === '1') return false;
    if (task.id === 'ast-import-resolver' && process.env.AGENTBENCH_WORKER_TYPESCRIPT === '1') return false;
  }
  return syncFixtures.has(task.id) || asyncFixtures.has(task.id);
}

export function prestartsTestWorker(task: EvalTask) {
  return suite.includes(task) && !usesFixtureVM(task) &&
    process.env.AGENTBENCH_SUBPROCESS_TESTS !== '1' && process.env.AGENTBENCH_COLD_TEST_WORKERS !== '1';
}
const resolverSource = /^import ts from 'typescript';\n/;
const resolverParse = /const tree = ts\.createSourceFile\(from, source, ts\.ScriptTarget\.Latest, true\);\n  return tree\.statements\.filter\(node => ts\.isImportDeclaration\(node\) && ts\.isStringLiteral\(node\.moduleSpecifier\)\)\n    \.map\(node => resolveImport\(from, node\.moduleSpecifier\.text, files\)\);/;

function prepareResolver(source: string) {
  if (!resolverSource.test(source) || !resolverParse.test(source)) return;
  return source.replace(resolverSource, '').replace(resolverParse,
    'return globalThis.fixtureImportSpecifiers(from, source).map(specifier => resolveImport(from, specifier, files));');
}

function parseImportSpecifiers(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  return tree.statements.flatMap(node =>
    ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) ? [node.moduleSpecifier.text] : []);
}

const starterTrees = new WeakMap<EvalTask, Map<string, ts.SourceFile>>();

function searchTree(file: string, source: string, task?: EvalTask) {
  if (!task || source !== task.files[file]) return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let trees = starterTrees.get(task);
  if (!trees) {
    trees = new Map();
    starterTrees.set(task, trees);
  }
  const existing = trees.get(file);
  if (existing?.text === source) return existing;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  trees.set(file, tree);
  return tree;
}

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
  stderrSegments?: string[]): Result {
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
    ...(stdoutBytes && { stdoutBytes }), ...(stderrBytes && { stderrBytes }), ...(stderrSegments && { stderrSegments }) },
    exitCode: passed ? 0 : code || 1, testStatus: passed ? 'passed' : 'failed' };
}

function nativeTests(cwd: string, normalizeDagStderr: boolean): Promise<Result> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [
      '--disable-warning=ExperimentalWarning', permissionFlag,
      '--allow-fs-read=' + cwd, '--allow-fs-read=' + typescriptRoot,
      '--test', '--experimental-test-isolation=none', '--test-reporter=' + childReporter, 'main.test.mjs',
    ], {
      cwd, env: { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    const stdout = captureStream(), stderr = captureStream(), report = capture();
    const records = reportRecords();
    let passed = false, complete = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, testTimeout);
    child.stdout!.on('data', stdout.write);
    child.stderr!.on('data', stderr.write);
    (child.stdio[3] as NodeJS.ReadableStream).setEncoding('utf8').on('data', report.write);
    createInterface({ input: child.stdio[4] as NodeJS.ReadableStream }).on('line', line => {
      try {
        const value = JSON.parse(line);
        if (typeof value === 'boolean') { passed = value; complete = true; }
        else records.write(value);
      } catch { records.write({ unverified: 'invalid reporter record' }); }
    });
    child.on('error', error => { clearTimeout(timer); resolve(testResult(1, false, '', '', error.message,
      '', undefined, undefined, records)); });
    child.on('close', code => {
      clearTimeout(timer);
      const a = stdout.close(), b = stderr.close(), c = report.close();
      const stderrSegments = normalizeDagStderr ? workspaceSegments(b.prefix, cwd) : undefined;
      resolve(testResult(timedOut ? 124 : code ?? 1, code === 0 && !timedOut && passed,
        c.prefix.trimEnd(), a.prefix, stderrSegments?.join('<workspace>') ?? b.prefix,
        [a.digest, b.digest, c.digest].some(Boolean) ? [a.digest, b.digest, c.digest].join(':') : '',
        a.invalidBytes, b.invalidBytes, records, complete, stderrSegments));
    });
  });
}

function workspaceSegments(text: string, cwd: string) {
  return text.includes(cwd) ? text.split(cwd) : undefined;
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
  private worker?: TestWorker;
  private dependency?: Promise<void>;

  private constructor(private readonly cwd: string, private readonly paths: string[], private readonly scripted?: EvalTask) {}

  static async create(task: EvalTask, scripted = false) {
    const cwd = await mkdtemp(join(tmpdir(), 'agentbench-'));
    const paths = Object.keys(task.files);
    try {
      for (const file of paths) {
        if (!/^[\w.-]+\.mjs$/.test(file)) throw new Error('Invalid fixture file: ' + file);
        await writeFile(join(cwd, file), task.files[file]);
      }
      const workspace = new Workspace(cwd, paths, scripted && suite.includes(task) ? task : undefined);
      if (!workspace.scripted) await workspace.linkTypeScript();
      if (workspace.scripted && prestartsTestWorker(task)) workspace.worker = new TestWorker(true);
      return workspace;
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
  }

  async close() {
    try { await this.worker?.close(); }
    finally { await this.removeFiles(); }
  }

  private async removeFiles() {
    // A VM-only workspace usually contains just two known files. Avoid a
    // recursive directory walk, but handle unexpected leftovers and retries.
    if (this.scripted && !this.dependency) {
      await Promise.allSettled(this.paths.map(file => unlink(join(this.cwd, file))));
      try { await rmdir(this.cwd); return; }
      catch { /* Fall through to the regular cleanup. */ }
    }
    await rm(this.cwd, { recursive: true, force: true });
  }

  // The VM calls the host parser directly. Only native module loading needs
  // the on-disk package. Share setup if a workspace runs more than one test.
  private linkTypeScript() {
    const modules = join(this.cwd, 'node_modules');
    return this.dependency ??= mkdir(modules).then(() =>
      symlink(typescriptRoot, join(modules, 'typescript'), 'junction'));
  }

  private useFastTests() {
    return !!this.scripted && process.env.AGENTBENCH_SUBPROCESS_TESTS !== '1';
  }

  private trustedSource(source: string) {
    const task = this.scripted;
    if (!task) return false;
    if (source === task.files['main.mjs']) return true;
    return (['baseline-grep-v1', 'ast-lsp-v2'] as const).some(config => {
      let expected = task.files['main.mjs'];
      for (const { match, replacement } of scriptedEdit(task.id, config).edits) {
        const index = expected.indexOf(match);
        if (index < 0 || expected.indexOf(match, index + 1) >= 0) return false;
        expected = expected.slice(0, index) + replacement + expected.slice(index + match.length);
      }
      return source === expected;
    });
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
            const tree = searchTree(file, await read(file), this.scripted);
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
          let source: string | undefined;
          try { source = await read('main.mjs'); }
          catch { unverifiedReasons.push('could not validate syntax-check source bytes'); }
          if (source !== undefined && this.useFastTests() && this.trustedSource(source)) {
            try {
              compileFixture(source, 'main.mjs');
              return ok(output);
            } catch { /* Let the native ESM parser report errors. */ }
          }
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
          let starterDag = false;
          if (this.scripted) {
            const [source, tests] = await Promise.all([read('main.mjs'), read('main.test.mjs')]);
            const audited = tests === this.scripted.files['main.test.mjs'] && this.trustedSource(source);
            starterDag = audited && this.scripted.id === 'async-dag-scheduler' && source === this.scripted.files['main.mjs'];
            if (audited && this.useFastTests()) {
              const resolver = this.scripted.id === 'ast-import-resolver';
              const prepared = resolver && process.env.AGENTBENCH_WORKER_TYPESCRIPT !== '1'
                ? prepareResolver(source) : undefined;
              if (usesFixtureVM(this.scripted) && !starterDag && (!resolver || prepared)) {
                try {
                  const adapter = resolver ? parseImportSpecifiers :
                    this.scripted.id === 'json-patch-rfc6902' ? 'json-patch' : undefined;
                  const result = await runFixture(prepared ?? source, tests, {
                    adapter, synchronous: syncFixtures.has(this.scripted.id),
                  });
                  const records = reportRecords(), report = capture();
                  for (const value of result.records) records.write(value);
                  report.write(result.output);
                  const c = report.close();
                  return testResult(result.exitCode, result.exitCode === 0, c.prefix, '', '', c.digest ? '::' + c.digest : '',
                    undefined, undefined, records, true);
                }
                catch { /* Unsupported fixture: use the native test runner. */ }
              } else if (!starterDag) {
                await this.linkTypeScript();
                let testDir = this.cwd;
                let parser: typeof parseImportSpecifiers | undefined;
                if (prepared) {
                  testDir = await mkdtemp(join(this.cwd, 'prepared-'));
                  await Promise.all([
                    writeFile(join(testDir, 'main.mjs'), prepared),
                    writeFile(join(testDir, 'main.test.mjs'), tests),
                  ]);
                  parser = parseImportSpecifiers;
                }
                const worker = this.worker ?? new TestWorker(true);
                this.worker = undefined;
                const stdout = captureStream(), stderr = captureStream(), report = capture();
                const records = reportRecords();
                let passed = false, complete = false;
                let code: number;
                try {
                  code = await worker.run(join(testDir, 'main.test.mjs'), testTimeout, report.write,
                    text => stderr.write(Buffer.from(text)), parser, value => { passed = value; complete = true; },
                    { stdout: stdout.write, stderr: stderr.write }, records.write);
                } finally {
                  if (parser) await rm(testDir, { recursive: true, force: true });
                }
                const a = stdout.close(), b = stderr.close(), c = report.close();
                return testResult(code, code === 0 && passed, c.prefix.trimEnd(), a.prefix, b.prefix,
                  [a.digest, b.digest, c.digest].some(Boolean) ? [a.digest, b.digest, c.digest].join(':') : '',
                  a.invalidBytes, b.invalidBytes, records, complete);
              }
            }
          }
          await this.linkTypeScript();
          // Node resolves imported modules through symlinks before enforcing read permissions.
          return await nativeTests(await realpath(this.cwd), starterDag);
        }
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
