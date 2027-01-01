import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
import { childReporter } from './test-reporter.js';

const typescriptRoot = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const testTimeout = 5000;
const outputLimit = 48_000;
const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
// Fixtures requiring host-realm APIs use a fresh Node test worker.
const vmFixtures = new Set([
  'lru-ttl-cache', 'semver-range-parser', 'cron-next-run', 'sliding-window-limiter',
  'sql-builder-escape', 'async-dag-scheduler',
]);
export function prestartsTestWorker(task: EvalTask) {
  return suite.includes(task) && !vmFixtures.has(task.id) &&
    process.env.AGENTBENCH_SUBPROCESS_TESTS !== '1' && process.env.AGENTBENCH_COLD_TEST_WORKERS !== '1';
}
const resolverSource = /^import ts from 'typescript';\n/;
const resolverParse = /const tree = ts\.createSourceFile\(from, source, ts\.ScriptTarget\.Latest, true\);\n  return tree\.statements\.filter\(node => ts\.isImportDeclaration\(node\) && ts\.isStringLiteral\(node\.moduleSpecifier\)\)\n    \.map\(node => resolveImport\(from, node\.moduleSpecifier\.text, files\)\);/;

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

type Result = Pick<TraceTurn, 'output' | 'exitCode' | 'diff' | 'testStatus' | 'testOutput'> & { context?: TraceTurn['context'] };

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

function testResult(code: number, passed: boolean, report: string, stdout = '', stderr = '', digest = '',
  stdoutBytes?: string, stderrBytes?: string): Result {
  const incomplete = (digest ? '[output truncated]' : '') + (code === 124 ? '[command timed out]' : '');
  const output = [stdout, stderr, report].join('').slice(0, outputLimit) +
    ((digest || stdout.length + stderr.length + report.length > outputLimit) ? '\n[output truncated]' : '') +
    (code === 124 ? '\n[command timed out]' : '');
  return { output, testOutput: { report, stdout, stderr, incomplete: incomplete + digest,
    ...(stdoutBytes && { stdoutBytes }), ...(stderrBytes && { stderrBytes }) },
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
    let passed = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, testTimeout);
    child.stdout!.on('data', stdout.write);
    child.stderr!.on('data', stderr.write);
    (child.stdio[3] as NodeJS.ReadableStream).setEncoding('utf8').on('data', report.write);
    child.stdio[4]!.on('data', () => { passed = true; });
    child.on('error', error => { clearTimeout(timer); resolve(testResult(1, false, '', '', error.message)); });
    child.on('close', code => {
      clearTimeout(timer);
      const a = stdout.close(), b = stderr.close(), c = report.close();
      resolve(testResult(timedOut ? 124 : code ?? 1, code === 0 && !timedOut && passed,
        c.prefix.trimEnd(), a.prefix, normalizeDagStderr ? b.prefix.replaceAll(cwd, '<workspace>') : b.prefix,
        [a.digest, b.digest, c.digest].some(Boolean) ? [a.digest, b.digest, c.digest].join(':') : '',
        a.invalidBytes, b.invalidBytes));
    });
  });
}

function node(args: string[], cwd: string): Promise<Result> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { PATH: dirname(process.execPath), NO_COLOR: '1', TZ: 'UTC', LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, testTimeout);
    const collect = (text: string) => {
      truncated ||= output.length + text.length > outputLimit;
      if (output.length < outputLimit) output += text.slice(0, outputLimit - output.length);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    child.on('error', error => { clearTimeout(timer); resolve({ output: error.message, exitCode: 1 }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({
        output: output.replaceAll(cwd, '<workspace>').trimEnd() +
          (truncated ? '\n[output truncated]' : '') + (timedOut ? '\n[command timed out]' : ''),
        exitCode: timedOut ? 124 : code ?? 1,
      });
    });
  });
}

export class Workspace {
  private worker?: TestWorker;

  private constructor(private readonly cwd: string, private readonly paths: string[], private readonly scripted?: EvalTask) {}

  static async create(task: EvalTask, scripted = false) {
    const cwd = await mkdtemp(join(tmpdir(), 'agentbench-'));
    const paths = Object.keys(task.files);
    try {
      for (const file of paths) {
        if (!/^[\w.-]+\.mjs$/.test(file)) throw new Error('Invalid fixture file: ' + file);
        await writeFile(join(cwd, file), task.files[file]);
      }
      await mkdir(join(cwd, 'node_modules'));
      await symlink(typescriptRoot, join(cwd, 'node_modules/typescript'), 'junction');
      const workspace = new Workspace(cwd, paths, scripted && suite.includes(task) ? task : undefined);
      if (workspace.scripted && prestartsTestWorker(task)) workspace.worker = new TestWorker();
      return workspace;
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
  }

  async close() {
    try { await this.worker?.close(); }
    finally { await rm(this.cwd, { recursive: true, force: true }); }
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
    const read = (file: string) => readFile(join(this.cwd, file), 'utf8');
    try {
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
          if (this.scripted && process.env.AGENTBENCH_SUBPROCESS_TESTS !== '1') {
            const source = await read('main.mjs');
            if (this.trustedSource(source)) {
              try {
                compileFixture(source, 'main.mjs');
                return ok(output);
              } catch { /* Let the native ESM parser report errors. */ }
            }
          }
          const result = await node(['--check', 'main.mjs'], this.cwd);
          return { ...result, output: result.output || output };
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
              if (vmFixtures.has(this.scripted.id) && !starterDag) {
                try {
                  const result = await runFixture(source, tests);
                  return testResult(result.exitCode, result.exitCode === 0, result.output);
                }
                catch { /* Unsupported fixture: use the native test runner. */ }
              } else if (!starterDag) {
                let testDir = this.cwd;
                let parser: typeof parseImportSpecifiers | undefined;
                if (this.scripted.id === 'ast-import-resolver' && process.env.AGENTBENCH_WORKER_TYPESCRIPT !== '1' &&
                    resolverSource.test(source) && resolverParse.test(source)) {
                  testDir = await mkdtemp(join(this.cwd, 'prepared-'));
                  await Promise.all([
                    writeFile(join(testDir, 'main.mjs'), source.replace(resolverSource, '').replace(resolverParse,
                      'return globalThis.fixtureImportSpecifiers(from, source).map(specifier => resolveImport(from, specifier, files));')),
                    writeFile(join(testDir, 'main.test.mjs'), tests),
                  ]);
                  parser = parseImportSpecifiers;
                }
                const worker = this.worker ?? new TestWorker();
                this.worker = undefined;
                const stdout = captureStream(), stderr = captureStream(), report = capture();
                let passed = false;
                let code: number;
                try {
                  code = await worker.run(join(testDir, 'main.test.mjs'), testTimeout, report.write,
                    text => stderr.write(Buffer.from(text)), parser, value => { passed = value; },
                    { stdout: stdout.write, stderr: stderr.write });
                } finally {
                  if (parser) await rm(testDir, { recursive: true, force: true });
                }
                const a = stdout.close(), b = stderr.close(), c = report.close();
                return testResult(code, code === 0 && passed, c.prefix.trimEnd(), a.prefix, b.prefix,
                  [a.digest, b.digest, c.digest].some(Boolean) ? [a.digest, b.digest, c.digest].join(':') : '',
                  a.invalidBytes, b.invalidBytes);
              }
            }
          }
          return await nativeTests(this.cwd, starterDag);
        }
      }
    } catch (error) {
      return { output: error instanceof Error ? error.message : String(error), exitCode: 1,
        ...(name === 'run_tests' ? { testStatus: 'failed' } : {}) };
    }
  }
}
