# How AgentBench Replay works

A run answers two questions. Did the proposed edits pass each task's tests? What did the agent retrieve, change and observe on the way there? The harness records enough detail to compare the second question independently of the first.

```mermaid
flowchart LR
  CLI[CLI] -->|run| Eval[runEval]
  UI[React replay] -->|HTTP| API[createApp]
  API -->|scripted rerun| Eval
  Tasks[Fixture suite] --> Eval
  Eval -->|one per task| WS[Workspace]
  WS --> VM[Fixture VM]
  WS --> Worker[Node worker]
  WS --> Native[Node subprocess]
  VM --> Reports[Test reporter]
  Worker --> Reports
  Native --> Reports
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

1. **Choose the work.** [The CLI](../src/cli/index.ts) and [the HTTP server](../src/server/index.ts) share [runEval](../src/harness/runner.ts). Scripted runs schedule up to four tasks concurrently and preserve selection order. The optional [live provider](../src/harness/providers.ts) runs serially with explicit CLI authorization. The web trigger accepts scripted configurations only.
2. **Apply a candidate repair.** [The suite](../src/tasks/suite.ts) packages starter code, tests and predetermined edits. The grep policy reads the implementation. The AST policy reads the tests and checks syntax. The policies can receive different patches, so their score gap alone cannot establish the effect of retrieval strategy.
3. **Record each tool call.** A fresh [Workspace](../src/harness/tools.ts) writes temporary fixture files. Only `main.mjs` accepts edits, and each literal match must be unique. The runner records tool arguments, retrieved context, output, patches, usage and timing. A successful edit invalidates an earlier pass. The runner closes the workspace in a finally block.
4. **Run the fixture tests.** Audited scripted edits run in a fresh [VM](../src/harness/fixture-vm.ts). Set `AGENTBENCH_FIXTURE_WORKERS=1` to run JSON Patch and the import resolver in [single-use workers](../src/harness/test-worker.ts) for comparison. Other inputs, including model edits, use a Node subprocess. The [reporter](../src/harness/test-reporter.ts) produces readable TAP, retained results, canonical records and uncertainty reasons. Use `AGENTBENCH_SUBPROCESS_TESTS=1` for the native reference path.
5. **Save and compare.** The [schema](../src/types.ts) nests turns inside task traces inside a run. [RunStore](../src/harness/store.ts) caches immutable recordings and summaries. [diffRuns](../src/harness/diff.ts) compares only shared task IDs in left-side order and pairs turns by array position. Metrics use B minus A. Timing, cost, token counts and action summaries do not decide tool equality.
6. **Inspect the evidence.** [App](../web/src/main.tsx) fetches a diff and both recordings. Overview groups pass outcomes. Inspector shows each side's evidence at the same one-based turn. [URL helpers](../web/src/replay-location.ts) preserve the selected pair, task, view and turn. A rerun creates a new recording using the selected scripted configuration and task IDs.

### Reading the demo

Both scripted agents start with `list_files`. Turn 2 diverges when one uses `grep_search` and the other uses `ast_chunk_search`. The bundled recordings score **5/8 and 7/8**. JSON Patch, import resolution and DAG scheduling improve. Semver regresses. The other four tasks pass on both sides.

The original recordings lack complete test evidence. A task can therefore have `firstDivergence: 2` and still be `unverified` at a later test turn. To investigate, follow `reporting` → `verification` → `inspector`. Fresh full captures can distinguish `equal` from `different`.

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

An exact ID opens a neighborhood. Use `path#name` for an ambiguous symbol. Other queries match names, summaries and test titles. Arrows point from the subject to the object. For example, an incoming `importsName` on `runEval` identifies a module importing that function. Paths show the shortest directed chain of concept relationships. They can span alternative execution modes and do not predict runtime control flow.

### Maintaining the graph

- [ontology.json](ontology.json) holds the human-authored layer. Each key is a concept with a summary, `code` references, unique `tests` title prefixes, optional `resources`, and `links` mapping relationship names to target concepts. Related tests are starting points, including tests for shared helpers. They do not imply end-to-end UI coverage.
- [map.mjs](../scripts/map.mjs) builds the source layer in memory from TypeScript and TSX in `src`, `web/src`, `scripts`, `tests` plus the Vite config and the map script itself. It indexes declarations, relative static imports, top-level named tests, fixture IDs, tool cases and the embedded reporter functions. It does not execute fixtures or read recording contents.
- The JSON export contains `nodes` with `id`, `kind`, `label` and optional relative `file` and one-based `line`, plus `edges` with `from`, `relation` and `to`. File IDs are paths. Declarations use `path#name`. Import links describe static dependencies, not all call sites or dynamic imports.
- Source locations refresh on each query. Update concept summaries and relationships by hand when behavior changes. The check validates references, while the [map tests](../tests/map.test.ts) exercise lookup and traversal.
