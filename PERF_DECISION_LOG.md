# AgentBench Replay performance decision log

**Reproduce:** After `npm ci` on Node.js 22.12 or later, run **`npm run bench`** from the repository root. No API key, running app, or prebuilt frontend is needed. The command reports raw samples, median milliseconds per operation, and speedups against the checked-in baseline. It also verifies that the real scripted runs still pass 5/8 and 7/8.

## Goal and result

Reduce the time spent running, saving, loading, and comparing coding-agent evaluations without changing fixture outcomes, weakening the boundary for model-generated code, or serving stale on-disk recordings. The target was **100×**. Iteration 3 reached **3.19×** end-to-end versus baseline. These are elapsed-time measurements, not CPU, energy, or memory savings.

## Before and after

### Iteration 3 (pre-started, single-use native ESM workers)

Use `npm run bench` for the default, `AGENTBENCH_COLD_TEST_WORKERS=1 npm run bench` to start the worker only when tests are requested, or `AGENTBENCH_SUBPROCESS_TESTS=1 npm run bench` to force the original subprocess path. The complete two-suite benchmark includes worker startup; the host-realm microbenchmark reuses a workspace across iterations but consumes a fresh worker each time.

| Operation (median ms) | Baseline | Iteration 1 | Iteration 2 | Iteration 3 |
| --- | ---: | ---: | ---: | ---: |
| Both scripted 8-task suites | 2045.530170 | 1159.342276 | 738.127342 | **641.251564** |
| Diff of bundled runs | 0.019294456 | 0.004599892 | 0.006326640 | 0.004562040 |
| Store: list | 0.618233300 | 0.093601550 | 0.080374400 | 0.093611000 |
| Store: get | 0.270410750 | 0.026116550 | 0.025824850 | 0.032268200 |
| HTTP: GET /api/runs | 2.060166050 | 0.933998500 | 0.860148600 | 1.045663400 |
| HTTP: GET /api/diff | 1.232783800 | 1.018515050 | 0.610714000 | 0.687161750 |
| HTTP: GET /api/runs/:id | 1.094377500 | 0.759754800 | 0.672212000 | 0.623149000 |
| HTTP: GET /favicon.svg | 0.555908900 | 0.481411350 | 0.372955950 | 0.363993100 |

Unchanged server/store operations vary between runs. A fresh main-branch benchmark before editing measured **754.834682 ms** for the dual suite; delaying worker startup until the test turn measured **657.161449 ms**, versus **641.251564 ms** with pre-started workers. The earlier exploratory round also favored pre-starting: **637.955602 ms** cold versus **579.206006 ms** pre-started. These are independent warm benchmark runs; the difference is not a confidence interval. The edited AST-resolver cold worker probe measured **262.670510 ms** versus **310.377811 ms** native in its run; the default benchmark repeated the cold-workspace-reuse probe at **315.572576 ms** versus **338.077009 ms** native. The generic native test probe on an edited cache fixture measured **58.077252 ms**; this is not the cost of the AST resolver, which also loads TypeScript.

| Decision and goal | Problem and reason | Potential problems and fixes |
| --- | --- | --- |
| Use a single-use worker for the JSON Patch and AST-resolver fixtures; pre-start it while other task turns run | Preserve real ESM, native intrinsics and the Node TAP reporter without moving the test into the harness's VM realm. Starting on demand helped less than overlapping startup (measurements above). A persistent same-isolate probe with `node:test.run({ isolation: 'none' })` failed to finish two requests within **201.274 ms** and **201.487 ms**; this prototype did not establish a viable reusable runner. | Sharing module caches, test registration, or globals across runs would change isolation. Each request consumes a worker and repeats native module loading; the parent terminates on timeout, drains it before workspace deletion, and uses a fresh worker next time. Worker threads are **not** process/OS isolation; arbitrary, edited outside the audited scripts, and model-generated code stay on permission-limited subprocesses. |
| Certify the exact bundled starter as well as the scripted revisions | Allows testing every buggy and fixed state on the intended runtime, including states that were previously not routed to the fast path. The native reference still runs unchanged. | The DAG starter can create a burst of recursive async failures, so route that exact starter to the one-shot worker, not the same-thread VM. Tests compare status, exit code, TAP result names and totals for all 16 starter/fixed combinations, plus both complete scripted configurations. |
| Keep the original subprocess opt-out and test the worker failure boundary | Tests demonstrate an infinite loop times out, a thrown assertion is contained, an explicit worker exit is contained, and a later fresh worker has no prior global state. | This proves containment for these cases, not arbitrary native crashes, OOM, or a same-thread async VM loop. The VM is limited to known bundled bytes; it does not provide general termination guarantees. Node timing, stacks, and reporter-specific detail are not byte-identical between backends; the repository checks semantic TAP equivalence, not full output or identical process isolation. Use the subprocess opt-out for that stronger boundary and exact native reporting. |

