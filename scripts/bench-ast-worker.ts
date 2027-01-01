import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { scriptedEdit, suite } from '../src/tasks/suite.js';

type Report = {
  start: number; cacheReady: number; reporterReady: number; dependencyReady: number; done: number;
  output: string; execArgv: string[];
};

export async function profileAstWorker() {
  const fixture = suite.find(task => task.id === 'ast-import-resolver')!;
  const edits = scriptedEdit(fixture.id, 'ast-lsp-v2').edits;
  const source = edits.reduce((text, edit) => text.replace(edit.match, () => edit.replacement), fixture.files['main.mjs']);
  const tests = fixture.files['main.test.mjs'];
  const scratch = await mkdtemp(join(tmpdir(), 'agentbench-ast-profile-'));
  const tsURL = import.meta.resolve('typescript');
  const native = join(scratch, 'native');
  const prepared = join(scratch, 'prepared');
  const measure = async (work: () => number) => {
    await work();
    const samples = [];
    for (let i = 0; i < 11; i++) samples.push(await work());
    return samples;
  };

  try {
    const compile = () => {
      const start = performance.now();
      const inputs = [
        ['src/main.ts', 'import UI from "./ui"; import "./lib"; import "../shared/types.ts";'],
        ['main.ts', '// import "./fake"\nimport "external";'],
      ];
      const entries = inputs.map(([file, text]) => {
        const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
        return [file, text, tree.statements.flatMap(node =>
          ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) ? [node.moduleSpecifier.text] : [])];
      });
      return { ms: performance.now() - start, entries };
    };
    const prepareSamples = await measure(() => compile().ms);
    const { entries } = compile();
    const specializedSource = source.replace("import ts from 'typescript';", `
      const ts = {
        ScriptTarget: { Latest: 99 },
        createSourceFile(file, text) {
          const entry = ${JSON.stringify(entries)}.find(row => row[0] === file && row[1] === text);
          if (!entry) throw new Error('Missing precompiled TypeScript input');
          return { statements: entry[2].map(text => ({ moduleSpecifier: { text } })) };
        },
        isImportDeclaration: () => true,
        isStringLiteral: () => true,
      };
    `);
    await Promise.all([mkdir(native), mkdir(prepared)]);
    await Promise.all([
      writeFile(join(native, 'main.mjs'), source.replace("import ts from 'typescript';", `import ts from ${JSON.stringify(tsURL)};`)),
      writeFile(join(native, 'main.test.mjs'), tests),
      writeFile(join(prepared, 'main.mjs'), specializedSource),
      writeFile(join(prepared, 'main.test.mjs'), tests),
    ]);
    const probe = async (dir: string, cache: boolean) => {
      const start = performance.now();
      const entry = new URL('data:text/javascript,' + encodeURIComponent(`
        import { parentPort, workerData } from 'node:worker_threads';
        const start = performance.now();
        if (workerData.cache) {
          const { constants, enableCompileCache, flushCompileCache } = await import('node:module');
          const { status, message } = enableCompileCache(workerData.scratch);
          if (status !== constants.compileCacheStatus.ENABLED && status !== constants.compileCacheStatus.ALREADY_ENABLED) throw Error(message);
          process.on('exit', () => flushCompileCache());
        }
        const cacheReady = performance.now();
        const { run } = await import('node:test');
        const { tap } = await import('node:test/reporters');
        const reporterReady = performance.now();
        if (workerData.tsURL) await import(workerData.tsURL);
        const dependencyReady = performance.now();
        let output = '';
        for await (const chunk of run({ files: [workerData.file], isolation: 'none' }).compose(tap)) {
          output += chunk;
        }
        parentPort.postMessage({ start, cacheReady, reporterReady, dependencyReady,
          done: performance.now(), output, execArgv: process.execArgv });
      `));
      const worker = new Worker(entry, {
        execArgv: [], env: {}, workerData: {
          cache, scratch, file: join(dir, 'main.test.mjs'), tsURL: dir === native ? tsURL : null,
        },
      });
      const exit = once(worker, 'exit');
      const [result] = await Promise.race([once(worker, 'message'), exit.then(([code]) => {
        throw Error('Profile worker exited before reporting: ' + code);
      })]) as [Report];
      const [code] = await exit;
      assert.equal(code, 0);
      assert.deepEqual(result.execArgv, []);
      assert.match(result.output, /^# pass 2$/m);
      assert.match(result.output, /^# fail 0$/m);
      assert.deepEqual(result.output.match(/^ok \d+ - .+$/gm), [
        'ok 1 - finds extensionless, explicit and directory imports',
        'ok 2 - ignores import-like comments and leaves packages unresolved',
      ]);
      return {
        wallMs: performance.now() - start,
        startMs: result.start - start,
        cacheSetupMs: result.cacheReady - result.start,
        reporterMs: result.reporterReady - result.cacheReady,
        dependencyMs: result.dependencyReady - result.reporterReady,
        testMs: result.done - result.dependencyReady,
      };
    };
    const groups = {
      original: [] as Awaited<ReturnType<typeof probe>>[],
      warmCompileCache: [] as Awaited<ReturnType<typeof probe>>[],
      precompiledInputs: [] as Awaited<ReturnType<typeof probe>>[],
    };
    await probe(native, false);
    const seed = await probe(native, true);
    await probe(prepared, false);
    const variants = [
      [groups.original, native, false],
      [groups.warmCompileCache, native, true],
      [groups.precompiledInputs, prepared, false],
    ] as const;
    for (let i = 0; i < 11; i++) {
      for (let offset = 0; offset < variants.length; offset++) {
        const [group, dir, cache] = variants[(i + offset) % variants.length];
        group.push(await probe(dir, cache));
      }
    }
    const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    return {
      prepareMedianMs: median(prepareSamples), prepareSamples, seed,
      ...Object.fromEntries(Object.entries(groups).map(([name, samples]) => [name, {
        median: Object.fromEntries(Object.keys(seed).map(key => [key, median(samples.map(sample => sample[key as keyof typeof seed]))])),
        samples,
      }])),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
