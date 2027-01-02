# How AgentBench Replay works

A run answers two questions. Did the proposed edits pass each task's tests? What did the agent retrieve, change and observe on the way there? The harness records enough detail to compare the second question independently of the first.

```mermaid
flowchart LR
  CLI[CLI] -->|run| Eval[runEval]
  UI[React replay] -->|HTTP| API[createApp]
  API -->|scripted rerun| Eval
  Tasks[Fixture suite] --> Eval
  Eval -->|one per task| WS[Workspace]
  WS --> Native[Test process]
  Native <-->|calls and values| Code[Process for code under test]
  Native --> Reports[Test reporter]
  Reports -->|test evidence| Trace[EvalRun]
  WS -->|retrieval and patches| Trace
  Trace --> Store[(JSON recordings)]
  CLI -->|diff| Compare[diffRuns]
  Store --> Compare
  Store --> API
  Compare --> API
  API -->|runs and comparison| UI
```

## From a task to a replay

1. **Choose the work.** [The CLI](../src/cli/index.ts) and [the HTTP server](../src/server/index.ts) share [runEval](../src/harness/runner.ts). Tasks run one at a time in selection order, so they do not compete for the machine while their latency is recorded. With `--attempts`, the runner repeats the whole selection, so a slow spell is spread over tasks. The optional [live provider](../src/harness/providers.ts) requires explicit CLI authorization. The web trigger accepts scripted configurations only.
2. **Apply a candidate repair.** [The suite](../src/tasks/suite.ts) packages starter code, tests and predetermined edits. The grep policy reads the implementation. The AST policy reads the tests and checks syntax. The policies can receive different patches, so their score gap alone cannot establish the effect of retrieval strategy.
3. **Record each tool call.** A fresh [Workspace](../src/harness/tools.ts) writes temporary fixture files. Only `main.mjs` accepts edits, and each literal match must be unique. The runner records tool arguments, retrieved context, output, patches, usage and timing. A successful edit invalidates an earlier pass. The runner closes the workspace in a finally block.
4. **Run the fixture tests.** Every policy and task uses the same path: check that the fixture tests are unchanged, then start fresh Node subprocesses with restricted file reads and a timeout. The tests and the code they test run in separate processes. In the test process, `./main.mjs` is a [generated stand-in](../src/harness/isolation.ts) that forwards calls over a socket. Nothing in the harness recognizes a particular fixture. The [reporter](../src/harness/test-reporter.ts) produces readable TAP, retained results, canonical records and uncertainty reasons. Its records carry a one-time key, and the code under test has no access to the assertions, runner or report pipes. See [writing tests](#writing-fixture-tests) and the [known limits](../PERF_DECISION_LOG.md#known-limits).
5. **Score the result.** After the agent's last action, the runner executes [hidden tests](../src/tasks/hidden.ts) once against the final source. A task passes only if the visible and hidden tests both pass. Scoring is not a turn and adds no agent latency.
6. **Save and compare.** The [schema](../src/types.ts) nests turns inside task traces inside a run. [RunStore](../src/harness/store.ts) caches immutable recordings and summaries. [diffRuns](../src/harness/diff.ts) compares only shared task IDs in left-side order and pairs turns by array position. [Attempts](../src/harness/attempts.ts) at a task share its ID and are averaged before tasks are. Trace fields compare the first attempt on each side. Metrics use B minus A. Timing, cost, token counts and action summaries do not decide tool equality.
7. **Inspect the evidence.** [App](../web/src/main.tsx) fetches a diff and both recordings. Overview groups pass outcomes. Inspector shows each side's evidence at the same one-based turn. [URL helpers](../web/src/replay-location.ts) preserve the selected pair, task, view and turn. A rerun creates a new recording using the selected scripted configuration and task IDs.

### Benchmarks for local models

`bench` uses a separate path from `run`. [Generators](../src/bench/generate.ts) build challenges from a seed, or [your own file](../src/bench/custom.ts) supplies them. [runBenchmark](../src/bench/run.ts) sends each one to a [model server](../src/bench/model.ts), carries out its tool requests on an [in-memory folder](../src/bench/folder.ts) or a coding `Workspace`, and [grades](../src/bench/grade.ts) the result. The answer is never part of a request. The output is an ordinary `EvalRun`, so the replay works unchanged.

A benchmark key hashes the challenges, instructions and grading. [rankRuns](../src/harness/ranking.ts) ranks any number of runs that share a key and rejects others. See the [benchmark guide](benchmarks.md).

### Reading repeated attempts

- **Pass@1** is the average pass rate over tasks. Repeats estimate it better. They do not turn it into "passed at least once".
- **Intervals** are approximate 95% ranges for repeating these same tasks. They say nothing about other tasks. Single attempts have no interval.
- **Improved or regressed** needs an interval for the change that excludes zero. Otherwise a task is `inconclusive`, unless every attempt on both sides passed or every one failed. Five attempts can separate 0/5 from 4/5, but not 2/5 from 4/5. Two or three attempts cannot establish a change on a single task.
- **Many tasks** mean many comparisons, so an occasional false change is expected. Prefer the suite interval for an overall claim.
- **Single attempts** on both sides still report the observed outcome, which may be chance.
- **Scripted agents** always repeat their outcome. For them, repeats only steady the latency average.

### Writing fixture tests

Tests call the code as if it were local. Return values, callbacks, class instances, promises, in-place changes to arguments and errors all work, and calls made in the same tick stay in the same tick. These differences remain:

- Import names directly: `import { Cache } from './main.mjs'`. Namespace and dynamic imports are rejected.
- Plain data is copied. Changes the code makes to an argument during a call are copied back. Changes made later, after an `await` or through a retained reference, are not. Return the value instead.
- Mocked globals and timers in the test do not affect the code. Pass a clock or callback, as the cache fixture does.
- A test class cannot extend a class from the code. This throws an error.
- Prefer asserting on data. A failed assertion on a class instance does not show its fields.

### Writing hidden tests

Every fixture needs an entry in `src/tasks/hidden.ts`. Without one, a run stops with an error.

- Check only behavior that the description or the visible tests specify. Change the inputs, not the requirements.
- Keep them out of `EvalTask`, whose contents reach agents. The code under test cannot read any test file.
- Add a repair to `tests/hidden.test.ts` that passes the visible tests without solving the problem. The hidden tests must reject it and accept the complete fix.
- Editing hidden tests changes their version. Comparisons with older recordings are then marked `mixedScoring`.

### Reading the demo

Both scripted agents start with `list_files`. Turn 2 diverges when one uses `grep_search` and the other uses `ast_chunk_search`. The bundled recordings score **5/8 and 7/8**. JSON Patch, import resolution and DAG scheduling improve. Semver regresses. The other four tasks pass on both sides.

The bundled recordings predate hidden tests, so the replay shows them as not recorded. They also lack complete test evidence. A task can therefore have `firstDivergence: 2` and still be `unverified` at a later test turn. To investigate, follow `reporting` → `verification` → `inspector`. Fresh full captures can distinguish `equal` from `different`.

## Query the ontology

After `npm ci`, run these commands from the repository root.

| Goal | Command |
| --- | --- |
| List concept IDs and summaries | `npm run -s map` |
| Find execution rules and tests | `npm run -s map -- execution` |
| Find the file, consumers and concepts for a symbol | `npm run -s map -- diffRuns` |
| See module dependencies and declarations | `npm run -s map -- src/harness/tools.ts` |
| Locate a task, tool or test | `npm run -s map -- ast-import-resolver`, `npm run -s map -- apply_edit`, `npm run -s map -- "hostile failure"` |
| Follow directed concept links | `npm run -s map -- --path replay verification` |
| Export all nodes and edges | `npm run -s map -- --json > /tmp/agentbench-map.json` |
| Detect dangling references and ambiguous test prefixes | `npm run -s map -- --check` |

An exact ID opens a neighborhood. Use `path#name` for an ambiguous symbol. Other queries match names, summaries and test titles. Arrows point from the subject to the object. For example, an incoming `importsName` on `runEval` identifies a module importing that function. Paths show the shortest directed chain of concept relationships. They do not predict runtime control flow.

### Maintaining the graph

- [ontology.json](ontology.json) holds the human-authored layer. Each key is a concept with a summary, `code` references, unique `tests` title prefixes, optional `resources`, and `links` mapping relationship names to target concepts. Related tests are starting points, including tests for shared helpers. They do not imply end-to-end UI coverage.
- [map.mjs](../scripts/map.mjs) builds the source layer in memory from TypeScript and TSX in `src`, `web/src`, `scripts`, `tests` plus the Vite config and the map script itself. It indexes declarations, relative static imports, top-level named tests, fixture IDs, tool cases and the embedded reporter functions. It does not execute fixtures or read recording contents.
- The JSON export contains `nodes` with `id`, `kind`, `label` and optional relative `file` and one-based `line`, plus `edges` with `from`, `relation` and `to`. File IDs are paths. Declarations use `path#name`. Import links describe static dependencies, not all call sites or dynamic imports.
- Source locations refresh on each query. Update concept summaries and relationships by hand when behavior changes. The check validates references, while the [map tests](../tests/map.test.ts) exercise lookup and traversal.