### Iteration 2 (VM fast path and pre-serialized HTTP)

Same Node.js 24.24.0 and four-CPU host and batch sizes as Iteration 1 for matching rows. `npm run bench` prints ratios against both historical runs; `AGENTBENCH_SUBPROCESS_TESTS=1 npm run bench` forces native syntax and test subprocesses for the whole run. The default benchmark additionally performs same-process, same-edited-fixture comparisons against the native paths.

| Operation | Baseline ms | Iteration 1 ms | Iteration 2 ms | Iteration 1 / 2 |
| --- | ---: | ---: | ---: | ---: |
| Both scripted 8-task suites | 2045.530170 | 1159.342276 | 738.127342 | 1.571× |
| Diff of bundled runs | 0.019294456 | 0.004599892 | 0.006326640 | 0.727× |
| Store: list | 0.618233300 | 0.093601550 | 0.080374400 | 1.165× |
| Store: get | 0.270410750 | 0.026116550 | 0.025824850 | 1.011× |
| HTTP: GET /api/runs | 2.060166050 | 0.933998500 | 0.860148600 | 1.086× |
| HTTP: GET /api/diff | 1.232783800 | 1.018515050 | 0.610714000 | 1.668× |
| HTTP: GET /api/runs/:id | 1.094377500 | 0.759754800 | 0.672212000 | 1.130× |
| HTTP: GET /favicon.svg | 0.555908900 | 0.481411350 | 0.372955950 | 1.291× |
| Isolated native syntax check (unchanged starter) | — | 36.214495 | 41.198011 | 0.879× |
| Isolated native fixture test (unchanged starter) | — | 74.135098 | 69.817943 | 1.062× |

The pure diff, store and static asset implementations were unchanged in Iteration 2; differences in those rows show between-run variation. The HTTP comparison also avoids recomputing a diff on a hit. These runs do not isolate the precise savings attributable to transport, response serialization, or comparison.

| Decision and goal | Problem and reason | Risk and remedy |
| --- | --- | --- |
| Compile the trusted scripted source as a V8 script for syntax diagnostics | Same edited file: **0.225583 ms** including disk read and eligibility check, versus **43.387007 ms** using the native subprocess. For the audited module shape only, replace known static imports and remove declaration exports before compilation. | This is not a general ESM parser. Unknown source, unsupported syntax, or compilation failure goes to native `node --check`, preserving its exact diagnostics. The opt-out also uses the native parser. |
| Execute six audited bundled fixtures in fresh VM contexts | The same edited cache fixture took **1.617622 ms** versus **78.112433 ms** native. The test harness runs the existing callbacks, including promise-returning ones, and emits the required TAP version, test names/statuses, and counts. | `node:vm` is not a security boundary or full `node:test` implementation. Only explicitly eligible bundled scripted sources and unchanged test bytes may enter it; all model/custom code and other fixtures remain native. Unsupported registration or compilation falls back. The JSON Patch fixture needs a native `structuredClone` realm and the AST resolver needs TypeScript-created arrays; parity tests exposed both issues, so those fixtures stay native instead of changing assertion semantics. Node-specific diagnostics and TAP timing are not byte-identical; use `AGENTBENCH_SUBPROCESS_TESTS=1` for the full native reporter. |
| Cache serialized HTTP responses after metadata validation | Repeated list/get/diff calls can reuse serialized buffers; diff hits also skip diff generation. Match inputs by ordered object identity from the existing metadata-validating store, including all summaries for a list. | No cache hit bypasses a store read/validation or Host/Origin checks. Missing files are still missing, and an external overwrite changes the object identity. Use weak identity references, an 8 MiB buffer budget, and a 128-entry cap; oversized bodies are sent but not cached. Regression tests warm all three endpoints, then overwrite and remove a recording externally. |

**Remaining measured costs.** Creating and closing one workspace (including staging two files and creating the dependency link): **0.802022 ms**; known-source translation plus V8 compilation: **0.005829 ms**; unified patch creation for the cache fixture (line comparison plus rendering): **0.023046 ms**; a full loopback HTTP request/response against the empty 204 favicon route: **0.206811 ms**. The last includes client/server JS and TCP, not a separately timed syscall floor. The diff probe does not isolate the library's LCS portion. These are measured component costs, not additive lower bounds. Median summed tool times across both suites were **881 ms** tests, **63 ms** edits, **30 ms** AST lookup, **24 ms** diagnostics, **11 ms** reads and **8 ms** grep; they overlap across workers. The two native-only fixture types still account for four native test invocations across the suites, so improving or amortizing their startup is the next experiment. A native edited test in this run takes longer than the entire **20.455302 ms** 100× budget at the median; this does not prove further improvement is impossible.

### Iteration 1 (historical)

Node.js 24.24.0; Linux 6.8.0-1060-aws; Intel Xeon, four available CPUs. Each number is the median; ratios use unrounded values. A higher ratio is better. The worker-only and cache rounds are separate runs on the same machine, not paired experiments; variation in unchanged paths is a noise check, not a speedup attribution.

| Operation | Baseline ms | Workers ms | Workers + cache ms | Final ms | Baseline / final |
| --- | ---: | ---: | ---: | ---: | ---: |
| Both scripted 8-task suites | 2045.530170 | 948.879655 | 1267.852200 | 1159.342276 | 1.764× |
| Diff of bundled runs | 0.019294456 | 0.017377262 | 0.018742496 | 0.004599892 | 4.195× |
| Store: list | 0.618233300 | 0.561914650 | 0.087060150 | 0.093601550 | 6.605× |
| Store: get | 0.270410750 | 0.240381400 | 0.027841200 | 0.026116550 | 10.354× |
| HTTP: GET /api/runs | 2.060166050 | 1.476647000 | 1.113926250 | 0.933998500 | 2.206× |
| HTTP: GET /api/diff | 1.232783800 | 1.025465700 | 0.883545650 | 1.018515050 | 1.210× |
| HTTP: GET /api/runs/:id | 1.094377500 | 1.236244400 | 1.160343150 | 0.759754800 | 1.440× |
| HTTP: GET /favicon.svg | 0.555908900 | 0.610915350 | 0.503847900 | 0.481411350 | 1.155× |

**Method.** One warmup sample per operation; five individual full-suite samples (baseline then AST in each); eleven samples of 500 calls for the pure diff; eleven samples of 20 calls for each store/HTTP operation; eleven single samples for each isolated subprocess probe. The benchmark discards the warmup. HTTP includes the loopback request and response consumption, and JSON parsing for API responses. The static probe uses the same SVG bytes the build copies to `web/dist`; the initial runs used `web/dist`, and the final command uses `web/public` to remove the build precondition. There is no cold-disk, large-recording, private-provider, or browser performance benchmark here.

To measure a fresh baseline on the same machine, create a separate worktree at `2e727bce78c57ce82a1a50476d77c30dea2e8cea`, copy this branch's `scripts/bench.ts` and `scripts/bench-baseline.json` into its `scripts/`, and copy the `bench` npm script. Install dependencies there and run the same command. Compare its **medianMs** fields with the current branch's; the built-in **speedup** is always versus the stored historical baseline. Do not run the two benchmarks concurrently.

## Decisions, risks, and recovery

| Decision and code goal | Evidence and rationale | Possible problem | Recovery or next experiment |
| --- | --- | --- | --- |
| Run independent scripted tasks in a bounded pool (`src/harness/runner.ts`) without changing fixture order | Serial execution measured 2045.530 ms; the worker-only round reached 948.880 ms. A pool of up to four overlaps real subprocess work; indexed results preserve order. Each task still has one fresh workspace. The live provider stays serial. | More CPU/RAM contention and inflated per-turn latencies; a failed workspace setup could leave other jobs running. | Cap workers at both available parallelism and four. Stop scheduling on failure, wait for started workers to finish cleanup, then propagate the error. On constrained machines benchmark 1/2/4 workers and expose a concurrency override if needed. |
| Cache parsed recordings and per-file summaries (`src/harness/store.ts`, `src/file-cache.ts`) | Before caching, warm list/get took 0.618233/0.270411 ms; final took 0.093602/0.026117 ms. Reusing parsing and counting work still allows refresh to discover external CLI writes. | Stale entries after edits/removals; memory growth; aliasing mutable return values. | Validate each hit using device, inode, size, nanosecond mtime and ctime; enumerate current filenames on each list; exercise replacements/removals and corrupt files in tests. Limit each cache to 128 entries and 8 MiB of source bytes (heap overhead can exceed that). Current consumers treat results as read-only; if mutable callers are introduced, use a separate copy-returning API or enforce read-only objects. |
| Cache static bytes in `src/server/index.ts` | Avoid a file open/read on repeated hits; tiny favicon improved 0.555909 → 0.481411 ms in the final sample, but the worker-only round was slower than baseline, so confidence in this small gain is limited. | Stale assets on rebuild or high memory use; a hit still uses a stat. | Same metadata validation and bounds as the recording cache. For larger deployment workloads, profile real bundle hits; consider immutable hashed bundles and browser cache headers independently. |
| Aggregate common-task metrics in one pass and reject different tool names before building signatures (`src/harness/diff.ts`) | The bundled diff improved 0.019294 → 0.004600 ms. Align using a map, preserve A order, and use the unchanged normalized signature for distinct turns that share a tool. | A rewrite could change floating-point summation order, empty overlap, or divergence behavior. | Accumulate each side in the original order; retain the same denominator and signature; verify existing tests on empty overlap, equivalent runs and real recorded divergence. |
| Reuse derived filter lists and patch lines in `web/src/main.tsx` | The previous code filtered or split again on every render even when inputs were unchanged. Memo keys are the input task array/filter and the current patch string. **No browser speedup is claimed.** | Stale derived values if a caller mutates inputs in place; tiny memo overhead on frequent changes. | Keep fetched comparison data immutable; if profiling shows no useful gain, remove the memoization. |
| Keep native Node test and syntax subprocesses (`src/harness/tools.ts`) | The final probes measured 74.135 ms for one isolated fixture test and 36.214 ms for one isolated syntax check. Preserving real TAP, Node parser semantics, and process termination is more important than substituting faster but incompatible execution. | Startup remains recurrent; in-process execution would change process isolation, environment, module state, and how timers/failures terminate. | Benchmark a dedicated persistent worker only after proving it can preserve these contracts, or an explicit fixture-only fast path with reference TAP and diagnostic comparisons. Do not use `node:vm` as a replacement protection boundary. |
| Do not add a TypeScript compiler/lib cache or a second in-memory workspace | Diagnostics are Node `--check`, not a TypeScript program, and AST lookup constructs individual source trees; there is no compiler lib load to reuse. The fixture tests execute real files, so filesystem content must remain authoritative. | Switching parsers could silently accept/reject different syntax. A second file map risks stale reads or edits diverging from what the child executes. | If diagnostics become a measured priority, compare outputs against the Node parser; if I/O grows, benchmark safe file staging and cache only data with reliable invalidation. |

## Iteration 1 measured limits—not a proof of global optimality

- The final two-suite wall median was **1159.342276 ms**; the historical 100× budget is **20.455302 ms**. At least one real fixture test is required for each suite, and the measured **single** isolated fixture-test median was **74.135098 ms** (its samples are printed by the benchmark). That single-operation median already exceeds the entire 100× budget on this machine using the current execution path. It is an empirical constraint, not a universal lower bound or an assertion that every task takes the same time.
- Median summed per-tool durations across both suites: **2020 ms** fixture tests, **367 ms** syntax checks, **110 ms** edits and patch creation combined, **27 ms** AST lookup, **14 ms** file reads, **5 ms** grep, **0 ms** file listing at the recorded 1 ms resolution. These are medians of sums of per-turn wall times that overlap across workers. They do not add up to elapsed time. The test probe includes V8 startup, Node's test infrastructure, test execution, and output collection; it does **not** separately time those components. The edit measurement includes diff generation; it is not a standalone LCS measurement.
- The final warm store get (**0.026117 ms**) still checks disk metadata. The HTTP run request (**0.759755 ms**) also serializes the trace, uses a loopback request, and parses the response. Those are measured scopes, not separately identified costs: subtracting their medians would not isolate transport or serialization. An optional pre-serialized response cache might help but would trade against memory and invalidate on the same file changes.
- An OpenAI-compatible provider was not exercised. Network and model timing depend on the endpoint and are neither included nor estimated. Potential improvements include reuse of connections and coordinated provider concurrency under explicit rate limits; no live-provider speedup is claimed.
- No finite benchmark proves that nothing more can be improved. To test the 100× target further, first profile Node startup versus test execution, then measure fewer subprocess launches in a separately isolated, contract-tested mode. Measure CPU and peak memory alongside wall time before changing the pool size. A native patch generator is only worth investigating if large-input profiling finds patch generation material. Replaying recorded results instead of executing tests would be faster, but it would not answer the same question.

## Per-hot-spot closure

These are measured costs and constraints of the retained design, not proofs of physical minima. Parallel turn totals overlap. A 100× result would require **20.455302 ms** for both suites, versus the measured **641.251564 ms**.

| Hot spot | Iteration 3 measured cost | Attempt and result | Remaining constraint / next valid experiment |
| --- | --- | --- | --- |
| Bundled test execution | **718 ms** summed turn time; edited cache VM probe **1.449805 ms**; edited AST resolver cold worker **315.572576 ms** | VM for eligible fixtures, cold then pre-started single-use worker for the two realm-sensitive fixtures; persistent in-isolate probe did not work | Fresh workers pay startup and TypeScript load; shared module and test state would need a demonstrated reset contract. Separate TypeScript initialization from test runtime before trying a snapshot or worker-side cache. |
| Arbitrary/native test execution | **58.077252 ms** edited cache fixture subprocess | Retained subprocess rather than moving arbitrary code into a worker | Fresh process and its permission boundary are required by this design. A process with realm reuse is not equivalent; no safe broader optimization measured. |
| Workspace and ordinary reads | **0.753346 ms** create/stage/close probe; **14 ms** summed read-file and **12 ms** grep turns | Retained disk as the authoritative source for native tooling; no second file-map experiment | Files must exist for native ESM and tests. Directories may be staged differently, but timings do not establish a filesystem minimum. |
| AST lookup and syntax checking | **36 ms** and **6 ms** summed respectively; translated V8 compilation **0.004762 ms** | In-process compile on audited source, native fallback for general ESM | General diagnostics need the real ESM parser; AST lookup still parses edited bytes. Can profile per-file AST reuse if it becomes material. |
| Edit/diff generation | **26 ms** summed edit turns; patch probe **0.031188 ms**; recorded comparison **0.004562 ms** | Existing single-pass comparison; no replacement patch engine attempted | Distinct files still need comparison and patch formatting. No separate LCS/syscall-floor claim. |
| Store and HTTP | **0.032268 ms** warm get; **0.623149 ms** full HTTP get; empty loopback response **0.215683 ms** | Existing metadata-validated value and serialized response caches; no new transport change | The design validates externally writable files and performs a complete loopback request. The empty request measures more than TCP and does not isolate a syscall minimum. |
