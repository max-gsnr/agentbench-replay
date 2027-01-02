# AgentBench Replay performance decision log

> **Current policy (Round 20).** Benchmark integrity outranks speed. The VM, worker, source-rewriting and concurrent-scheduling optimizations described in Rounds 1–19 have been removed because they changed what the tool reported about agents. Those sections are kept as a record of the experiment. Their commands, environment variables and speedups do not apply to the current code. The 100× target was exploratory and is retired.

**Reproduce:** After `npm ci` on Node.js 22.12 or later, run `npm run bench` for absolute timings, or `npm run bench:paired -- <checkout>` to compare evidence, elapsed time and recorded agent latency with another revision.

Latest: [Round 21](#round-21--verdicts-the-code-under-test-cannot-forge), including [known limits](#known-limits). The policy change is in [Round 20](#round-20--native-execution-is-the-only-path).

## Before and after

The Iteration 1–4 sections below preserve historical decisions and single-session observations, **not current benchmarks or guaranteed values**. Values not replicated by the independent audit (including the exploratory I1 variants and persistent-worker cutoff) are historical observations only. See the final sections for current measurements and reproduction instructions. Rounds 1–11 cover earlier audits.

### Iteration 4 (prepare the AST resolver without loading TypeScript in its test worker)

Node **24.24.0**, Linux **6.8.0-1060-aws**, Intel Xeon, four available CPUs. Run `npm run bench` for the retained path and `AGENTBENCH_WORKER_TYPESCRIPT=1 npm run bench` for the identical harness with TypeScript loaded in the AST-resolver worker. The five-sample wall-time medians were **152.534847 ms** and **560.606721 ms**, respectively (**3.68×**); summed test turns fell from **686 ms** to **254 ms**. The edited AST-resolver fresh-worker probe fell from **293.732876 ms** to **54.831267 ms** (**5.36×**). The pre-edit checkout measured **682.576700 ms** wall and **281.599001 ms** for the edited AST-resolver worker. Historical and toggle runs are separate samples, not paired confidence intervals; changes in untouched endpoints are not attributed to this optimization.

| Operation (median ms) | Baseline | Iteration 1 | Iteration 2 | Iteration 3 | Iteration 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Both scripted 8-task suites | 2045.530170 | 1159.342276 | 738.127342 | 641.251564 | **152.534847** |
| Diff of bundled runs | 0.019294456 | 0.004599892 | 0.006326640 | 0.004562040 | 0.004865556 |
| Store: list | 0.618233300 | 0.093601550 | 0.080374400 | 0.093611000 | 0.084074700 |
| Store: get | 0.270410750 | 0.026116550 | 0.025824850 | 0.032268200 | 0.028273100 |
| HTTP: GET /api/runs | 2.060166050 | 0.933998500 | 0.860148600 | 1.045663400 | 0.820371550 |
| HTTP: GET /api/diff | 1.232783800 | 1.018515050 | 0.610714000 | 0.687161750 | 0.497211950 |
| HTTP: GET /api/runs/:id | 1.094377500 | 0.759754800 | 0.672212000 | 0.623149000 | 0.557460100 |
| HTTP: GET /favicon.svg | 0.555908900 | 0.481411350 | 0.372955950 | 0.363993100 | 0.377131050 |

**Worker profile.** The entry was already plain JavaScript with `execArgv: []` before Iteration 4; the probe asserts empty worker flags and supplies an empty worker environment, so the parent’s `tsx` loader is not initialized there. The fixture itself imports TypeScript. The instrumented variants use 11 fresh workers each in rotating order after one warmup per variant. Timings split worker startup (construction to first timed entry statement), cache setup, Node test API/reporter imports, explicit TypeScript import, then real test/report execution. Importing TypeScript early lets us measure it separately; this probe is not the same as the uninstrumented tool above. Independent phase medians need not add to the wall median, which includes worker exit.

| Profile variant (median ms) | Startup | Cache setup | Reporter | TypeScript import | Tests + reporter output | Total wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original, no cache | 33.841036 | 0.003116 | 5.394591 | 228.936740 | 18.309809 | 291.348499 |
| Warm Node compile cache | 29.572835 | 0.304168 | 5.960324 | 132.777794 | 16.961875 | 189.346230 |
| Precomputed fixture inputs, no TypeScript in worker | 31.846660 | 0.002767 | 4.738667 | 0.001136 | 12.457163 | 54.556503 |

| Decision and goal | Problem and reason | Potential problems and fixes |
| --- | --- | --- |
| Try Node’s worker-side compile cache to reuse compiler bytecode across fresh workers | A cold cache seeding worker took **287.073866 ms**. The warm cache helped (**291.348499 → 189.346230 ms**, **1.54×**) but still executed TypeScript in each isolate. It lost to eliminating that initialization and was not retained. The cache was seeded and used only in the benchmark’s temporary directory; no application cache or runtime-specific startup snapshot is shipped. | Runtime-version and disk-cache dependence and no elimination of module evaluation. Use a fresh cache per benchmark; production takes the faster no-cache path. A startup snapshot was not needed to test the requested cache-or-snapshot approach. |
| Try precompiling the AST resolver’s literal inputs with TypeScript on the parent | Precomputing both import lists took **0.027406 ms** in the warm parent; the edited fixture with these precomputed inputs passed at **54.556503 ms**. This demonstrates the cost of removing the worker import. The benchmark-only lookup rejects unrecognized input rather than silently giving a wrong answer. | A fixed input table specializes behavior to the test cases and could hide bugs or go stale when tests change. Do not ship it in the runner. |
| Prepare a separate ESM copy of the audited AST resolver, using a parser bridge to the existing parent-side TypeScript instance | Keep the edited resolver and genuine native Node test runner. Transform only the exact known parser expression, not the task’s candidate-selection logic, and use real TypeScript for every source string, not a precomputed answer table. The worker creates its result array in its own realm. Results above show **5.36×** on the edited resolver. | A source/test mismatch never opts in; a parser-expression mismatch or the worker opt-out keeps direct worker loading. Staged files are separate from the traced workspace sources and are removed after the worker exits. The private channel exists only for this audited test and closes on exit or timeout; parser errors are reported to the test. The parser parses only short trusted inputs on the parent and is not itself a terminable boundary. Arbitrary code still uses the permission-limited subprocess, and `AGENTBENCH_SUBPROCESS_TESTS=1` uses untouched files and native execution (audited traces still normalize TAP). Regression coverage includes verified fixture outcomes and TAP counts, empty/nonempty parser returns, parser errors, and the existing worker hang/crash tests. |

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

Unchanged server/store operations vary between runs. Historical default/cold medians were **641.251564 / 657.161449 ms**; the auditor replayed this revision and measured **469.299040 / 453.406324 ms**, with overlapping ranges (**440.757609–506.523244 / 451.611677–503.837338 ms**). Do not attribute a causal suite-level gain to pre-starting from these independent runs. The historical edited AST-resolver fresh worker/native reference was **315.572576 / 338.077009 ms**; the auditor measured **217.255953 / 243.047241 ms**. The generic edited cache fixture native probe (**58.077252 ms** historically, **46.337720 ms** in the audit) excludes TypeScript.

| Decision and goal | Problem and reason | Potential problems and fixes |
| --- | --- | --- |
| Use a single-use worker for the JSON Patch and AST-resolver fixtures; pre-start it while other task turns run | Preserve real ESM, native intrinsics and the Node TAP reporter without moving the test into the harness's VM realm. Starting on demand helped less than overlapping startup (measurements above). A persistent same-isolate probe with `node:test.run({ isolation: 'none' })` failed to finish two requests within **201.274 ms** and **201.487 ms**; this prototype did not establish a viable reusable runner. | Sharing module caches, test registration, or globals across runs would change isolation. Each request consumes a worker and repeats native module loading; the parent terminates on timeout, drains it before workspace deletion, and uses a fresh worker next time. Worker threads are **not** process/OS isolation; arbitrary, edited outside the audited scripts, and model-generated code stay on permission-limited subprocesses. |
| Certify the exact bundled starter as well as the scripted revisions | Allows testing every buggy and fixed state on the intended runtime, including states that were previously not routed to the fast path. The native reference still runs unchanged. | The DAG starter can create a burst of recursive async failures, so route that exact starter to the one-shot worker, not the same-thread VM. Tests compare status, exit code, TAP result names and totals for all 16 starter/fixed combinations, plus both complete scripted configurations. |
| Keep the original subprocess opt-out and test the worker failure boundary | Tests demonstrate an infinite loop times out, a thrown assertion is contained, an explicit worker exit is contained, and a later fresh worker has no prior global state. | This proves containment for these cases, not arbitrary native crashes, OOM, or a same-thread async VM loop. The VM is limited to known bundled bytes; it does not provide general termination guarantees. Node timing, stacks, and reporter-specific detail are not byte-identical between backends; the repository checks semantic TAP equivalence, not full output or identical process isolation. Use the subprocess opt-out for that stronger boundary, not for byte-identical TAP in audited traces. |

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
| Execute six audited bundled fixtures in fresh VM contexts | The same edited cache fixture took **1.617622 ms** versus **78.112433 ms** native. The test harness runs the existing callbacks, including promise-returning ones, and emits the required TAP version, test names/statuses, and counts. | `node:vm` is not a security boundary or full `node:test` implementation. Only explicitly eligible bundled scripted sources and unchanged test bytes may enter it; all model/custom code and other fixtures remain native. Unsupported registration or compilation falls back. The JSON Patch fixture needs a native `structuredClone` realm and the AST resolver needs TypeScript-created arrays; parity tests exposed both issues, so those fixtures stay native instead of changing assertion semantics. Node-specific diagnostics and TAP timing are not byte-identical; use `AGENTBENCH_SUBPROCESS_TESTS=1` for native execution; audited trace output is still normalized. |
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

To measure a fresh baseline, run the following from a full clone with the named commits. Use the historical driver from `96230fc` because the current driver imports fast-path modules that do not exist in the baseline:

```sh
baseline=$(mktemp -d)
git archive 2e727bce78c57ce82a1a50476d77c30dea2e8cea | tar -x -C "$baseline"
git archive 96230fc scripts/bench.ts scripts/bench-baseline.json | tar -x -C "$baseline"
(cd "$baseline" && npm ci && node --import tsx scripts/bench.ts)
```

Run this and the current `npm run bench` serially on the same host. Divide the measured baseline `medianMs` by the current **sequential** `eval both suites` `medianMs`; the printed historical ratios use checked-in constants. The concurrent pair is a separate workload schedule, not a replacement ratio. Repeat each command to measure variation.

## Decisions, risks, and recovery

| Decision and code goal | Evidence and rationale | Possible problem | Recovery or next experiment |
| --- | --- | --- | --- |
| Run independent scripted tasks in a bounded pool (`src/harness/runner.ts`) without changing fixture order | Serial execution measured 2045.530 ms; the worker-only round reached 948.880 ms. A pool of up to four overlaps real subprocess work; indexed results preserve order. Each task still has one fresh workspace. The live provider stays serial. | More CPU/RAM contention and inflated per-turn latencies; a failed workspace setup could leave other jobs running. | Cap workers at both available parallelism and four. Stop scheduling on failure, wait for started workers to finish cleanup, then propagate the error. On constrained machines benchmark 1/2/4 workers and expose a concurrency override if needed. |
| Cache parsed recordings and per-file summaries (`src/harness/store.ts`, `src/file-cache.ts`) | Before caching, warm list/get took 0.618233/0.270411 ms; final took 0.093602/0.026117 ms. Reusing parsing and counting work still allows refresh to discover external CLI writes. | Stale entries after edits/removals; memory growth; aliasing mutable return values. | Validate each hit using device, inode, size, nanosecond mtime and ctime; enumerate current filenames on each list; exercise replacements/removals and corrupt files in tests. Limit each cache to 128 entries and 8 MiB of source bytes (heap overhead can exceed that). Current consumers treat results as read-only; if mutable callers are introduced, use a separate copy-returning API or enforce read-only objects. |
| Cache static bytes in `src/server/index.ts` | Avoid a file open/read on repeated hits; tiny favicon improved 0.555909 → 0.481411 ms in the final sample, but the worker-only round was slower than baseline, so confidence in this small gain is limited. | Stale assets on rebuild or high memory use; a hit still uses a stat. | Same metadata validation and bounds as the recording cache. For larger deployment workloads, profile real bundle hits; consider immutable hashed bundles and browser cache headers independently. |
| Aggregate common-task metrics in one pass and reject different tool names before building signatures (`src/harness/diff.ts`) | The bundled diff improved 0.019294 → 0.004600 ms. Align using a map, preserve A order, and use the unchanged normalized signature for distinct turns that share a tool. | A rewrite could change floating-point summation order, empty overlap, or divergence behavior. | Accumulate each side in the original order; retain the same denominator and signature; verify existing tests on empty overlap, equivalent runs and real recorded divergence. |
| Reuse derived filter lists and patch lines in `web/src/main.tsx` | The previous code filtered or split again on every render even when inputs were unchanged. Memo keys are the input task array/filter and the current patch string. **No browser speedup is claimed.** | Stale derived values if a caller mutates inputs in place; tiny memo overhead on frequent changes. | Keep fetched comparison data immutable; if profiling shows no useful gain, remove the memoization. |
| Iteration 1 only: keep native Node test and syntax subprocesses (`src/harness/tools.ts`) | The final probes measured 74.135 ms for one isolated fixture test and 36.214 ms for one isolated syntax check. Preserving real TAP, Node parser semantics, and process termination is more important than substituting faster but incompatible execution. | Startup remains recurrent; in-process execution would change process isolation, environment, module state, and how timers/failures terminate. | Later iterations use audited fixture-only fast paths; unknown/provider code and the failure cases documented below retain subprocesses. Do not use `node:vm` as a replacement protection boundary. |
| Do not add a TypeScript compiler/lib cache or a second in-memory workspace | Diagnostics are Node `--check`, not a TypeScript program, and AST lookup constructs individual source trees; there is no compiler lib load to reuse. The fixture tests execute real files, so filesystem content must remain authoritative. | Switching parsers could silently accept/reject different syntax. A second file map risks stale reads or edits diverging from what the child executes. | If diagnostics become a measured priority, compare outputs against the Node parser; if I/O grows, benchmark safe file staging and cache only data with reliable invalidation. |

## Iteration 1 measured limits—not a proof of global optimality

- The final two-suite wall median was **1159.342276 ms**; the historical 100× budget is **20.455302 ms**. At least one real fixture test is required for each suite, and the measured **single** isolated fixture-test median was **74.135098 ms** (its samples are printed by the benchmark). That single-operation median already exceeds the entire 100× budget on this machine using the current execution path. It is an empirical constraint, not a universal lower bound or an assertion that every task takes the same time.
- Median summed per-tool durations across both suites: **2020 ms** fixture tests, **367 ms** syntax checks, **110 ms** edits and patch creation combined, **27 ms** AST lookup, **14 ms** file reads, **5 ms** grep, **0 ms** file listing at the recorded 1 ms resolution. These are medians of sums of per-turn wall times that overlap across workers. They do not add up to elapsed time. The test probe includes V8 startup, Node's test infrastructure, test execution, and output collection; it does **not** separately time those components. The edit measurement includes diff generation; it is not a standalone LCS measurement.
- The final warm store get (**0.026117 ms**) still checks disk metadata. The HTTP run request (**0.759755 ms**) also serializes the trace, uses a loopback request, and parses the response. Those are measured scopes, not separately identified costs: subtracting their medians would not isolate transport or serialization. An optional pre-serialized response cache might help but would trade against memory and invalidate on the same file changes.
- An OpenAI-compatible provider was not exercised. Network and model timing depend on the endpoint and are neither included nor estimated. Potential improvements include reuse of connections and coordinated provider concurrency under explicit rate limits; no live-provider speedup is claimed.
- No finite benchmark proves that nothing more can be improved. To test the 100× target further, first profile Node startup versus test execution, then measure fewer subprocess launches in a separately isolated, contract-tested mode. Measure CPU and peak memory alongside wall time before changing the pool size. A native patch generator is only worth investigating if large-input profiling finds patch generation material. Replaying recorded results instead of executing tests would be faster, but it would not answer the same question.

## Independent Audit Findings & Outcomes

Reproduced from audited `668db03` on Ubuntu **22.04.5 LTS**, Linux **6.8.0-1060-aws**, Intel(R) Xeon(R) Processor (four visible logical CPUs, four cores, one thread per core), **16,367,788 KiB** reported RAM, Node **24.24.0**, npm **11.21.3**. The reviewer had eight visible CPUs; the two hosts' medians are not interchangeable.

| Finding | Reproduction and outcome |
| --- | --- |
| Changed assertion failures hidden by comparison | Confirmed with real native recordings of the same two failed tests, actual values **2** versus **3**; main returned `null`. `stableTap` preserves failing diagnostic fields (including nested assertion values), test names, counts and other output, but removes reporter timings, stacks, workspace locations, redundant top-level subtest headers and runner type. Regression tests cover changed actual, expected, and error details without renaming the test, and verify that runtime-only changes don't diverge at either YAML indentation. Native legacy recordings are normalized on comparison; older abbreviated VM failures cannot recover details they never recorded. |
| Backend-dependent token/cost estimates | Confirmed on main: baseline avg **553.875 → 510.750** tokens, total **0.0066465 → 0.006129**; AST avg **549.750 → 503.625**, total **0.006597 → 0.0060435** (native → fast). Both backends now record the same normalized TAP for exact audited variants; token/cost use that identical text. Tests compare output, task token totals and cost for both complete suites. Existing saved metrics are historical and are not rewritten; arbitrary/native and live-provider output and model-reported usage are unchanged. |
| Fresh baseline recipe broken | Confirmed `ERR_MODULE_NOT_FOUND` for `fixture-vm.js`; verified historical driver and data from `96230fc` complete on the pristine baseline tree. The recipe above selects those files; the local repeat reused the same dependencies (the lockfiles match). |
| Headline scope, diagnostics attribution, pre-start attribution | Agreed. Confirmed fixture/run definitions unchanged across revisions and timer calls the harness directly. The reported narrow diagnostics speedup compares a batched successful translated check to a fresh Node child; it is not a general parser improvement. Pre-started default vs cold varied by host/run; historical claims are samples rather than attribution. Sequential and concurrent schedules are now separately named, and opt-outs are controls, not the original serial baseline. |
| VM loses failing details and does not implement arbitrary Node semantics | Confirmed **446 vs 1,690 chars** on the failed cache starter. A direct adapter probe with a normal nested callback/logger failed in VM but passed natively; that adapter call is not eligible for the harness route. VM results are now accepted only for successful known fixtures; VM failures and the recursive DAG starter are rerun via the native subprocess to retain real failure details. The native workers still report actual assertions for JSON Patch and the prepared resolver. Tests compare exact **normalized** output for every starter and full fix and both scripted configurations. Runtime timings/internal stacks are intentionally not part of audited output; native process isolation, VM isolation, and worker isolation are not identical. |
| Mutable cached recordings | Confirmed first caller's mutations appeared in later cache hits despite unchanged disk. RunStore now freezes JSON-derived runs recursively and freezes summaries before storing them, retaining object identity for HTTP response caching. Mutation/replacement/removal tests cover both run and summary; `readRun` still provides fresh mutable data if desired. |
| Raw diagnostics shape and misleading benchmark labels | Confirmed fast returned `context: undefined` on success while native omitted the key. Both now omit it; direct tool-result equality has a regression test. Starter probes are named `scripted starter …` rather than historical native `isolated …`; `speedupVsIteration1` names the actual denominator. |

The reviewer's fallback/eligibility, resolver, selection order, empty intersection and HTTP cache checks held in our replay of the provided functional probes. In particular, an exact model-provider edit still used the subprocess, all **24** canonical and **6** ad-hoc diagnostic probes matched exit status/text, the loop/exit and fresh-state tests passed, and the HTTP replacement/removal status sequences were **[200,200,200,200] / [200,404,404,200]** in list/get/diff/static order. The direct VM-state probe passed twice without marking the host global. These are targeted checks, not evidence that either fast backend is a security sandbox, or that a same-thread VM asynchronous loop can be interrupted. All 16 historical decisions have goal, problem, reason, risk and remedy; that completeness does not validate historical timings.

### Prototype decisions

Reran the supplied independent variants on scratch copies of **668db03** for **25 rotating rounds**, asserting equivalent actions, context, outcome, task order, patches and semantic TAP each round. The profile probe checked the scheduling hypothesis: **146.900 ms** median instrumented wall, **116.118–187.828 ms**, versus **120.324092 ms** uninstrumented control. The reviewer observed second-wave startup; worker construction is not the same as time until ready. The profile instrumentation is not retained in production.

| Prototype | Local median and range, ms | Median paired speedup; faster rounds | Decision |
| --- | ---: | --- | --- |
| Sequential control | 120.324092 (104.021797–176.217228) | — | Original schedule. |
| Worker-first dispatch | 120.341928 (96.359776–169.039511) | 1.051018×; 18/25 | Kept: modest paired win, basically tied medians on this machine. Share pre-start eligibility with workspace creation, preserve result indexes and the task cap. |
| Exact starter AST cache | 121.048393 (97.151571–182.391267) | 1.030151×; 15/25 | Kept for repeated lookup only: isolated AST test median **0.657838 → 0.248103 ms**, **2.480718×** paired, 24/25 faster; no full-suite gain claimed. Disk remains authoritative and an edit invalidates the exact-byte match. |
| Concurrent pair | 105.216466 (89.909395–119.021597) | 1.232984×; 24/25 | Kept as a separate benchmark row and opt-in runner function; it overlaps both pools for callers needing both configs. Drains both before surfacing any error. Single suite and CLI keep their workload. |
| Raise task cap to eight | 129.941765 (104.482590–165.237189) | 0.981025×; 12/25 | Not kept. Our four-CPU environment cannot exercise capacity above four; paired result is noise/no demonstrated win here. The reviewer saw a win at eight CPUs, but memory/contended-load tradeoffs remain unmeasured. |

The concurrent pair can increase peak resource use; fall back to sequential calls on constrained hosts. Worker priority only affects dispatch, not returned trace order. AST caching is bounded by exact bundled task objects/files and holds no trees for arbitrary edits. The corrective behavior changes keep task outcomes, isolation tests and saved-recording compatibility; they change performance relative to the old abbreviated failure path, so old medians are not current targets.

### Reproduction ranges

The historical Round 1 suite samples below use five samples per local run. The current default column pools three `npm run bench` invocations (15 independent timed samples per suite schedule, 33 sample averages for each component). Some current and historical diagnostic runs shared the host, so these are observed ranges, not a controlled attribution or confidence interval. The independent audit ranges came from its eight-CPU machine.

| Sequential direct harness workload | Independent audit median (min–max), ms | Local median (min–max), ms |
| --- | ---: | ---: |
| Original `2e727bc` | 1429.131726 (1391.677861–1462.302727) | 1780.928267 (1594.106206–1994.244369) |
| I1 `96230fc` | 685.233671 (667.179408–774.430535) | 960.708991 (903.441392–1082.909678) |
| I2 `a8faf7e` | 529.079001 (506.875600–579.734055) | 916.448054 (631.196463–1145.074406) |
| I3 `c629f35` | 469.299040 (440.757609–506.523244) | 560.406647 (544.662657–600.041114) |
| I3 cold toggle | 453.406324 (451.611677–503.837338) | 634.629453 (506.872908–720.183568) |
| I4 `668db03` | 98.134952 (91.918046–137.645311); 103.044185 (95.893785–110.352355) | 120.324092 (104.021797–176.217228), rotated control above |
| After audit fixes | — | **175.057504 (129.690351–309.073223)** |

The audit-fix sequential median is **10.17×** below the locally remeasured original median (or **11.68×** below the checked-in historical baseline). The restored failure diagnostics add work to the abbreviated I4 path; equivalent pass/fail alone is no longer the compatibility standard.

| Current control (one run each) | Sequential median (min–max), ms | Concurrent median (min–max), ms |
| --- | ---: | ---: |
| `AGENTBENCH_WORKER_TYPESCRIPT=1` | 571.271873 (547.698331–604.334119) | 479.291884 (370.283059–543.666726) |
| `AGENTBENCH_COLD_TEST_WORKERS=1` | 130.047588 (125.322110–168.381253) | 135.703228 (128.882147–136.645999) |
| `AGENTBENCH_SUBPROCESS_TESTS=1` | 926.174355 (840.691360–993.274151) | 595.968715 (570.199956–639.216109) |

The cold control overlapped the fastest default run and does not establish that pre-starting always wins. The native control is the current parallel harness with optimization disabled, not the original serial harness.

| Current default operation | Median ms | Min–max ms |
| --- | ---: | ---: |
| Both suites, concurrent | 164.428893 | 122.931509–182.538016 |
| Compare bundled runs | 0.005224 | 0.004299–0.015086 |
| Store list | 0.075223 | 0.063616–0.194156 |
| Store get | 0.023546 | 0.019430–0.086335 |
| HTTP runs | 0.818591 | 0.541424–1.767050 |
| HTTP diff | 0.567550 | 0.391196–0.975919 |
| HTTP run | 0.642430 | 0.483861–1.499674 |
| HTTP favicon | 0.360768 | 0.255542–0.828670 |
| Isolated cached AST lookup | 0.223090 | 0.174305–0.627522 |
| Edited cache syntax, translated | 0.095188 | 0.083429–0.204859 |
| Edited cache syntax, native | 30.605480 | 24.023233–72.792296 |
| Edited cache test, VM (passing) | 1.300810 | 1.071797–3.826497 |
| Edited cache test, native | 56.429947 | 43.346489–120.069120 |
| Starter cache test, native failure fallback | 55.149954 | 50.101557–71.322502 |
| Workspace staging + cleanup | 0.786827 | 0.593718–4.270902 |
| Edited resolver, prepared worker | 43.844143 | 40.763822–123.318609 |
| Edited resolver, native subprocess | 275.731055 | 253.083582–351.729731 |
| Translated V8 compilation | 0.004092 | 0.003812–0.437291 |
| Patch generation | 0.017147 | 0.010700–0.276839 |
| Empty HTTP loopback | 0.268364 | 0.123462–0.468362 |

Current default median summed test turns across the three runs were **311 / 544 / 437 ms**, overlapping in parallel; they do not sum to suite wall. The original-worker, warm-cache and precomputed-input **profile wall medians** ranged **244.743730–305.425606**, **147.914411–167.295499**, and **42.707384–47.902300 ms**, respectively. This replicates the relative ordering, not exact historical phase costs. Transport is outside direct suite execution; the workspace and lookup measurements are not critical-path shares. See `npm run bench` for per-phase samples and the configured batch sizes.

## Independent audit — Round 2 (historical)

Audited main: `3c650db`. Local controls and final run: Ubuntu **22.04.5 LTS**, kernel **6.8.0-1060-aws**, Intel Xeon under KVM, **4** available CPUs, **16,367,788 KiB** RAM, Node **24.24.0**, npm **11.21.3**. The reviewer measured on an eight-CPU host.

| Finding | Reproduction, decision and remaining risk |
| --- | --- |
| Real console output disappeared from replay comparison | The supplied `verify.mts` first reported divergence **1 / null / null** for ordinary, `# Subtest:` and `# duration_ms:` console output. After the fix it reported **1 / 1 / 1**. Comparison preserves pre-TAP output and ordinary comments; it removes a subtest header only immediately before its matching top-level result and a numeric total duration only at the TAP footer. The new native-subprocess regression tests those prefixes, including numeric-looking output, and checks that the lines were captured before comparing. Untagged TAP cannot distinguish arbitrary output that reproduces an entire reporter record in the expected position; a future format with separate reporter events and user logs would remove that ambiguity. Earlier recordings cannot recover any text already lost. |
| Sequential regression after PR #9 | The reviewer’s rotated comparison showed **102.981352 → 124.805037 ms**. The local rotation confirmed the regression (see below). Audited VM failures previously executed once in the VM and again in a subprocess. Now the VM supplies the original error to Node’s TAP formatter, retaining assertion details without rerunning successful or ordinary failing test callbacks. The recursive DAG starter stays in its original subprocess because the worker does not reproduce its V8 stderr preamble. VM setup/timeout errors still fall back. Tests verify full normalized output across every starter and complete fix and output/token/cost parity for both scripted configurations. The adapter depends on Node’s test failure event shape; repeat those checks on a Node upgrade. No broader VM eligibility or isolation claim. |
| Subprocess opt-out described as raw reporter output | Confirmed by the reviewer’s adapter probe: the audited failing cache returns **616 characters** with either backend, including assertion details but no runtime timing lines. Non-scripted output still includes the native timing line. Corrected the historical wording: `AGENTBENCH_SUBPROCESS_TESTS=1` selects native process execution, not byte-identical audited trace output. Retained normalized output so backend selection does not change token/cost estimates. The existing full-suite parity test asserts no numeric timing footer on either audited backend. |
| Generic `FileCache<T>` returns aliases | The supplied probe still reads **3** after mutating its cached object. This is a shared-reference contract, not a reproduced production bug: RunStore freezes persisted values recursively, and the HTTP server owns the static buffers. Documented caller ownership rather than changing identity or deep-freezing buffers. Mutable callers must copy on access. Warm replacement and removal still produced **[200,404,404,404]** in the reviewer’s probe. |

Other supplied probes verified **24** canonical and **6** ad-hoc diagnostics, unchanged resolver outcomes, native execution for an exact edit from a loopback mock provider, no divergence or token/cost difference for all **16** audited tasks, and worker timeout/fresh state. No change to the worker or provider execution boundary. Replay behavior was checked through the comparison API and harness, not visually.

### Controlled suite comparisons

The reviewer’s `rotate.mts` compared version outcomes and kept an exact trace check for the cap-only variant. The local 25-round rotation found **133.882829 ms** pre-PR #9 (101.360875–302.571915) versus **171.003207 ms** at audited main (134.808113–325.857178). Cap 8 did not win: **177.298255 ms** serial (134.415909–342.385026), faster in **11/25**; pair **156.201172 ms** (133.321685–283.566382) vs cap 4 **158.198861 ms** (126.564773–258.140229), faster in **10/25**. Both caps resolve to at most four tasks here; the variation does not refute an eight-CPU benefit. The cap stays at four.

A second rotation of pre-PR #9, audited main and the VM reporter fix (before the comparison-only optimization below) checked task order, pass/fail, tool/args, exit status and patches on all variants. Serial medians (min–max): **133.767948** (104.611569–435.505860), **169.636097** (133.208852–469.085377), **106.903855 ms** (83.674541–211.032248), respectively. The fix beat pre-PR #9 in **23/25** rounds, with **1.235244×** median paired speedup. Main versus fix concurrent pair: **151.050940** (126.202345–364.762748) vs **88.388705 ms** (69.034403–171.866860). The original rotation had no pre-PR #9 pair workload. These runs establish the standalone suite improvement; they do not assign all wall-time movement to a particular tool.

### Final benchmark on this host

Current values below come from **one** final `npm run bench`, including its warmup and repeated samples. Each cell is median (**min–max**) in milliseconds. The two reference columns are separately measured on this host using their own historical drivers (original baseline recipe above; `npm run bench` in a clean archive of `668db03` with matching dependencies). Dashes mean the driver did not report that row. The pre-PR #9 “isolated fixture test” probe is the failed cache starter; compare it with the final “scripted starter fixture test,” not the completed fixture or the original baseline’s native probe. `npm run bench` prints raw samples, worker profile samples, and ratios to checked-in historical denominators.

| Operation | Original `2e727bc` | Before PR #9 `668db03` | Round 2 final |
|---|---:|---:|---:|
| eval both suites | 1552.663736 (1486.943469–1624.784143) | 111.554632 (104.544364–119.700972) | 124.341865 (96.400891–127.608661) |
| diffRuns | 0.015360 (0.014393–0.017157) | 0.004398 (0.003794–0.010504) | 0.001722 (0.001599–0.007105) |
| store list | 0.414434 (0.362640–0.590642) | 0.079532 (0.072377–0.302194) | 0.079364 (0.073515–0.092355) |
| store get | 0.213845 (0.164039–0.463269) | 0.022970 (0.021627–0.044956) | 0.025626 (0.024120–0.038240) |
| HTTP runs | 1.519393 (1.089979–1.826932) | 0.709040 (0.576595–1.014229) | 0.726947 (0.636485–1.133709) |
| HTTP diff | 1.114939 (0.947964–1.571963) | 0.519294 (0.433331–0.770313) | 0.554360 (0.467878–2.408561) |
| HTTP run | 1.109744 (0.915875–1.506637) | 0.671926 (0.598811–1.174939) | 0.600423 (0.511634–0.970425) |
| HTTP static | 0.431578 (0.328151–0.697627) | 0.324802 (0.268260–0.543843) | 0.305905 (0.267317–0.424657) |
| isolated syntax check | 25.408749 (24.412970–30.392085) | 0.084190 (0.081760–0.119014) | — |
| isolated fixture test | 50.812891 (47.154126–89.397942) | 1.668104 (1.530002–2.126263) | — |
| isolated AST lookup | — | 0.527329 (0.455158–1.417133) | 0.234106 (0.185400–0.924151) |
| scripted syntax check | — | 0.087511 (0.079276–0.682932) | 0.098133 (0.088871–0.204613) |
| scripted fixture test | — | 1.167134 (1.042776–2.057123) | 1.488771 (1.213598–2.847403) |
| scripted syntax check (native reference) | — | 27.829785 (23.104717–48.056472) | 30.386056 (27.939922–46.712228) |
| scripted fixture test (native reference) | — | 55.931007 (49.109485–126.199542) | 93.192724 (78.953725–133.012686) |
| workspace create + close | — | 0.742888 (0.648054–1.801007) | 0.996083 (0.670509–4.313330) |
| host-realm fixture test | — | 47.702647 (41.430722–95.796705) | 63.474878 (45.900265–101.221545) |
| host-realm fixture test (native reference) | — | 282.426287 (255.335315–333.705222) | 289.935002 (266.143966–391.015052) |
| fixture translation + V8 compilation | — | 0.003621 (0.003340–0.007869) | 0.003683 (0.003416–0.006863) |
| patch generation | — | 0.018921 (0.013115–0.053761) | 0.022189 (0.014547–0.028485) |
| HTTP empty favicon round trip | — | 0.155041 (0.124676–0.680433) | 0.252845 (0.202818–0.334707) |
| eval concurrent scripted pair | — | — | 93.557359 (83.479557–100.092243) |
| scripted starter syntax check | — | — | 0.251252 (0.116854–3.782652) |
| scripted starter fixture test | — | — | 1.744168 (1.685477–4.319347) |

The final sequential median is **12.49×** faster than the locally rerun original, but **1.11× slower** than the separately run pre-PR #9 benchmark. The controlled rotation above favored the VM fix; the final standalone run did not beat the historical control. The failed cache starter (**1.744168** vs **1.668104 ms**) is near its pre-PR #9 range while retaining assertion details. Final summed test-turn median: **243 ms** (before PR #9 **191 ms**), not critical-path time. The direct suite retains **5/8** and **7/8** and does not include HTTP, saving, browser work or a live provider.

**The universal no-slower requirement is unmet in the final run.** The comparison optimization compares turn properties directly and memoizes normalized output only for frozen turn objects, avoiding JSON serialization and leaving editable recordings uncached. Warm comparisons improved from **0.004398** to **0.001722 ms**. Several other medians are higher than before PR #9; the table reports those results rather than dismissing them as noise. The passing VM path also does additional work through Node’s reporter; ranges for that probe overlap, but overlap does not establish equality. No paired microbenchmark apportions the remaining differences.

## Independent audit — Round 3 (historical)

Audited revision: `e8796e9`. Local measurements: Ubuntu **22.04.5 LTS**, Linux **6.8.0-1060-aws**, Intel Xeon under KVM, **4** available CPUs, **16,367,788 KiB** RAM, Node **24.24.0**, npm **11.21.3**. The reviewer used eight CPUs; its results are independent evidence, not local samples.

| Finding | Reproduction and outcome |
| --- | --- |
| Literal TAP header and YAML in stdout hid a change | Original `tap-audit.mts`: divergence **1** without the header and **null** with it at indents 0 and 4. New test turns store separate report, stdout and stderr fields. The native reporter uses a dedicated descriptor, the worker forwards report records via messages, and the audited VM constructs reporter events. Replay compares the fields directly. A seeded regression generates reporter-like output, separately changes each stream, and specifically mutates the printed YAML payload and text beyond the display cap. |
| Exit-hook stderr caused timing-only divergence | Original repro observed stderr after the timing footer and divergence **1** for a timing-only change. The new regression captures actual exit-hook stderr and reruns the assertion with extra delay, shifted source lines and another workspace: no divergence; changing stderr diverges. Runtime fields are excluded from failure events before formatting; Node's unlocated aggregate diagnostics are correlated with its typed summary. Repeat the parity checks on Node upgrades. |
| Frozen output accessor left stale normalized text | Original in-process repro: **cached null, detached 1** after changing an assertion value. The legacy memo now checks the current raw string, and a regression warms it before changing a frozen getter. No CLI or HTTP JSON path was demonstrated. |

Structured comparisons preserve separate stream prefixes and a digest for overflow beyond the 48,000-character cap, not stdout/stderr interleaving. The recursive bundled DAG starter remains native, with canonical workspace paths in its V8 diagnostic. `AGENTBENCH_SUBPROCESS_TESTS=1` selects subprocess execution, not raw Node reporter output; the VM is not a general Node adapter. Historical recordings lack provenance and retain best-effort TAP comparison; original bytes and channels cannot be reconstructed.

**Retests and decision notes.** Bundled sequential, concurrent and forced-native traces matched apart from elapsed time. The adapted reviewer probe explicitly used unstructured turns where it rewrites historical display text, rather than leaving a stale structured field attached. It reported native assertion divergence **1**, runtime-only **null**, changed expected/error **1/1**, console prefixes **1/1/1**, HTTP overwrite **1 → null**, and removal **[200, 404, 404, 404]**. Generic `FileCache` still returns the shared value by design (the probe reads **3** after mutation); RunStore freezes nested JSON data. Round 1's ordinary VM failure fallback is historical: the current adapter retains assertion details directly (**616 characters** for the failed cache starter on both paths); setup failures still fall back. Consumers can distinguish missing from undefined diagnostic keys; direct tool parity guards the result shape. Worker-first dispatch can delay other tasks under contention; it remains bounded, preserves output order, and sequential scheduling is the comparison control.

**Control measurements.** The reviewer's eight-CPU rotation measured **84.883327/51.440884 ms** on Round 2 main versus **98.851121/66.113474 ms** pre-PR #9 (serial/pair); cap eight won **12/25** on each schedule. Our local run of the same control did not establish a reliable cap-eight win (**16/25** serial and **13/25** pair, median paired **1.039×/1.010×**). It is not shipped. The reviewer's passing-cache overhead also appeared in the local control probe: **1.156943 → 1.245876 ms** from pre-#9 to Round 2 main; failed cache **2.033492 → 2.206158 ms**, versus **78.198470 ms** on PR #9. These are isolated probes, not a suite attribution.

The 25-round local rotation below substituted the Round 3 implementation for cap eight, used one warmup and rotating order, and asserted task order, tool calls/args, outcomes, exit/status and patches across revisions. The pre-#9 pair uses two independent concurrent harness calls.

| Revision | Sequential median (min–max), ms | Concurrent median (min–max), ms | Round 3 faster out of 25, serial / pair |
| --- | ---: | ---: | ---: |
| Pre-PR #9 `668db03` | 150.357470 (112.680553–393.154633) | 125.047881 (95.271547–251.532395) | 22 / 22 |
| PR #9 `3c650db` | 178.984579 (155.410513–571.717540) | 166.498652 (143.578940–409.040276) | 25 / 25 |
| Round 2 main `e8796e9` | 125.879976 (94.446869–330.475150) | 103.475827 (76.754208–315.846290) | 19 / 14 |
| Round 3 | **112.831510 (81.657178–243.759353)** | **95.931064 (75.080515–244.331161)** | — |

**One final standalone `npm run bench`** (median and observed min–max, ms). Suites retained **5/8** and **7/8**. Summed test turns were **296 ms**, not critical-path time.

| Operation | Final standalone run |
| --- | ---: |
| eval both suites | 170.609825 (151.170427–219.705565) |
| eval concurrent scripted pair | 165.552324 (129.017231–206.286623) |
| diffRuns | 0.003368 (0.002342–0.015306) |
| store list | 0.096772 (0.078905–0.329802) |
| store get | 0.037966 (0.027468–0.174529) |
| HTTP runs | 1.502074 (1.172976–2.409057) |
| HTTP diff | 1.181311 (0.648311–2.231341) |
| HTTP run | 1.508929 (1.120199–2.549635) |
| HTTP static | 0.898363 (0.448391–2.463266) |
| isolated AST lookup | 0.400101 (0.214991–1.716053) |
| scripted starter syntax check | 0.224847 (0.112471–0.928254) |
| scripted starter fixture test | 2.299989 (2.067209–8.491076) |
| scripted syntax check | 0.097888 (0.093637–1.106834) |
| scripted fixture test | 3.160002 (2.128790–5.188051) |
| scripted syntax check (native reference) | 56.328515 (44.300336–118.107174) |
| scripted fixture test (native reference) | 117.664146 (92.852041–165.220358) |
| workspace create + close | 0.895294 (0.702966–1.958594) |
| host-realm fixture test | 96.237704 (86.363674–152.011355) |
| host-realm fixture test (native reference) | 387.674272 (289.311544–774.017950) |
| fixture translation + V8 compilation | 0.004008 (0.003640–0.005650) |
| patch generation | 0.028869 (0.017782–0.112240) |
| HTTP empty favicon round trip | 0.171939 (0.122860–0.248227) |

The controlled suite comparison favors Round 3, but the standalone medians are above the separately run Round 2 final medians and the earlier pre-PR #9 sequential median. The microbenchmarks do not establish universal no-regression either. The reviewer independently reproduced the original baseline recipe at **1599.604641 ms (1523.925121–1682.908545)**, not the historical point estimate used by the benchmark's speedup calculation. The separate local standalone samples (original in Round 2, current above) give about **9.10×**, not a paired speedup. Direct harness timings do not include CLI startup, saving, HTTP, the browser, or live providers and do not prove global optimality.

## Independent audit — Round 4 (historical)

Audited revision: `f6634c0`. Local host: Ubuntu **22.04.5 LTS**, Linux **6.8.0-1060-aws**, Intel Xeon under KVM, **4** available CPUs, **16,367,788 KiB** RAM, Node **24.24.0**, npm **11.21.3**. The reviewer ran on eight CPUs; its timings are not part of the local samples. For the reviewer's scripts, **1** means the recorded test turn differs and **null** means it does not.

| Finding | Local reproduction and decision |
| --- | --- |
| Nested Error stacks made the same logical failure diverge | Reviewer `provenance.mts`: source offset and workspace change, **1 → null**. The shared reporter walks error graphs by identity before formatting, including causes, aggregate members, properties, arrays, map keys/values and sets. It strips native Error stacks, normalizes known module-not-found workspace fields wherever encountered, and regenerates assertion-derived messages from cleaned values. The generated native regression varies both source offsets and Error contents, exercises cyclic graphs and explicit assertion text, and checks that changed aggregate members still diverge. |
| Typed test names and diagnostics conflated LF with literal backslash-n | Reviewer `provenance.mts`: both collision cases **null → 1**; plain-space controls still **1**. Escape the original code units in one pass for pass and fail names and diagnostics. The native regression tests all three event paths. |
| Distinct invalid UTF-8 bytes compared equal | Reviewer `provenance.mts`: `0x80` vs `0x81` still display as `�` but now compare **null → 1**. Capture validates and fingerprints bytes per stream before lossy decoding. Valid UTF-8 and empty streams need no extra metadata; invalid streams carry a bounded fingerprint, not a reversible binary transcript. Regression checks both channels, identical malformed bytes, and literal valid `�`. Lone JavaScript surrogates that Node already encodes identically remain equal because the emitted bytes are equal. |
| Cross-stream ordering is not observed | Reviewer `provenance.mts`: **null** before and after for stdout-then-stderr vs. stderr-then-stdout; changed stdout and reordered writes *within* stderr each still give **1**. The native regression pins the per-channel contract. Reading two pipes in callback order cannot recover emission order. A future change would need a single sequenced capture protocol that retains stream identity; JS write interception alone misses direct descriptor writes, while merging descriptors loses identity. No approximate interleaving or platform-specific instrumentation is shipped. |

**What held.** The reviewer probes still distinguish reporter-like stdout/stderr (including changes beyond the display cap), keep late stderr out of timing normalization, detect changes to legacy frozen-getter output, and invalidate changed HTTP/store and AST data. Generic `FileCache` still has its documented shared-value contract. `verify.mts` and `agentbench-audit-fast.mts` exercise native/fast parity and routing; the latter uses a local mock provider to verify one native spawn and checks worker timeout and fresh state. The VM remains restricted to audited fixtures. Historical recordings lack new byte metadata and cannot recover bytes previously lost. Error reports are formatted diagnostics, not a lossless serializer for arbitrary custom JavaScript objects or getters; test-written text is not filtered for stack-looking lines.

**Cap-eight control (not shipped).** In the reviewer's 25-round rotation, main medians were **92.241949 / 53.744944 ms** (sequential / pair), versus cap eight **87.922581 / 55.590365 ms**. The cap-eight variant won **13/25** sequential and **11/25** pair. Our four-CPU replication likewise did not show a dependable gain: main **114.843705 / 92.543066 ms**, cap eight **114.372863 / 94.533084 ms**. Four CPUs cannot test scaling above four concurrent tasks; the cap stays four.

**Local paired revision control.** The reviewer's rotation script with Round 4 in place of cap eight ran one warmup and 25 measured rounds. It asserted matching suite outcomes across revisions and exact main/Round 4 traces excluding elapsed time.

| Revision | Sequential median (min–max), ms | Concurrent median (min–max), ms |
| --- | ---: | ---: |
| Pre-PR #9 `668db03` | 134.082067 (102.960694–272.080022) | 104.615069 (79.987142–234.194196) |
| Audited main `f6634c0` | 111.773994 (93.183374–298.408950) | 93.781642 (74.881240–199.618778) |
| Round 4 | 110.093566 (85.166332–287.602990) | 94.852284 (74.050095–193.817652) |

Round 4 was faster than audited main in **12/25** sequential and **17/25** concurrent rounds; median paired speed ratios (main time divided by Round 4 time) were **0.9943× / 1.0299×**. The concurrent median of individual timings was about **1.1% higher**, but its median paired ratio favored Round 4. These results show no clear suite regression, not a guarantee against one.

**One final standalone `npm run bench`** (median and observed min–max, ms). The direct evaluation cases each have five timed samples; the benchmark checks the **5/8** and **7/8** outcomes. Summed test turns were **310 ms**, not critical-path wall time.

| Operation | Final standalone run |
| --- | ---: |
| eval both suites | 145.661176 (134.118374–152.279875) |
| eval concurrent scripted pair | 110.603671 (103.797156–116.399392) |
| diffRuns | 0.003328 (0.002671–0.006686) |
| store list | 0.083779 (0.072680–0.214226) |
| store get | 0.025398 (0.024008–0.081076) |
| HTTP runs | 0.995325 (0.731085–1.166201) |
| HTTP diff | 0.547485 (0.419111–0.743735) |
| HTTP run | 0.559679 (0.507645–1.129422) |
| HTTP static | 0.401086 (0.308668–0.650820) |
| isolated AST lookup | 0.243189 (0.192264–0.905522) |
| scripted starter syntax check | 0.095030 (0.085514–0.563411) |
| scripted starter fixture test | 1.701358 (1.493830–3.072947) |
| scripted syntax check | 0.105571 (0.078626–0.704019) |
| scripted fixture test | 1.444466 (1.292025–2.288846) |
| scripted syntax check (native reference) | 29.285953 (25.501400–33.263653) |
| scripted fixture test (native reference) | 59.439422 (53.580010–80.956521) |
| workspace create + close | 0.666076 (0.629169–0.768846) |
| host-realm fixture test | 40.672567 (37.541804–54.341852) |
| host-realm fixture test (native reference) | 303.636610 (280.200444–324.422186) |
| fixture translation + V8 compilation | 0.005374 (0.003072–0.011745) |
| patch generation | 0.013347 (0.011251–0.091927) |
| HTTP empty favicon round trip | 0.172060 (0.113003–0.281470) |

The final standalone medians are below the separate local Round 3 suite medians, but the runs were not paired and do not establish universal no-regression. The benchmark uses historical denominators for printed speedups. Direct harness timings exclude CLI startup, saving, HTTP, UI and live providers; no finite benchmark proves global optimality.

## Independent audit — Round 5

Audited revision: `1c0db0a`. Local host: Ubuntu 22.04.5 LTS, Linux 6.8.0-1060-aws, Intel Xeon under KVM, four available CPUs, 16,367,788 KiB RAM, Node 24.24.0, npm 11.21.3. The independent reviewer used eight CPUs. Divergence **1** means the single test turn changed; **null** means equal.

| Finding | Reproduction and decision |
| --- | --- |
| Frozen nested assertion aborts reporting | `projection.mts` reproduced exit **7**, `Cannot redefine property: message`, no following record or summary. PR #11 and unfrozen/frozen-scalar controls returned **1** with both records. Round 5 also returns **1** with both records. The reporter projects data into owned records instead of reconstructing input objects, and catches description failures per event, after emitting the test status. |
| Tagged plain cause leaks nested Error stacks | `projection.mts` tagged case **1 → null** for source/workspace drift, with meaningful changes still **1**; the untagged control stayed **null** for drift. Classification does not trust display tags, and runtime stacks are omitted only from native Errors, not ordinary objects. |
| Lone surrogates were lost on the reporter pipe | `projection.mts` names and diagnostics **null → 1**. The extended `edges.mts` matrix also distinguished fail names and literal U+FFFD. Escaping runs before UTF-8 encoding, while valid pairs remain intact. This does not change the bytes Node emits for user-written stdout/stderr. |
| Error descriptions projected away hidden properties and repeated references | `edges.mts` reported **null → 1** for hidden value changes and shared-versus-distinct Error instances. Throwing getters produce an unreadable marker, distinct from a successful undefined return; changes to the thrown exception itself still compare equal. This is diagnostic projection, not lossless equality. |
| Slight suite regression reported on eight CPUs | Reviewer measured PR #11 **81.723805 / 50.364153 ms** vs PR #12 **85.725666 / 52.420381 ms** (serial / pair). The local scratch control reproduced the direction by ratio of medians, but the concurrent paired ratio differed. The lazy-decoder prototype remained unshipped: paired ratios vs PR #12 **1.0255× / 0.9892×**, faster **13/25 / 11/25** locally. These measurements overlapped other checks and are not a precise phase attribution. |

Regression tests synthesize native and direct VM cases across frozen, sealed and non-extensible errors, ordinary and revoked proxies, throwing accessors, tagged objects, null prototypes and cycles. They assert every numbered result and the summary are preserved and the two reports match. Existing bundled parity, worker containment, cache and provider-routing probes still hold. This tests inputs delivered to the reporter; it is not a guarantee that Node itself can wrap every possible top-level thrown object or that user callbacks or getters terminate. Proxies are not inspected, graph traversal is bounded, and unsupported or unreadable data are not compared losslessly. Errors whose assertion messages embed regenerated values use the projected actual/expected fields rather than the runtime-dependent message body. Separate stream chronology remains outside the capture contract.

**Local revision rotation.** The reviewer's script ran one warmup and 25 measured rounds, substituting Round 5 for the lazy variant. The script asserts task outcomes and tool effects across versions and full live trace parity for the audited-main serial/pair and Round 5 paths, excluding elapsed time.

| Revision | Sequential median (min–max), ms | Concurrent median (min–max), ms |
| --- | ---: | ---: |
| PR #11 `f6634c0` | 123.385304 (95.748291–262.522505) | 102.973356 (82.814227–168.550730) |
| PR #12 `1c0db0a` | 113.882671 (103.477678–218.912506) | 100.663283 (80.740667–144.393560) |
| Round 5 | 115.770192 (94.021927–213.526618) | 101.508164 (89.438744–176.813795) |

Round 5 was faster than PR #12 in **13/25** sequential and **8/25** concurrent rounds. Median paired speed ratios were **1.0053× / 0.9589×**, so the paired concurrent result favors PR #12. Round 5 median timings were still below PR #11 on both schedules. These results do not establish no-regression against PR #12.

**One final standalone `npm run bench`** (median and observed min–max, ms). Both suites retained **5/8** and **7/8**. Summed test turns were **500 ms**; these overlap and are not suite wall time.

| Operation | Final standalone run |
| --- | ---: |
| eval both suites | 214.963046 (206.266316–285.971484) |
| eval concurrent scripted pair | 154.101602 (153.085111–167.200308) |
| diffRuns | 0.003019 (0.001608–0.014189) |
| store list | 0.155576 (0.085019–0.290460) |
| store get | 0.038973 (0.030394–0.176021) |
| HTTP runs | 1.017650 (0.839496–1.698076) |
| HTTP diff | 0.672352 (0.550926–0.788796) |
| HTTP run | 0.766045 (0.669047–1.513602) |
| HTTP static | 0.626238 (0.442439–0.923692) |
| isolated AST lookup | 0.255753 (0.235330–0.571721) |
| scripted starter syntax check | 0.104881 (0.094293–0.188239) |
| scripted starter fixture test | 2.160906 (1.908178–3.242244) |
| scripted syntax check | 0.093050 (0.081313–0.161679) |
| scripted fixture test | 2.632994 (1.909385–4.491508) |
| scripted syntax check (native reference) | 34.429585 (27.623093–42.804839) |
| scripted fixture test (native reference) | 87.086381 (79.558935–95.343592) |
| workspace create + close | 0.847081 (0.799434–1.395525) |
| host-realm fixture test | 59.977889 (45.676596–66.676510) |
| host-realm fixture test (native reference) | 340.899663 (288.341267–454.993063) |
| fixture translation + V8 compilation | 0.005635 (0.003583–0.006656) |
| patch generation | 0.024920 (0.023230–0.129695) |
| HTTP empty favicon round trip | 0.230132 (0.148969–0.439281) |

The standalone suite medians were higher than the separate Round 4 run. The standalone runs were not paired, so the difference cannot be attributed to the reporter. These tests do not include CLI startup, recording saves, HTTP, UI, or live providers, and do not prove global optimality.

## Independent audit: Round 6 (reviewed main `8d7a35c`)

| Finding | Reproduction and disposition |
| --- | --- |
| A malformed collection constructor name hid the entire diagnostic | `hostile.mts` reproduced four lost edits (message, name, code, user) with complete results but a fallback diagnostic. Collection labels now accept only primitive strings; a rejected name gets a local marker. Unexpected value-projection failures are also confined to that value. All four edits now diverge and the fallback is absent. The new native/direct-VM test varies four fields on each of two Errors for each of 11 shapes (88 individual record comparisons), and checks result and summary parity. |
| Node can fail before delivering a top-level hostile throw | Stock Node 24.24.0 with test isolation disabled and no custom reporter returned `1` for a conventional Error and timed out (`124`) for a throwing message getter, proxy, and revoked proxy. The Workspace route reproduced the three 5-second timeouts without a complete report. Nested controls completed. Node 22.12.0 cancelled the accessor test and its successor rather than hanging. The harness reports a timeout as failed/incomplete; a test checks that contract and accepts a complete failure/cancellation on Node versions that deliver events. No fixture rewriting, expanded worker eligibility or less restrictive execution was introduced: the reporter cannot recover events Node never emitted. |
| Explicit assertion text resembling a diff delimiter was dropped | `hostile.mts` found no divergence for the changed user suffix. The reporter now separates the trailing Node diff only for operators that append it and when its header and body have the expected shape, rather than splitting on the first delimiter. The edit now diverges and source/workspace/delay drift still does not. Node delivers a single combined message; arbitrary text forged to match the entire trailer is not independently authenticated. |
| Shared traversal budget hid readable Error siblings | The reviewer matrix reproduced **51/52** edits with no runtime-only differences; the wide cause hid the user field. Scalar Error siblings are visited before recursive fields and recursive Error branches reserve part of the budget for siblings. The same matrix now detects **52/52** with no runtime-only differences. The node/depth limits remain explicit; very deep and wide unvisited leaves still compare equal. |
| Long strings and marker/key collisions lost changes | The long suffix, proxy marker string and symbol-vs-string key each went from no divergence to divergence. Long strings retain a bounded prefix plus length and a SHA-256 fingerprint of original UTF-16 units; special values have typed diagnostic records and bracket-prefixed user keys are escaped separately from symbol keys. Distinct local symbols with the same description, proxy targets, and getter exception text are still not distinguished. |

The comparison reports changes in the captured projection, not proof of full input equality. A limit or opaque-value marker means that portion was not compared. A bounded traversal does not cap the allocation in `Reflect.ownKeys` or make synchronous getters terminate. A future deeper comparison would need a separately bounded policy for safely accessible data, not inspection of proxies or an unconditional guarantee of lossless arbitrary graph equality. The projection retains the per-event last-resort catch for reporter failures outside the value walk.

The supplied `projection.mts`, `edges.mts`, `hostile.mts` (including `--matrix`), `verify.mts` and `agentbench-audit-fast.mts` were rerun. Frozen nested assertions, tagged causes, typed name/diagnostic escaping, hidden fields, shared topology, bundled exact fast/native parity excluding time, and provider routing and worker containment checks held. No browser or remote provider was exercised. The reviewer's fresh-host baseline was **1345.850166 ms (1303.105620–1594.120595)**; the benchmark's historical denominator is a separate sample. The reviewer saw the constructor-lookup prototype improve sequential paired timing (**1.0373×**, **18/25**) but not concurrent (**0.9450×**, **9/25**). The kind-gated lookup is used here to avoid unnecessary reflection while rejecting bad collection labels, not claimed as a speedup.

**Local rotation:** Ubuntu 22.04.5 LTS, Linux 6.8.0-1060-aws, Intel Xeon on KVM, four available CPUs, 16,367,788 KiB RAM, Node 24.24.0/npm 11.21.3. Run the supplied `rotate.mts` with revision directories `pr12` at `1c0db0a`, `main` at `8d7a35c`, and `variant` at Round 6. The script alternated six execution cases for one warmup plus 25 measured rounds and asserted exact current traces excluding elapsed time and equal outcomes and tool actions across revisions.

| Revision | Sequential median (min–max), ms | Concurrent median (min–max), ms |
| --- | ---: | ---: |
| PR #12 | 146.386214 (90.552829–284.902219) | 112.248824 (83.264631–205.357863) |
| PR #13 | 134.410630 (100.166973–308.263321) | 110.535441 (81.265186–172.252145) |
| Round 6 | 132.151029 (103.349159–336.247531) | 114.675317 (91.718775–239.007083) |

Round 6 paired speed ratios were **1.0469× / 0.9284×** against PR #12 (**14/25 / 8/25** wins), and **1.0647× / 0.8379×** against PR #13 (**15/25 / 4/25** wins). Sequential performance did not drift below the previous **1.0053×** target in this rotation; concurrent performance did, and no cross-schedule no-regression claim is supported. The measurements do not isolate which phase accounted for the concurrency difference.

**One final standalone `npm run bench`** on the same host (not paired with the older standalone run). Both suite outcomes remained **5/8** and **7/8**; **399 ms** summed test turn time overlaps under concurrency and is not wall time. This suite timing excludes CLI startup, recording saves, HTTP, browser and live-provider requests.

| Operation | Median (observed min–max), ms |
|---|---:|
| eval both suites | 217.159591 (199.170905–242.912591) |
| eval concurrent scripted pair | 148.757502 (125.988014–209.848215) |
| diffRuns | 0.009324 (0.003078–0.016144) |
| store list | 0.102122 (0.096830–0.697711) |
| store get | 0.026949 (0.024792–0.039867) |
| HTTP runs | 1.363639 (0.909139–1.962465) |
| HTTP diff | 0.802924 (0.671919–1.280632) |
| HTTP run | 1.399879 (0.741555–2.894233) |
| HTTP static | 0.737588 (0.429681–0.839021) |
| isolated AST lookup | 0.389832 (0.203702–2.175438) |
| scripted starter syntax check | 0.104894 (0.091395–0.255888) |
| scripted starter fixture test | 3.806647 (1.726595–16.222717) |
| scripted syntax check | 0.111016 (0.096706–0.148042) |
| scripted fixture test | 2.272494 (1.281180–4.936935) |
| scripted syntax check (native reference) | 28.903849 (26.039223–31.152552) |
| scripted fixture test (native reference) | 65.246624 (58.731466–109.432642) |
| workspace create + close | 0.704289 (0.663390–1.078950) |
| host-realm fixture test | 46.906302 (42.145476–54.207675) |
| host-realm fixture test (native reference) | 346.301209 (282.790981–452.551816) |
| fixture translation + V8 compilation | 0.003529 (0.003337–0.005423) |
| patch generation | 0.018918 (0.014010–0.043334) |
| HTTP empty favicon round trip | 0.166257 (0.121674–0.257989) |

## Independent audit — Round 7 (`722e2ba`)

Task comparison now returns `equal`, `different`, or `unverified`. Round 8 below tightens and documents the comparison contract. Where comparison data is incomplete, `unverified` takes precedence; a known divergence is still reported separately.

| Finding | Outcome |
| --- | --- |
| Authored assertion diff-shaped text | Keep the original message in the trace when a diff-shaped suffix cannot be authenticated. Node can append a generated diff even when `generatedMessage=false`; the normalized display remains readable but the task cannot compare equal on that evidence. |
| Cut-off projection | Raise depth from 24 to 40; keep the 512-node/field budget. Node, depth, and string cutoffs, unreadable values, and unsupported state yield explicit reasons. A digest can detect a difference but is not evidence of completeness. |
| Keys and Error fields | Compare typed structural records rather than just display text. Encode key boundaries, identify local symbols by graph-relative identity, and distinguish registry symbols from local symbols. Unresolved cross-run local identity remains unverified. Ordinary Error `diff` and `generatedMessage` are retained. |
| Worker-backed performance | Deferred the reporter's crypto load until long-string projection. Keep native, worker, and direct VM parity on audited fixtures. See below for the paired result and attribution limits. |
| Opaque values and capture | Proxies cannot verify equality. Keep typed test results, plans, and summary outside the diagnostic prefix and append them to truncated display output. Missing summaries and truncated streams or records are unverified. Stock Node's direct hostile throws still sometimes fail to deliver a summary; there is no result to recover in those cases. |

The checked-in older traces lack coverage metadata and therefore cannot verify equality. Same-run comparisons do not bypass that check. Generated-graph regression tests cover independent edits in arrays, objects, Maps, Sets, deep and wide graphs, colliding keys, opaque reads and assertion text. Clean stack, path, and timing drift remains equivalent in the covered cases. The reviewer's coercion and hostile scripts predate the three-valued API: their numeric `change:null` alone does not establish equality. The current regression tests assert the comparison field.

### Paired controls

Machine: `devin-box`, Ubuntu 22.04.5, Linux 6.8.0-1060-aws, Intel Xeon under KVM, four available CPUs and 16,367,788 KiB RAM, Node 24.24.0. Ran `node --import tsx scripts/swapped.mts <snapshot-root> 25 pr12` using the reviewer's driver from the audit attachment, with the default affinity. The first run compared audited main to PR #12 (`1c0db0a`); the second used `AGENTBENCH_AUDIT_CANDIDATE=round7`. Both runs checked exact suite outcome/tool/exit/diff parity, not byte-for-byte compatibility of the new trace fields with the old schema. Separately, the reviewer's `verify.mts` checked exact non-latency trace parity between backends on the final reporter.

| Candidate / schedule | Candidate median (min–max), ms | PR #12 median (min–max), ms | Median paired speed; wins | Candidate first / reference first |
| --- | ---: | ---: | ---: | ---: |
| Audited main / serial | 157.889585 (113.954413–292.307028) | 150.160779 (106.465678–432.715095) | 0.91066×; 3/25 | 0.91066× / 0.90115× |
| Audited main / concurrent | 135.856248 (100.208751–237.191507) | 130.404987 (92.315724–259.459253) | 0.92745×; 9/25 | 0.97006× / 0.88677× |
| Round 7 / serial | 194.682840 (110.005923–367.828329) | 194.113627 (105.415880–446.463313) | 1.01794×; 15/25 | 1.00160× / 1.03542× |
| Round 7 / concurrent | 166.817544 (86.978515–334.146021) | 174.012758 (91.142228–336.436064) | 1.02932×; 13/25 | 0.97999× / 1.03691× |

The overall paired ratios cleared 1× in this run, but concurrent candidate-first did not, and the serial marginal median was still slightly higher. These samples do not establish order-independent recovery. On the audited-main controls, worker group deltas were +21/+19 ms and parent CPU deltas were +34.191/+28.099 ms (serial/concurrent); in the candidate pairing these were −13/−18 ms and +9.753/+10.081 ms. Summed turn durations are not wall-time components.

Parent CPU profiles of 35 evaluations restricted to the worker-backed AST resolver and JSON Patch tasks did not isolate one causal operation: module format detection sampled 138.7 ms on PR #12, 143.3 ms on audited main, and 257.4 ms on Round 7, while other sampled categories moved in both directions. The profiles do not measure CPU inside the worker isolate. To test whether the crypto import alone accounted for the regression, paired audited main against both supplied prototypes, 25 pairs per schedule, with exact non-latency traces. Audited main's median reference/current ratios against lazy crypto were 0.93077× serial and 0.95638× concurrent; against metadata reuse they were 1.04761× and 0.99961×. This supports deferring the import as a contributor, not identifying it as the sole cause; the reviewer's lazy-vs-PR-12 control still fell short. Metadata reuse was not adopted. A next isolation step is to take worker-local profiles and compare repeated A/B controls with randomized order and fixed host load.

### Final standalone benchmark

One final `npm run bench` on the machine above. These are measured medians and min–max ranges, not intervals or promises about other machines. The audited suite outcomes remain 5/8 and 7/8.

| Operation | Median (ms) | Min–max (ms) |
| --- | ---: | ---: |
| eval both suites | 156.908489 | 134.367213–212.151167 |
| eval concurrent scripted pair | 147.711964 | 134.578278–182.576593 |
| diffRuns | 0.007327 | 0.004691–0.047233 |
| store list | 0.233829 | 0.102431–0.858519 |
| store get | 0.033150 | 0.027558–0.149605 |
| HTTP runs | 1.469554 | 0.821408–2.632186 |
| HTTP diff | 1.851085 | 1.076153–3.286460 |
| HTTP run | 1.467186 | 1.060764–2.459143 |
| HTTP static | 0.857757 | 0.316263–1.090036 |
| isolated AST lookup | 0.341455 | 0.275953–3.097835 |
| scripted starter syntax check | 0.100124 | 0.090944–0.287216 |
| scripted starter fixture test | 3.427212 | 2.154027–10.344154 |
| scripted syntax check | 0.173565 | 0.119366–0.623160 |
| scripted fixture test | 2.283649 | 1.746557–3.954930 |
| scripted syntax check (native reference) | 62.373013 | 37.327773–110.411517 |
| scripted fixture test (native reference) | 91.257986 | 71.251213–108.479000 |
| workspace create + close | 0.745782 | 0.664588–1.010415 |
| host-realm fixture test | 54.675277 | 45.729688–95.191020 |
| host-realm fixture test (native reference) | 312.506103 | 283.470951–527.188877 |
| fixture translation + V8 compilation | 0.005768 | 0.003675–0.006338 |
| patch generation | 0.029451 | 0.024484–0.109494 |
| HTTP empty favicon round trip | 0.254754 | 0.189824–0.361933 |

Tests: 53 passed on Node 24.24.0 and 22.12.0 at the audited main revision, including the two PR #15 review regressions. Typecheck, build, benchmark and whitespace check completed. Reviewer coercions, edges, projection, parity, fast-path, hostile, and hostile matrix scripts exited 0. Stock Node boundary returned 1 for the ordinary failure, and deadline exit 124 for getter, proxy and revoked proxy. The comparison UI was not visually verified.

## Independent audit — Round 8 (`8ca5b1e`)

**Comparison contract.** `equal` means the aligned tool identities, arguments, exit codes, statuses, diffs, retrieved snippets, and comparable output records matched with no detected incomplete region. The comparison covers returned results, not the entire workspace on each tool call: grep returns matching lines, AST lookup returns matching declarations, and syntax-check success does not imply source equality. For failure diagnostics, the projection compares own readable values and supported built-in payloads under an explicit prototype/brand policy. Known intrinsic prototypes are checked against their captured descriptors; unknown or modified prototypes and detected unsupported brands cannot verify equality. It compares values, not property descriptors, getter identity, private fields, or unobservable internal state. Native Error stacks and typed timing are deliberate exclusions. Generated text is stripped only under the existing authentication/uncertainty rules. Workspace-root slots are distinct from authored strings, but the presence of a slot is not proof Node authored the path. Old or insufficient captures and known loss cannot verify equality; a known divergence can still be reported separately.

| Finding | Reproduction and disposition |
|---|---|
| Lossy non-test output | The 48,008-character identical syntax-check prefixes now yield `unverified` at turn 1; the retained syntax output segments distinguish normalized placeholders and keep trailing whitespace available for comparison. A grep edit that changes only indentation now diverges at turn 1 because the raw retrieved context is compared; display text stays unchanged. Files and snippets retain returned text, and decoded source with invalid UTF-8 carries a reason. Test reports retain their separate completeness metadata. Tests rotate indentation and over-limit line lengths. |
| Unsupported shapes | Changing inherited data through a custom prototype, changing boxed payloads under ordinary/null prototypes, and replacing a collection's prototype no longer verifies equality. Native, worker and VM reporters recognize the supported brands; direct VM execution captures the fixture realm's built-ins before running fixture code. Regression tests vary boxed constructors and collections. |
| Workspace namespace | Error message and URL path segments are encoded separately from ordinary string values. The authored marker vs. actual workspace path now diverges, while independent workspace drift still compares equal. The regression rotates suffixes, including another literal marker in the suffix. |
| Authored assertion text | Retain the conservative result. Fresh baseline self-replay: **5/8 equal, 3/8 unverified (37.5%)**, all at turn 5: `json-patch-rfc6902`, `ast-import-resolver`, `async-dag-scheduler`. Fresh AST/LSP self-replay: **8/8 equal**. An authored deep equality assertion with a nested Error remains unverified under harmless drift; genuine generated deep/strict and ordinary non-trailer controls stay equal. A future improvement would require authenticating the generated trailing text without removing authored content. |
| Comparison cost | The supplied prototype reproduced on the audited source: 12.045 → 7.097 µs/diff, 1.72066× paired, 25/25 wins. Comparing the final indexed implementation to JSON serialization with all other Round 8 logic held fixed: **15.703 → 10.591 µs/diff, 1.47762× paired, 25/25 wins**. The comparison matched on fresh bundled self/cross-suite and JSON-roundtripped recordings; malformed non-string and sparse arrays are unverified. This is a diff-loop optimization, not an eval or HTTP speed claim. |

### Paired evaluation and worker profiles

Machine: `devin-box`, Ubuntu 22.04.5, Intel Xeon under KVM, four available CPUs (affinity 0–3), Node 24.24.0. The reviewer measured PR #15 at 0.89910× serial / 0.90459× concurrent on default affinity and 0.97712× / 0.95815× on four CPUs. The final local Round 8 rotation ran 25 alternating-order pairs per schedule with `swapped.mts`, against PR #12 (`1c0db0a`). It checks suite outcomes, tools, exit status and diff parity; cross-version traces are not byte-identical.

| Schedule | Round 8 median (min–max), ms | PR #12 median (min–max), ms | Median paired speed; wins | Candidate first / reference first |
|---|---:|---:|---:|---:|
| Serial | 152.783979 (109.962395–374.440252) | 171.941124 (106.146527–321.419013) | 0.95526×; 8/25 | 0.98350× / 0.92068× |
| Concurrent | 123.421405 (92.799084–274.993601) | 145.341622 (90.908282–228.881891) | 1.02792×; 14/25 | 1.02792× / 1.03758× |

**Serial no-regression was not recovered.** The median paired speed implies about 4.68% more time than PR #12, despite the lower unpaired median; the wide ranges and order strata matter. Concurrent was faster by the paired median in this rotation but is not a cross-machine guarantee. Summed worker turn deltas were +23/+4 ms serial/concurrent; these overlap other work and are not wall-time components.

Worker-local CPU profiles sampled the actual baseline JSON Patch and AST resolver workers using a 100 µs inspector sampling interval in scratch copies (24 profiles per revision). Median per-worker self time attributed to the embedded entry/reporter source rose from **1.963 to 5.771 ms**; pooled sampled time was **68.680 to 143.749 ms**. Round 8 samples include projection, encoding, and prototype descriptor validation (11.911 ms pooled self time for validation). This identifies costs inside the worker, not a sole cause of the wall-time change: the bucket also includes bootstrap/bridge code, other buckets moved, and sampling perturbs execution. Next experiments: cache validation only across boundaries with no user execution and batch canonical records across the worker port, then time each change independently with exact non-latency parity.

### Final standalone benchmark — Round 8

One `npm run bench` on the same machine. Median (min–max), milliseconds; suite outcomes were unchanged at 5/8 and 7/8.

| Operation | Median (min–max), ms |
|---|---:|
| eval both suites | 133.432771 (124.873502–140.690415) |
| eval concurrent scripted pair | 122.012829 (89.719418–148.942218) |
| diffRuns | 0.006640 (0.005237–0.013092) |
| store list | 0.081863 (0.068267–0.106503) |
| store get | 0.026257 (0.022072–0.535059) |
| HTTP runs | 0.798604 (0.609103–1.419402) |
| HTTP diff | 0.674964 (0.411188–1.976245) |
| HTTP run | 0.630547 (0.476032–1.341320) |
| HTTP static | 0.301917 (0.225481–0.605775) |
| isolated AST lookup | 0.186573 (0.171097–0.236825) |
| scripted starter syntax check | 0.079049 (0.077821–0.092357) |
| scripted starter fixture test | 2.389498 (1.903299–2.989363) |
| scripted syntax check | 0.090706 (0.083418–0.150688) |
| scripted fixture test | 1.627011 (1.392397–1.926887) |
| scripted syntax check (native reference) | 27.192007 (24.312409–34.926335) |
| scripted fixture test (native reference) | 64.075871 (54.002501–103.564973) |
| workspace create + close | 0.898932 (0.657145–1.151483) |
| host-realm fixture test | 45.314066 (40.695740–79.316566) |
| host-realm fixture test (native reference) | 350.984628 (291.850299–397.391924) |
| fixture translation + V8 compilation | 0.003667 (0.003457–0.006151) |
| patch generation | 0.024926 (0.014631–0.051750) |
| HTTP empty favicon round trip | 0.283393 (0.196024–0.776853) |

Checks at the Round 8 benchmark revision: 58 passed on Node 24.24.0 and 22.12.0. The post-review workspace-normalization regression brought merged PR #16 to 59. Typecheck, build, benchmark and whitespace check completed; exact bundled native/fast trace parity excluding latency and CLI/disk/HTTP parity were reproduced. The comparison UI was not visually verified.

## Independent audit — Round 9 (`633b76b`)

The Round 8 contract above covers returned data with no **detected** incompleteness, not every internal slot an object could have or the integrity of an edited recording. Fresh self-comparison is now **8/8 equal on each suite**; pass outcomes remain **5/8 baseline, 7/8 AST/LSP**.

| Decision and goal | Problem and reason | Possible new problem and mitigation |
|---|---|---|
| Fail closed for null prototypes; probe known hidden brands | Erasing the prototype of a URL, Locale, or URLSearchParams let its intrinsic payload escape an own-property walk. Null-prototype objects are now unverified; captured intrinsic getters also detect the three brands under Object.prototype. Ordinary supported objects still compare their recorded fields. | Genuine null-prototype records now lose verified equality. There is no exhaustive JavaScript plain-record brand predicate: unrecognized objects reparented to Object.prototype can still hide intrinsic state. Add intrinsic probes as needed, or require trusted construction provenance before treating a value as a plain record. |
| Validate recording completeness and context where compared | Missing results or uncertainty arrays, empty canonical or syntax segments, and malformed snippets previously certified equality or threw. Require recorded evidence; sparse/non-string records are invalid. Validate snippets before comparing or rendering them. Reviewer CLI and HTTP comparisons reported `unverified` for omitted results; malformed context returned HTTP 200 and `unverified`. | Older recordings can load but may not verify; rerun to generate the metadata. The inspector skips malformed entries and shows the uncertainty reason. These are structural checks, not protection against arbitrary edits to a valid-looking recording; a versioned schema and explicit provenance could strengthen future import validation. |
| Authenticate generated assertion trailers using the captured prototypes | The three turn-5 baseline failures could not authenticate their operand shapes. The branches that normalize regenerated text or check a diff-shaped trailer use bounded prototype and descriptor checks and exact Node message reconstruction. | When the check does not authenticate the text, keep the original as received and mark comparison `unverified`. This is not a rule for every edited message: text compared directly can instead be `different`, as in the strict primitive suffix control. Exact reconstruction also cannot distinguish a manually reconstructed byte-identical message. Authored nested-error assertion drift remains unverified. |
| Validate emitted syntax diagnostic bytes | Streaming validation per pipe distinguishes valid emitted UTF-8 containing U+FFFD from malformed bytes on the pipe without dropping the decoded display. | This does not detect source bytes that Node replaced before encoding a quoted diagnostic line. Round 10 validates the source separately. A successful diagnostic that returns no source excerpt does not certify source-file byte equality. |
| Keep indexed comparison; do not ship batching | The reviewer’s validated JSON serialization control took 13.335 vs 8.954 µs/diff indexed (1.486×, 25/25 indexed wins). Local rerun against audited main: 15.133 vs 10.398 µs/diff (25/25 indexed wins). Batching up to 32 worker messages gave the reviewer 1.00723× serial (15/25) and 0.95935× concurrent (8/25); local replication gave 1.02214× (14/25) and 0.96940× (9/25), respectively. | The comparison-only gain is not suite speed. Batching can also lose unflushed records on timeout; keep the current protocol. If revisited, require failure-path parity and consistent improvement across both schedules and orders. |
| Keep performance results tied to their workload and host | PR #12 speed did not consistently return. Report separate paired and standalone ranges instead of inferring speed across hosts or protocols. | Worker, VM and other timings overlap and do not isolate a cause. Profile phases inside the worker and measure individual changes with matching outputs and repeated alternating orders; avoid caching across fixture execution without proven invalidation. |

### Paired evaluation

Local machine: `devin-box`, Ubuntu 22.04.5, Intel Xeon under KVM, CPU affinity 0–3, Node 24.24.0/npm 11.21.3. The supplied `swapped.mts` used one warm-up and 25 alternating pairs per schedule against PR #12 (`1c0db0a`), with task outcome, tool, exit, status and patch parity, not byte-for-byte cross-version trace parity. Speed is the median of per-pair reference/candidate wall time.

| Schedule | Round 9 median (min–max), ms | PR #12 median (min–max), ms | Median paired speed; wins | Candidate first / reference first |
|---|---:|---:|---:|---:|
| Serial | 124.973491 (97.099127–198.157567) | 117.685397 (89.835552–204.747893) | 0.92205×; 8/25 | 0.91351× / 0.93156× |
| Concurrent | 105.366514 (81.486903–162.065768) | 87.813972 (75.355799–130.930329) | 0.88521×; 2/25 | 0.88054× / 0.89247× |

The reviewer measured the audited main at **0.96675× serial / 0.99796× concurrent** on default affinity and **0.98338× / 0.92849×** on four CPUs. The independent standalone medians were 79.794/83.048 ms serial and 46.736/40.681 ms concurrent in two default-affinity runs. These are not paired with the local measurements and cannot identify a change in execution speed.

### Final standalone benchmark — Round 9

Single `npm run bench` invocation, same local machine and Node version; medians and observed ranges in milliseconds.

| Operation | Median (min–max), ms |
|---|---:|
| eval both suites | 119.723599 (113.043797–128.164155) |
| eval concurrent scripted pair | 129.486541 (123.782032–140.107925) |
| diffRuns | 0.008291 (0.006228–0.028052) |
| store list | 0.081645 (0.073526–0.223388) |
| store get | 0.027306 (0.026171–0.393096) |
| HTTP runs | 0.900869 (0.655182–1.816392) |
| HTTP diff | 0.500376 (0.457814–0.641053) |
| HTTP run | 0.590224 (0.508239–0.855541) |
| HTTP static | 0.352719 (0.231715–0.648657) |
| isolated AST lookup | 0.214698 (0.189118–0.245095) |
| scripted starter syntax check | 0.090700 (0.087813–0.113540) |
| scripted starter fixture test | 2.167248 (1.733084–2.387939) |
| scripted syntax check | 0.100838 (0.084392–0.248782) |
| scripted fixture test | 1.604772 (1.306543–2.724179) |
| scripted syntax check (native reference) | 33.682741 (26.739517–65.562865) |
| scripted fixture test (native reference) | 64.452179 (53.389774–103.378936) |
| workspace create + close | 0.636451 (0.574468–0.753017) |
| host-realm fixture test | 42.512868 (38.495651–55.605161) |
| host-realm fixture test (native reference) | 297.059917 (276.907262–420.998914) |
| fixture translation + V8 compilation | 0.004079 (0.003702–0.005000) |
| patch generation | 0.015427 (0.014832–0.022163) |
| HTTP empty favicon round trip | 0.170257 (0.133245–0.209727) |

Checks: 62 passed on Node 24.24.0 and Node 22.12.0; typecheck, build and benchmark completed. Reviewer backend checks reproduced exact bundled native/fast trace parity excluding latency and run identity/date. Stock Node still timed out in the getter, proxy and revoked-proxy controls before reporting (124; ordinary Error control exited 1). The comparison UI was not visually verified.

## Independent audit — Round 10 (`e84ab46`)

| Decision and goal | Problem and reason | Possible new problem and mitigation |
|---|---|---|
| Check raw syntax input independently of the pipes | Native Node decodes the file before printing excerpts: different malformed byte sequences can become identical, valid UTF-8 stderr. Validate the bytes before either syntax route, even if Node eventually succeeds. Literal U+FFFD stays valid, and the per-pipe check independently covers malformed emitted bytes. | One extra read on the native route; the fast route already reads the file. Keep native diagnostics when the read fails, but mark the turn unverified. This is not a source digest or an atomic snapshot against a concurrent writer; use an immutable input snapshot if that guarantee is needed. |
| Distinguish invalid turns from genuine empty recordings | Check the array and element shapes before comparing, validate nested capture data, and require recorded evidence when a successful retrieval reported a match or a successful edit reported a patch. The CLI and HTTP use the same comparator; the inspector skips invalid slots. | Partial/legacy recordings may require a rerun to verify. This is not authentication: a well-formed edited payload and a genuinely empty turn array cannot be distinguished from genuine captures by shape alone. Versioned recording manifests could make omission detectable. |
| Reject detectable hidden brands before projecting records | Reparenting removes the ordinary prototype signal. Use native predicates, a clone check limited to keyless records, and captured receiver probes including available Intl `resolvedOptions` methods, abort objects and Headers. Fail closed for null prototypes and unsupported detected brands; the tested plain-object controls remain equal. | Receiver probes are runtime-dependent and finite. An exotic object with an unknown hidden slot that is indistinguishable from a plain record can still pass; native predicates and cloning are not an exhaustive brand oracle. A stronger contract would need trusted construction provenance or would have to make ambiguous records unverified. Do not clone objects with authored own fields/getters just to guess their brand. |
| Avoid loading the Headers implementation at startup in audited workers | An eager capture of Node's lazy Headers implementation adds work even when a worker never projects an object that needs it. Capture eagerly before untrusted native/direct-worker fixtures, but defer it in the VM reporter and workers that run checked-in, audited inputs. | A lazy probe would be unsafe if fixtures could replace the global before capture. Keep untrusted execution on the eager path and preserve the exact source/test gate for the audited worker. Gains from this change are not isolated by the paired runs. |
| Keep the safety checks; do not ship the two comparison prototypes | On the audited base, the reviewer's context-reuse and single-pass canonical patches measured 0.99069× (0/25) and 1.00328× (18/25), respectively. Local repeat: 0.98595× (10/25) and 1.00892× (13/25). Neither shows a material, consistent gain, and these are comparison-loop measurements, not suite execution. | Structural validation adds comparisons; the standalone diff median below is not a same-run A/B for that cost. Try bounded, memoized validation only for immutable loaded recordings and measure cold and warm comparisons separately. Never cache the validity of mutable recordings. |

The audit's assertion-text correction is in the Round 9 decision above: exact reconstruction is used for the regeneration or diff-shaped trailer branches, not for every message. Text kept verbatim can compare `different` rather than `unverified`. The byte validator authenticates neither source identity nor authorship.

### Paired evaluation

The independent reviewer measured PR #17 vs PR #12 at **0.92862× / 0.89946×** (serial/concurrent, default affinity) and **0.95467× / 0.89784×** (four CPUs), and PR #17 vs PR #16 at **0.98813× / 0.96662×** (four CPUs). These are the reviewer's direct measurements, not ratios of the local standalone runs.

Local Round 10 used the supplied `swapped.mts` with one warm-up and 25 alternating pairs per cohort on `devin-box`, CPUs 0–3, Node 24.24.0. References were scratch snapshots of PR #12 (`1c0db0a`), PR #16 (`633b76b`), and the audited PR #17 (`e84ab46`), with shared installed dependencies. Task outcomes, tools, exit codes, test status and patches matched across references; the PR #17 comparison additionally checked exact non-latency task/turn data. Speed is the median of the per-pair reference/candidate wall-time ratios. Other local checks overlapped the paired command, and ranges were wide; this cohort is not an isolated estimate of the patch's cost.

| Candidate SHA | Reference SHA / schedule | Round 10 median (min–max), ms | Reference median (min–max), ms | Paired speed; wins | Round 10 first / reference first |
|---|---|---:|---:|---:|---:|
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #12 `1c0db0a1861a2276b5cc58a20924e85daf218927` / serial | 298.673082 (125.302396–645.440655) | 242.993318 (98.860756–553.799638) | 0.80843×; 5/25 | 0.76694× / 0.83523× |
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #12 `1c0db0a1861a2276b5cc58a20924e85daf218927` / concurrent | 216.385931 (96.156436–565.165468) | 183.424738 (78.180605–420.223927) | 0.84705×; 6/25 | 0.84705× / 0.84864× |
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #16 `633b76bb9aaad8c502ef94a0571d31e9ea6e693d` / serial | 282.333129 (118.879608–815.256391) | 274.197150 (89.448136–1197.909250) | 0.95747×; 7/25 | 0.95788× / 0.91292× |
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #16 `633b76bb9aaad8c502ef94a0571d31e9ea6e693d` / concurrent | 226.058367 (99.389770–519.971081) | 205.293670 (86.728309–530.240690) | 0.89064×; 4/25 | 0.83479× / 0.89236× |
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #17 `e84ab469f5acd7d17e6278532d20978a35d5dd31` / serial | 261.500875 (125.192431–757.405233) | 223.279118 (119.646473–816.710417) | 0.90389×; 8/25 | 0.90389× / 0.90256× |
| `0c12e7497f23ab1427bfd2bb1100358b6d4280e3` | PR #17 `e84ab469f5acd7d17e6278532d20978a35d5dd31` / concurrent | 220.077113 (103.595245–512.181942) | 183.524233 (92.016504–408.472128) | 0.87080×; 6/25 | 0.83498× / 0.88220× |

Performance recovery was not demonstrated. The reviewed PR #17 measurements do not establish why PR #16 was faster: the grouped measurements overlap and changed with order. In the local Round 10 pairs against PR #17, summed worker-turn time rose by a paired median of 29 ms serial and 61 ms concurrent; the corresponding native-DAG groups rose 1 ms and 2 ms. Neither is a worker CPU measurement or a decomposition of wall time. Storage/diff validation is not invoked by the timed suite runner. Profile startup and projection inside workers separately and use isolated alternating pairs of one change at a time before attributing the gap. None of the observed costs justifies removing the checks that prevent lossy diagnostics, missing recordings, and detected opaque state from being certified equal.

### Final standalone benchmark — Round 10

One `npm run bench` on Node 24.24.0 with four CPUs, after the paired workload. Medians and observed ranges in milliseconds; comparisons with the reviewer's different host or affinity are not paired. The reviewer found that 13 of 22 published Round 9 ranges overlapped both of their runs.

| Operation | Median (min–max), ms |
|---|---:|
| eval both suites | 155.511200 (117.774278–178.224165) |
| eval concurrent scripted pair | 99.596593 (93.636906–104.965949) |
| diffRuns | 0.013253 (0.011592–0.018797) |
| store list | 0.085104 (0.078012–0.094238) |
| store get | 0.026424 (0.024680–0.070159) |
| HTTP runs | 0.815907 (0.688950–1.408757) |
| HTTP diff | 0.899812 (0.491406–1.504371) |
| HTTP run | 0.720623 (0.541744–1.657099) |
| HTTP static | 0.396984 (0.314539–0.604764) |
| isolated AST lookup | 0.238470 (0.197877–0.382231) |
| scripted starter syntax check | 0.093654 (0.090856–0.113821) |
| scripted starter fixture test | 2.441867 (1.902531–4.363143) |
| scripted syntax check | 0.093875 (0.088667–0.101248) |
| scripted fixture test | 2.141493 (1.518175–2.778376) |
| scripted syntax check (native reference) | 42.846646 (36.212234–81.535489) |
| scripted fixture test (native reference) | 99.362494 (74.970245–151.935811) |
| workspace create + close | 0.721626 (0.594749–1.776317) |
| host-realm fixture test | 45.021874 (40.680674–71.863346) |
| host-realm fixture test (native reference) | 345.030314 (282.833778–508.196927) |
| fixture translation + V8 compilation | 0.004616 (0.003769–0.013196) |
| patch generation | 0.022602 (0.015260–0.078029) |
| HTTP empty favicon round trip | 0.293888 (0.211924–0.472726) |

Checks: 63 passed on Node 24.24.0 and Node 22.12.0. Typecheck, build and benchmark exited zero. The direct/CLI/HTTP tool-coverage matrix returned `unverified` for `turns: {}`, `turns: null`, omitted `turns` (with only legacy `steps`), `turns: [{}]`, `turns: [null]`, missing non-test output, and an entirely emptied successful read context array, with CLI exit 0 and HTTP 200. This did not cover inconsistencies within a nonempty context array. Both fresh suites had 8/8 equal self-comparisons, with unchanged pass outcomes (5/8 baseline and 7/8 AST/LSP). The inspector was not visually verified.

## Independent audit — Round 11 (`91f69bb`)

| Decision and goal | Problem and reason | Possible new problem and mitigation |
|---|---|---|
| Validate successful read and grep against the evidence recorded by the tool | Well-typed but contradictory output and snippets passed the shape check. Require the single full-file snippet to identify the requested file and match the output byte-for-byte as a recorded string; for grep, compare the displayed matches in order using the writer's trimming rule. A genuinely empty file and a no-match search are valid. | Contradictory older or imported captures are now unverified. This is not evidence of authenticity if both fields are edited consistently; use independent provenance for that guarantee. |
| Detect opaque built-ins with primitive own data without invoking getters | The keyless-only clone check missed FormData, Request, Response, Memory, and Segments with an added string field. Allow clone checking when all enumerable own string fields are primitive cloneable data. The clone check rejects the audited objects, including the cross-realm Segments control; ordinary records still verify. | Cloning is runtime-dependent and not an exhaustive brand oracle. Skip it when it could traverse nested values or invoke authored getters; other receiver probes still apply. Runtimes may accept more brands in the future, so keep observable-state regressions and prefer trusted construction provenance for stronger guarantees. |
| Reuse validation for immutable loaded recordings | Repeated comparisons were revalidating the same complete JSON. Memoize turn shape, argument keys, context validity, and uncertainty only for the existing deep-frozen store path. Compare values across sides as before. | First comparison now pays validation and cache allocation; samples below bound the cost. Weak keys let replaced recordings and their validation be collected. Mutable recordings and arbitrary shallow freezes are not admitted. Consider lazy per-turn validation or a versioned parser that produces this evidence while loading, and measure cache memory and cold cost before changing the design. |
| Measure stages separately; keep accuracy checks | Diff timing is separate from suite execution. Worker-local timings isolate creation/initialization up to the message wait from synchronous failure rendering. The reviewer’s ablations were diagnostic, not safe speedups. The local allocation-free args control improved mutable comparisons, but is not shipped: it changes property enumeration/read evaluation for non-JSON direct inputs and does not improve the cached path. | Synthetic failure timing is not the suite critical path. Instrument the bundled worker route next, with separate counts for failure shapes, and measure before adopting optimizations. The boot result does not support removing early capture of intrinsics needed before untrusted code executes. |
| Identify measured revisions and scope claims | The prior table did not name its exact candidate; the broad caption did not tell readers which malformed shapes were checked. Record both SHAs and list the controls. The reviewer saw 15/22 prior standalone ranges overlap both of its runs; neither concurrent range overlapped (58.635 and 57.723 ms medians vs 99.597 ms published). | Standalone comparisons across hosts remain descriptive. Use paired results for regressions and retain raw samples for inspection. |

The reviewer measured PR #18 against PR #12 at **0.80059×/0.74150×** (serial/concurrent, eight CPUs) and **0.81596×/0.89943×** (four CPUs); against PR #16 at **0.82186×/0.80677×** and **0.81316×/0.94463×**, respectively. Its four-CPU controls measured PR #18 vs PR #17 at **23.244 vs 10.859 µs/diff**, ordinary-record failure projection vs an unsafe brand-check ablation at **650.933 vs 415.689 µs/failure**, and found no resolved native wall-time cost from the extra source read (opposite signs by order).

### Local paired suite measurements

Node 24.24.0, CPUs 0–3 on `devin-box`, same dependency tree. The reviewer’s `swapped.mts` runner used one warm-up and 25 alternating pairs per cohort; it asserted task outcome, tool, exit code, test status and patch parity, not full trace identity across revisions. Speed is median reference/candidate time across pairs.

| Candidate SHA | Reference SHA / schedule | Candidate median (min–max), ms | Reference median (min–max), ms | Paired speed; wins | Candidate first / reference first |
|---|---|---:|---:|---:|---:|
| `e8f17fe2acab33ba75aa5f23397f2f3c41529e4c` | PR #12 `1c0db0a1861a2276b5cc58a20924e85daf218927` / serial | 131.949406 (106.395612–160.325757) | 105.516466 (90.511529–142.264179) | 0.82781×; 1/25 | 0.82548× / 0.82920× |
| `e8f17fe2acab33ba75aa5f23397f2f3c41529e4c` | PR #12 `1c0db0a1861a2276b5cc58a20924e85daf218927` / concurrent | 107.988837 (88.220154–143.363049) | 88.490087 (75.396105–137.104450) | 0.83823×; 3/25 | 0.82031× / 0.85668× |
| `e8f17fe2acab33ba75aa5f23397f2f3c41529e4c` | PR #16 `633b76bb9aaad8c502ef94a0571d31e9ea6e693d` / serial | 128.996678 (106.398040–155.511358) | 113.372866 (95.408099–121.200888) | 0.85857×; 1/25 | 0.85908× / 0.83894× |
| `e8f17fe2acab33ba75aa5f23397f2f3c41529e4c` | PR #16 `633b76bb9aaad8c502ef94a0571d31e9ea6e693d` / concurrent | 110.657879 (85.966612–124.944478) | 92.828378 (82.046820–105.930945) | 0.84413×; 0/25 | 0.84413× / 0.86081× |

Suite speed was not recovered. Paired medians of summed worker-turn deltas were +29/+55 ms vs PR #12 and +32/+47 ms vs PR #16 (serial/concurrent). Those durations overlap and include waits; they cannot be added to, or subtracted from, paired wall times.

### Local cost attribution and controls

Diff timings are for mixed fresh bundled self/cross inputs after JSON roundtrip, with 25 alternating pairs. Cold is the first comparison of separately prepared recordings; reads, parsing, and freezing are outside the timer. Warm uses the same recording pairs after one priming comparison. Structured diff outputs matched the PR #17 control for all valid workload pairs.

| Diff workload | Candidate median, µs | Reference median, µs | Paired reference/candidate | Candidate wins |
|---|---:|---:|---:|---:|
| Cold vs PR #17 `e84ab46` | 87.550 | 27.020 | 0.31882× | 0/25 |
| Warm vs PR #17 `e84ab46` | 13.608 | 9.194 | 0.66524× | 0/25 |
| Mutable vs same candidate with the allocation-free args patch | 44.916 | 36.438 | 0.82876× | 0/25 |

Cold and warm are distinct workloads, not an isolated subtraction of caching cost. Warm results do not recover PR #17's separate 10.859 µs audit result, nor the local paired PR #17 reference. These checks buy structural and intra-record consistency validation; they do not account for the suite slowdown.

Worker-local synthetic fixture: 25 fresh workers per revision, rotated order after warm-up, eight failures with nested ordinary records per worker. Bootstrap is elapsed from worker creation to its first message wait. Diagnostic wall and worker-thread user+system CPU cover the renderer's failure-description phase; the PR #12 TAP output was buffered in the scratch probe to keep generator suspension outside that phase. The probe verified eight failure results on every sample; it does not assert identical diagnostics across revisions.

| Revision | Bootstrap median, ms | Eight descriptions, wall median ms | Eight descriptions, thread CPU median ms |
|---|---:|---:|---:|
| PR #12 `1c0db0a` | 34.789 | 2.132 | 2.000 |
| PR #16 `633b76b` | 34.390 | 5.266 | 4.978 |
| PR #18 `91f69bb` | 33.671 | 23.171 | 22.927 |
| Round 11 `e8f17fe` | 35.615 | 25.766 | 25.967 |

On this failure-heavy workload, the candidate's diagnostic-thread CPU median exceeds PR #16 by 20.989 ms per eight descriptions and PR #18 by 3.040 ms; bootstrap marginal medians differ by 1.225 and 1.943 ms, respectively. This separates where the synthetic overhead lands, not how much of the real suite's wall-time gap it explains. More representative worker measurements should instrument the actual audited fixture events and separate brand rejection, projection and encoding before attributing that gap or deferring more startup work.

### Final standalone benchmark — Round 11

Single `npm run bench` invocation after the paired suite check. Node 24.24.0, CPUs 0–3. Medians and observed ranges in milliseconds.

| Operation | Median (min–max), ms |
|---|---:|
| eval both suites | 120.971504 (117.287511–139.270315) |
| eval concurrent scripted pair | 110.172468 (105.210636–113.952894) |
| diffRuns | 0.007340 (0.006569–0.012649) |
| store list | 0.083292 (0.075536–0.103574) |
| store get | 0.024735 (0.023160–0.056734) |
| HTTP runs | 0.803377 (0.623375–1.410502) |
| HTTP diff | 0.498956 (0.415567–0.620561) |
| HTTP run | 0.609783 (0.544480–0.939739) |
| HTTP static | 0.348030 (0.281739–0.560442) |
| isolated AST lookup | 0.187690 (0.179722–0.287969) |
| scripted starter syntax check | 0.099953 (0.091311–0.189397) |
| scripted starter fixture test | 2.142117 (1.957793–2.622010) |
| scripted syntax check | 0.091431 (0.080936–0.242848) |
| scripted fixture test | 1.350419 (1.308335–1.526447) |
| scripted syntax check (native reference) | 26.076208 (23.734397–28.771418) |
| scripted fixture test (native reference) | 74.546953 (68.281151–85.050038) |
| workspace create + close | 0.636000 (0.573218–0.800916) |
| host-realm fixture test | 41.008929 (38.929472–54.533882) |
| host-realm fixture test (native reference) | 286.381214 (274.673657–324.303434) |
| fixture translation + V8 compilation | 0.003681 (0.003302–0.004769) |
| patch generation | 0.021671 (0.014657–0.174008) |
| HTTP empty favicon round trip | 0.162380 (0.113937–0.322259) |

Checks: 64 passed on Node 24.24.0 and Node 22.12.0. Typecheck, build, and benchmark exited zero. In addition to the seven Round 10 cases listed above, the reviewer matrix returned `unverified` for emptied read snippet content with nonempty output and a dropped grep snippet with complete output (direct, loaded store, CLI exit 0, HTTP 200). Genuine empty-file and full-grep controls remained `equal`. Both fresh suites stayed 8/8 equal; pass outcomes were 5/8 and 7/8. No visual check was performed.

## Per-hot-spot closure (historical Iteration 4)

These are measured costs and constraints of the retained design, not proofs of physical minima. A 100× result would require **20.455302 ms** for both suites, versus the measured **152.534847 ms**. Shares below use that measured wall time as the denominator. Summed turn time and isolated probe estimates overlap under parallelism; they are not fractions of the measured critical path or guaranteed savings.

| Hot spot | Iteration 4 measured cost | Attempt and result | Remaining constraint / next valid experiment |
| --- | --- | --- | --- |
| Bundled test execution | **254 ms** summed turns; edited cache VM **1.375622 ms**; edited AST resolver cold worker **54.831267 ms** | Kept no-worker-TypeScript path; warm compile cache helped less; fixed-input precomputation was only a probe | Fresh workers still pay startup and native test/report time. Reuse would need demonstrated reset of module, test, and global state. |
| Arbitrary/native test execution | **70.923030 ms** edited cache fixture subprocess probe; this is the opt-out path, not part of the timed scripted suites | Retained permission-limited subprocess | No optimization measured that preserves the original process boundary. |
| Workspace and ordinary reads | **0.753916 ms** create/stage/close (**0.494%** per workspace; **7.908%** if 16 such calls ran serially); **16 ms** summed read-file and **12 ms** grep turns | Measured isolated staging; retained authoritative on-disk workspaces | Not established below 1% in aggregate. Staging overlaps, and the probe is for one representative fixture, not a critical-path measurement. |
| AST lookup and syntax checking | AST lookup **0.831986 ms** isolated (**0.545%** per lookup; **4.364%** extrapolated across eight serial calls); actual summed turns **40 ms** (**26.224%** of suite wall, including I/O/traversal/overlap). Diagnostics: **5 ms** summed; translated compile **0.004049 ms** | Existing in-process diagnostics plus isolated AST lookup measurement; tree reuse was not tested | Not demonstrably negligible, but the measured lookup is not all reusable parse time. Benchmark tree reuse only against repeated identical file bytes, with edit invalidation. |
| Patch generation and comparison | Patch probe **0.023041 ms** (**0.015%** per patch; **0.272%** extrapolated across 18 serial patches); **27 ms** summed edit turns include I/O; recorded comparison **0.004866 ms** | Kept patch engine; representative probe is under 1% even with that extrapolation | Patch-only estimate is not a measurement of staging or edit I/O, nor a universal large-file bound. |
| Store and HTTP | Warm get **0.028273 ms**; full HTTP get **0.557460 ms**; empty loopback **0.197555 ms** (**0.130%** for one request relative to a suite) | Existing caches retained; **0%** HTTP transport in benchmark suite execution (the dual suites call the harness directly) | Empty loopback includes client/server JS and does not isolate TCP; transport is relevant separately for the web API. |

## Round 12 — measure actual bundled workers

The handoff starts from `c8ce439` (Round 11). Commit `25a36f2` adds the agent guide, graph and two map tests without changing execution. Use `npm ci`, then `npm run -s map -- performance` for the relevant files. No API credentials, private fixtures or machine-local scripts are needed. Measurements here used Node 24.16.0 on Darwin 25.6.0 arm64, Apple M5, 10 available logical CPUs. On macOS we used `export TMPDIR="$(realpath "$TMPDIR")"` to match Node permission paths under /private/var.

- **Baseline.** `npm run -s bench` on `25a36f2`, default settings. After one warmup, five samples gave median **88.147 ms** sequential and **66.534 ms** concurrent for the two complete scripted suites. [Full baseline samples](docs/performance/round-12-baseline.json). Ratios against the old Linux baseline in that output are cross-machine context only. For the historical 100× goal the budget is 20.455 ms sequential.
- **Method.** Run `npm run -s bench:workers` for [worker samples](docs/performance/round-12-workers.json). The diagnostic CLI instruments only the certified data URL in its own process. It wraps synchronous reporter functions, uses shared counters outside the record stream, and restores the Worker binding. The production paths have no profiling hooks. Instrumented scripts have extra work and different compilation costs. Use the uninstrumented bench for suite wall time. One warmup and 11 measured sequential pairs used full tasks and real candidate edits. Each pair matched an uninstrumented control on every task and turn field except latency.
- **Results.** Medians in milliseconds. Boot covers construction through the worker's first message wait. Test time starts at request receipt and includes reporting. Each baseline worker saw one failed deep equality assertion. JSON Patch checked two object brands. The resolver used arrays and checked zero. AST policy workers saw no failures.

| Policy and task | Worker wall | Boot | Tests incl. report | Failure rendering | Brand probes | Of which Headers | Message verification | Encoding |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Grep JSON Patch | 54.707 | 28.428 | 24.619 | 17.222 | 13.599 | 12.432 | 1.260 | 0.109 |
| Grep resolver | 41.144 | 28.234 | 11.544 | 3.794 | 0 | 0 | 1.740 | 0.100 |
| AST JSON Patch | 34.633 | 27.421 | 6.233 | 0 | 0 | 0 | 0 | 0 |
| AST resolver | 34.602 | 27.137 | 6.523 | 0 | 0 | 0 | 0 | 0 |

Worker lifetimes overlap. Failure rendering includes projection and encoding. Projection includes the brand and message checks. Do not sum these medians. Resolver parser wait was under 0.3 ms at the median for each policy.

**Decision.** Prioritize fresh VM execution for the two remaining audited fixtures. Repeated worker startup dominates even for successful tasks, and cold Headers initialization dominates the JSON Patch failure. Keep the real clone, TypeScript parser, native strict assertions and brand checks. Require agreement with both the worker reference and native subprocess, including structured records, before adopting a change. Leave model and custom code on the existing subprocess path. The earlier VM attempt failed on cross-realm object and array prototypes.

**Checks.** All 66 tests, build and typecheck passed at handoff with the macOS path workaround. The worker probe also passed strict standalone TypeScript checking. An independent native subprocess run compared equal for all 16 fresh scripted traces.

## Round 13 — fresh VM contexts for the remaining scripted edits

**Decision.** Use the existing fresh-context fixture runner for JSON Patch and the AST import resolver after the existing scripted identity, source and test checks. The resolver keeps the exact prepared expression and the real parent TypeScript parser. The VM copies its list into a local array before running the fixture's own mapping logic. JSON Patch uses native structuredClone and assigns the context's own prototypes to the new plain objects and arrays. Unsupported clone values or parser errors force native retry. No edits to fixture source, expected outputs or saved runs.

**Trade-off.** Each new context shares the host process. This replaces two single-use threads per suite for the reviewed inputs. The VM adapter supports these fixtures only. Native strict assertions still compare prototypes. Generated-message validation accepts an unchanged, pre-captured Object prototype from the test realm, as it already does for arrays. The hidden-state checks and generated message comparison still run. Live provider code, unknown edits and the untouched DAG starter continue to use a subprocess. Keep `AGENTBENCH_FIXTURE_WORKERS=1` for the worker reference. The cold-worker and worker-TypeScript controls still request the relevant worker path. The standalone resolver benchmark now says “AST resolver fixture test” to identify the workload across modes.

**Paired measurements.** Same machine and Node 24.16.0 as Round 12. Run `npm run -s bench:paired` with the default environment. The control selects the former worker paths in this tree using the flag above. It is a same-process execution-mode comparison, not a checkout of the previous revision. Each schedule uses one warmup pair then 25 pairs in alternating order. Timers cover the two complete harness calls. Assertions outside the timer check outcomes, turn 2 divergence, verified differences and every task and turn field except latency against the worker warmup. [Raw pairs](docs/performance/round-13-paired.json).

| Schedule | Workers median ms | VM median ms | Median pair speedup | VM wins |
| --- | ---: | ---: | ---: | ---: |
| Sequential | 84.698 | 29.507 | 2.859× | 25/25 |
| Concurrent | 53.200 | 27.973 | 1.887× | 25/25 |

[Standalone bench](docs/performance/round-13-bench.json) measured 31.601 ms sequential and 29.115 ms concurrent. Both the paired and standalone sequential medians remain above 20.455 ms. Overlapping tool durations cannot be summed into wall time.

**Verification.** Build, typecheck, worker probe and all 68 tests passed on Node 24.16.0 with the canonical temporary directory. Tests now compare structured test evidence for starters, complete fixes and both policies. Adapter tests cover clone identity, cycles, sparse arrays and native retry signals. Node 22.12.0 passed 67/68, including all new parity checks. The oversized syntax diagnostic test also failed on a clean GitHub clone at the unchanged Round 12 commit `281dc45`. On this Mac, a standalone Node 22.12.0 child returned only 8192 bytes of stderr through a pipe for a 60,000-character syntax error, below the harness's 48,000-character cap. Resolve this separately before relying on native syntax replay on that runtime.

## Round 14 — portable native controls

**Problem.** The macOS reference path had two independent problems. A symlink in the default temporary path led to permission failures on import, and Node 22.12.0 could exit with a short syntax diagnostic in a pipe. On the Round 12 control, a 60,000-character malformed source produced 8192 bytes over the pipe and 60,234 bytes in a file. The shorter prefix had no trustworthy truncation marker.

**Decision.** Resolve the workspace path before launching the native checker or test subprocess. The permission grant still covers only the workspace and TypeScript. Collect `--check` output through a private, exclusively created temporary file and stream it through the existing UTF-8 and size checks after exit. Remove the file in a finally block. The native diagnostic path adds temporary disk I/O proportional to the emitted diagnostic and a path lookup. The regular scripted VM route does neither. This change does not alter the reporter pipes used by `node --test`.

**Verification.** On the same Mac, without the TMPDIR workaround, `npm test` on Node 24.16.0 and `npm exec --yes --package=node@22.12.0 -- node --import tsx --test tests/*.test.ts` both passed 69/69. The symlink regression checks real assertion execution, normalized syntax output and file cleanup. The existing oversized and invalid UTF-8 tests also passed. Typecheck, build and the graph check passed.

## Round 15 — lower the cost of checking prototype integrity

**Decision.** For each captured prototype, compare the live key count and fetch each named or symbol descriptor directly. Compare descriptor kind, flags, getter/setter identity and data value using Object.is. This removes intermediate descriptor maps and repeated enumeration of each descriptor's own fields. Keep parent recursion and both checks around user-controlled reads. Reusing an earlier positive verdict could hide a mutation. The new regression exercises changes to flags, symbols, getters, values, same-count key substitutions and prototype ancestry during diagnostic projection.

**Method.** The paired harness now accepts an optional path to another trusted checkout containing the same runner API. With no path it retains the Round 13 worker control. To repeat this comparison from the Round 15 revision, run the following from the repo root after `npm ci`. Use a new directory for the reference.

```sh
git worktree add --detach ../agentbench-before-descriptors 9d5468d
npm ci --prefix ../agentbench-before-descriptors
npm run -s bench:paired -- ../agentbench-before-descriptors
```

The measured reference was a separate GitHub clone at `9d5468d`. Each checkout uses its own runner and dependencies in one Node process. Paired timings exclude imports, comparison and assertions. The same 25 alternating pairs per schedule and non-latency trace checks as Round 13 apply. The generic output calls the two columns reference and candidate.

| Schedule | Round 14 median ms | Round 15 median ms | Median pair speedup | Candidate wins |
| --- | ---: | ---: | ---: | ---: |
| Sequential | 29.971 | 27.040 | 1.112× | 23/25 |
| Concurrent | 28.879 | 25.919 | 1.140× | 24/25 |

[Raw pairs](docs/performance/round-15-paired.json) and [instrumented worker reference](docs/performance/round-15-workers.json) on the Round 12 Mac. The worker reference showed median message verification at 0.552 ms for JSON Patch and 0.519 ms for the resolver. Those diagnostic runs use workers so they cannot explain the default VM wall time directly. Typecheck, build, graph validation, all 70 tests on Node 24.16.0 and all 11 fixture tests on Node 22.12.0 passed.

## Round 16 — defer the TypeScript dependency link

All 16 ordinary scripted attempts now use a parent-side parser or do not need TypeScript during fixture execution. Creating a node_modules directory and a TypeScript symlink for each attempt imposed setup and teardown work even when no native module loader used it.

**Decision.** Keep real workspace files, authoritative reads and cleanup. Defer the dependency link for scripted workspaces until the first worker or native test, sharing its setup promise for later calls. Other workspaces retain eager linking. This moves a potential filesystem error to the first native test for scripted inputs. A regression test runs the resolver, applies an extra edit that disqualifies VM execution and verifies complete output from two subsequent native tests.

**Measurements.** Same Mac and Node 24.16.0. Use the Round 15 worktree recipe with commit `8144d40`. [Raw pairs](docs/performance/round-16-paired.json) show 26.974 → 25.001 ms sequential (1.096× paired) and 25.629 → 22.769 ms concurrent (1.135× paired). Both won 25/25, with identical task and turn evidence except latency. All 12 fixture tests, graph check and typecheck passed.

## Round 17 — one timed invocation per synchronous fixture

**Rejected alternative.** A bounded 32-entry cache of compiled VM scripts keyed by filename and exact source had median paired gains of 1.020× sequential and 1.013× concurrent. It won only 18/25 and 15/25 pairs. [Exploratory samples](docs/performance/round-17-cache-probe.json). Removed the cache to avoid retaining compiled code for a marginal benefit.

**Decision.** For six explicitly listed synchronous fixtures, evaluate the two separately scoped module expressions and run both cases under one VM timeout. This removes three watchdog setups per attempt. Each attempt still has a fresh context. A failure is reported individually and subsequent tests run. Async DAG and limiter tests retain individual awaited calls. A declared async callback or an unexpected return forces native retry, with a rejection handler for an unexpected Promise. The one-second limit is now shared by setup and both synchronous cases, so an unusually slow fixture can fall back sooner. There is no change to the provider path.

**Measurements.** Same host, Node 24.16.0 and Round 15 recipe with reference `3e28683`. [Raw pairs](docs/performance/round-17-paired.json) show 24.595 → 21.530 ms sequential (1.097× paired, 23/25) and 22.153 → 20.432 ms concurrent (1.091× paired, 22/25). The sequential goal remains unmet. All 13 fixture tests and typecheck passed. A separate infinite-loop probe rejected with ERR_SCRIPT_EXECUTION_TIMEOUT. Regression coverage compares individual and batched evidence across repeated runs, including a failed first test, a successful second test and separate module declarations.

## Round 18 — asynchronous workspace I/O and cleanup

**Decision.** Use promisified callback reads and writes for the small workspace files. The VM-only directory normally holds exactly two known files. Unlink them asynchronously and try removing the directory directly. Keep recursive removal for leftovers, failed attempts, and native or worker workspaces. Workspace contents are still read from disk on every tool call. A focused regression covers a missing file, an unexpected nested directory and a repeated close.

**Alternatives.** Promisified I/O alone showed 1.043× sequential and 1.067× concurrent paired medians in an exploratory run. Starting all writes at once instead of preserving staged write order showed 1.036× and 1.048× versus the same reference. That additional change was dropped.

**Measurements.** Round 15 recipe with reference `2a080db` on Node 24.16.0. [Final pairs](docs/performance/round-18-paired.json) show 21.807 → **19.815 ms** sequential (1.098× paired, 23/25) and 20.343 → **18.206 ms** concurrent (1.107× paired, 22/25). Typecheck, graph and cleanup regression passed. The sequential candidate ranged from 17.541 to 41.707 ms, with 18/25 below the historical 20.455 ms budget. A median below that budget on a different machine cannot establish a 100× speedup. Recheck from a clean clone against the original pre-optimization harness on the same host.

## Round 19 — same-machine verification and handoff

The harness under test is `737d8f7` cloned from GitHub with `npm ci`. The Round 19 comparison script adds an explicit mode for the original benchmark. There are no further execution changes. Host details match Round 12, Node 24.16.0 on Darwin arm64, Apple M5, 10 available logical CPUs. These runs time two full eight-task scripted evaluations from the harness API. They exclude app startup, HTTP, storage, the UI and live providers. Times are elapsed milliseconds. Speed is the median of each reference/candidate pair's ratio.

| Reference and schedule | Reference median | Candidate median | Paired speedup | Candidate wins |
| --- | ---: | ---: | ---: | ---: |
| [Round 11](docs/performance/round-19-round11.json) `c8ce439`, sequential | 87.165 | 21.369 | **4.089×** | 25/25 |
| Round 11, concurrent | 61.326 | 21.069 | **2.906×** | 25/25 |
| [Original](docs/performance/round-19-original.json) `2e727bc`, sequential | 1600.124 | 23.200 | **67.344×** | 11/11 |

[Standalone samples](docs/performance/round-19-standalone.json) measured 22.171 ms sequential and 19.824 ms concurrent. The historical Linux baseline embedded in the standalone output is from another host. Its ratios are unsuitable for deciding whether this machine achieved 100×. A 100× reduction from the remeasured original median requires about **16.0 ms** sequential on this host. That goal remains open. The Round 18 result below 20.455 ms did not repeat in the final sequential cohorts.

**Correctness controls.** Each cohort starts with one warmup pair and alternates reference-first and candidate-first order. The modern comparison requires identical task and turn fields except latency, including tokens, costs, patches, outputs, verification reasons and structured test records. It asserts 5/8 and 7/8, eight verified differences and first divergence at turn 2. The original reporter predates structured evidence and emits timing lines. Its comparison checks task IDs, titles, pass flags, turn order, action summaries, tool names and arguments, context, patches, exit codes, test status, non-test output and both TAP result lines. Timing, cost, token estimates and full test diagnostic text are excluded only for this historical comparison. It is expected to be unverified. The original used sequential task scheduling and native processes. Today's audited scripted execution uses different isolation and scheduling. No performance inference about executing arbitrary code follows from these numbers.

### Reproduce from GitHub

Use a full clone of the branch or its merged history with access to the named commits. Run the following in a fresh checkout. The comparison loads code from each reference directory, so use trusted checkouts. On macOS, the original and Round 11 revisions need the canonical temporary path. The current revision runs without the workaround.

```sh
npm ci
npm run -s map -- --check
npm run typecheck
npm run build
npm test
git worktree add --detach ../agentbench-round11 c8ce439
git worktree add --detach ../agentbench-original 2e727bc
npm ci --prefix ../agentbench-round11
npm ci --prefix ../agentbench-original
if [ "$(uname)" = Darwin ]; then export TMPDIR="$(realpath "$TMPDIR")"; fi
npm run -s bench:paired -- ../agentbench-round11
npm run -s bench:paired -- ../agentbench-original --original
npm run -s bench
```

The clean clone passed all **73 tests** on both Node 22.12.0 and 24.16.0, plus graph validation, typecheck and build. The fresh-clone tests used the default temporary path. Neither bundled recording changed. No live provider was called.

**Next experiment.** Measure how much time fresh context creation, pre-execution prototype snapshots, VM invocation and asynchronous file operations contribute to actual suite wall time. Compare serial and concurrent schedules separately. Keep the native parity tests, fresh per-task state and post-edit reads. Compare against `737d8f7` using the Round 15 recipe and retain the original checkout as the long-term control.

## Round 20 — native execution is the only path

**Question.** If two agents are evaluated with this tool, can differences in the results be attributed to the agents? This round audits all work since the original revision `2e727bc` against that standard.

**Finding.** The fast paths kept scores and traces correct but changed recorded latency enough to reverse a conclusion. [Eleven alternating pairs](docs/performance/round-20-native-vs-fast.json) compare `69f38e4` (fast) with native-only execution on Node 24.16.0, Apple M5:

| Mean recorded latency per task, median of 11 | Grep agent | AST agent | AST minus Grep |
| --- | ---: | ---: | ---: |
| Fast paths `69f38e4` | 3.5 ms | 2.4 ms | **−0.75 ms** |
| Native only | 95.6 ms | 131.6 ms | **+36.3 ms** |

The AST agent makes an extra syntax-check call in every task, which costs a process start. The fast path compiled known sources in-process, so the cost vanished. All evidence except latency is identical in every pair. The original revision also shows the AST agent slower.

**Removed.**

| Change | Why it compromised the benchmark |
| --- | --- |
| VM execution of eight named fixtures | Chosen by task ID. New tasks and live models never received it. A substitute for the real runtime |
| Resolver source rewriting, and host TypeScript parsing | Tested different code from the code the agent wrote |
| Prestarted and single-use workers | Moved startup cost outside the recorded turn |
| In-process syntax check for known patches | Skipped the cost of a tool call only for scripted agents |
| Starter syntax-tree cache shared across runs | The second agent to run could reuse work paid for by the first |
| Up to four concurrent tasks, and concurrent suites | Tasks competed for CPU while their latency was recorded |
| Deferred TypeScript link, known-file cleanup | Different setup for scripted and live agents |
| DAG-only stderr path normalization | Keyed to one fixture. Now applies to every task |
| Replay-only evidence in live model history | Grew the prompt with duplicate diagnostics the agent would not normally see |

**Kept.** The task suite, scripted patches and bundled recordings are byte-identical to the original. The comparison engine returns the same metrics, outcomes and first divergence as the original on the bundled recordings in both directions and against itself. Recording, response and asset caches validate file metadata or object identity and only affect replay. Complete syntax diagnostics, three-valued comparison and structured test evidence improve integrity.

**Cost.** Two suites take 1847 ms instead of 23 ms. That is the price of starting real processes, and it is accepted.

**Guard.** A test runs every fixture under its own ID and as an unfamiliar task and requires identical evidence. `bench:paired` now reports recorded agent latency as well as elapsed time. The worker profilers and cross-host baseline files were removed with the code they measured.

## Round 21 — verdicts the code under test cannot forge

**Finding.** The structured reporter introduced during the audit rounds sent its verdict over an unauthenticated pipe in the same process as the agent's code. A module that wrote `true` to file descriptor 4 and exited scored a pass with no tests run, and the trace was marked fully verified. The original TAP parser had an equivalent hole through stdout. Four of five forgeries in the new test passed on Round 20 (`2da0934`). None pass now.

**Change.** The parent sends a random key on a separate pipe. The reporter reads it to the end before any fixture code loads, keeps the original write and serialization functions, and prefixes each record. Unauthenticated records are rejected and make the trace unverified.

**Finding.** The structured reporter also stopped replacing the workspace path in stdout, which the original did. Code that logged its own location produced a different trace in every run. Both streams now use the same replacement, and retain segments so a program that prints the literal placeholder remains distinguishable.

**Measurements.** [Eleven pairs](docs/performance/round-21-authenticated-vs-round-20.json) against Round 20 have identical evidence. Suite time is 1841 ms for both. AST minus Grep recorded latency is +36.3 ms before and +36.6 ms after. All 68 tests pass on Node 24.16.0 and 22.12.0.

### Known limits

These predate the optimization work. Round 22 fixed the first one. Consider them before drawing conclusions about live agents.

- **Tests share a process with the code they test.** Fixed in [Round 22](#round-22--assertions-the-code-under-test-cannot-reach).
- **Live agents see this project's test report, not Node's.** It is deterministic and complete but omits stack traces and source locations. All agents see the same format. It is less representative of normal development.
- **One attempt per task, in a fixed order.** Pass rates have no confidence interval, and latency is not counterbalanced between agents.
- **Eight small synthetic tasks.** The scripted agents apply predetermined and sometimes different patches. Their gap demonstrates the replay UI. It is not evidence about grep or AST retrieval.
- **Paths inside assertion values are not replaced.** They can produce a false difference, never a false match.

## Round 22 — assertions the code under test cannot reach

**Finding.** Code under test could replace `assert.equal` with a no-op and score a pass, because the assertions ran in its process. The extended forgery test reproduces this on Round 21 (`e899062`).

**Change.** The tests and the code now run in two processes connected by one socket. The [stand-in module](src/harness/isolation.ts) forwards calls synchronously in both directions, because tests use return values and callbacks such as `clock` and `job.run` synchronously. Plain data is copied. Functions and class instances are references. The code runs its microtasks and timers only when the test process yields, so the limiter's same-tick race test still tests a race.

The test process treats every message as hostile. It exposes only the callbacks and objects that a test passed, and refuses paths such as `object.constructor.constructor` that would run code beside the assertions. The code's process cannot use `process.kill` or the debugger signal. Without that, it could open a debugger in the harness.

**Checks.** Direct protocol attacks, malformed messages and patched assertions, runners and prototypes all fail. Removing either exposure guard makes the attack test fail. In 31 programs compared with Round 21, 27 gave identical evidence. The others:

| Program | Difference |
| --- | --- |
| Test class extends a class from the code | Fails with an explanation. Previously worked |
| Mocked `Date` in the test | Does not reach the code. Previously worked |
| Failed assertion on a class instance | Same verdict. Its fields are no longer shown |
| Custom error class | Same verdict, one fewer uncertainty reason. Still unverified |

No bundled fixture does any of these. See [writing fixture tests](docs/architecture.md#writing-fixture-tests).

**Measurements.** [Eleven pairs](docs/performance/round-22-isolated-vs-round-21.json) against Round 21 on Node 24.16.0, Apple M5, have identical evidence. The processes start in parallel.

| Median of 11 | Round 21 | Round 22 |
| --- | ---: | ---: |
| Two suites | 1845 ms | 1918 ms |
| Grep agent, per task | 95.0 ms | 99.8 ms |
| AST agent, per task | 131.6 ms | 135.6 ms |
| AST minus Grep | +36.0 ms | +35.6 ms |

All 74 tests pass on Node 24.16.0 and 22.12.0. The suite and bundled recordings are unchanged. No live provider was called.

**Still open.** A pass now means the code returned what the tests expected. It does not mean the repair is general. Agents can read the tests, so they can return the expected answers for those inputs. Detecting that needs hidden tests. The processes also run as the same user and are not a security sandbox. Run model-written code only in a disposable environment.

## Round 23 — hidden tests decide the score

**Finding.** Agents can read the visible tests, so a repair that only returns the expected answers could score a pass. For each of the eight tasks, a test now includes such a repair. All eight pass the visible tests.

**Change.** After an agent's last action, the runner executes [hidden tests](src/tasks/hidden.ts) once against the final source. A task passes only if both sets pass. The hidden tests check behavior that the description or visible tests already specify, with other inputs. They accept all eight complete fixes and reject all eight fitted repairs.

**Keeping them hidden.** They are not part of the task object that prompts, tools and workspaces are built from. A test drives the live provider path with a mocked endpoint and finds no hidden test title in any request or turn. The code under test could previously read its whole workspace. It can now read only its own source and dependencies. Restoring the old permission makes the leak test fail.

**Live prompt.** It now says that further tests with other inputs decide the result. All live agents receive it. Results from earlier prompts are not comparable.

**Comparisons.** Each result records a hash of its hidden tests. If two recordings were scored differently, the comparison sets `mixedScoring` and the replay says so. The bundled recordings are unchanged and have no hidden results.

**Measurements.** [Eleven pairs](docs/performance/round-23-hidden-vs-round-22.json) against Round 22 (`2227cf9`) on Node 24.16.0, Apple M5. Agent evidence is identical and scores remain 5/8 and 7/8.

| Median of 11 | Round 22 | Round 23 |
| --- | ---: | ---: |
| Grep agent, per task | 99.5 ms | 99.0 ms |
| AST agent, per task | 134.0 ms | 134.1 ms |
| AST minus Grep | +34.9 ms | +35.1 ms |
| Two suites | 1900 ms | 3531 ms |

Scoring nearly doubles suite time and is not charged to agents. All 79 tests pass on Node 24.16.0 and 22.12.0. No live provider was called.

**Still open.** The hidden tests are in this repository. If it is public, future models may have trained on them, and an agent with web access could find them. Keep a private set for results you publish. There is still one attempt per task, and eight small tasks are too few to rank similar agents.

## Round 24 — repeated attempts

**Finding.** Model output varies between runs, so one attempt per task cannot separate a better agent from a lucky one.

**Change.** `run --attempts <n>` repeats every task, each time from a fresh workspace. The runner goes through the whole selection once per attempt, which spreads a slow spell over all tasks. Every attempt is recorded. A recording whose attempts do not match the planned number is rejected, because dropped failures would raise the pass rate.

**Metrics.** Attempts are averaged within a task before tasks are averaged, so extra attempts add precision but no weight. Pass@1 keeps its meaning. Total cost is now the cost of one attempt at every task, shown as "Suite cost". Results for single-attempt recordings are unchanged.

**Intervals.** Three approximate 95% methods were simulated with 20,000 trials per case, for one and eight tasks. These figures cover 2 to 10 attempts per task.

| Method | Covers the true rate | Identical agents called different |
| --- | ---: | ---: |
| Wilson on pooled attempts | 91–100% | up to 12.5% |
| Wilson per task, combined | 80–100% | up to 17.4% |
| Exact per task, combined (used) | 91–100% | up to 5.8% |

Coverage of the chosen method dips to 91% when most attempts pass, so it is labelled approximate. A seeded test checks coverage and false changes. Single attempts get no interval.

**Outcomes.** When either side has repeated attempts, a task is improved or regressed only if the interval for the change excludes zero. Otherwise it is `inconclusive`, unless every attempt on both sides passed or every one failed. At five attempts, 0/5 against 4/5 is a change and 2/5 against 4/5 is not. Two or three attempts cannot establish a change on a single task.

**Measurements.** [Eleven pairs](docs/performance/round-24-attempts-vs-round-23.json) against Round 23 (`3ca4e1e`) on Node 24.16.0, Apple M5. Agent evidence is identical. AST minus Grep is +34.6 ms before and +34.3 ms after, and suite time is 3652 ms before and 3622 ms after. All 88 tests pass on Node 24.16.0 and 22.12.0. No live provider was called.

**Still open.** Intervals cover repeats of these eight tasks, not other tasks. Eight comparisons at once will sometimes produce a false change. A provider error ends a live run without saving it, which becomes more likely with more attempts. Recording such errors needs a decision on whether they count against the agent.

## Round 25 — benchmarks for local models

**Goal.** Rank any number of locally finetuned models on a chosen use case, at a difficulty that suits them, and tell a smaller model that does as well from one that is worse.

**Change.** `bench` runs models from any OpenAI-compatible server on file finding, file sorting, writing, image reading or coding, each with three difficulty levels. Challenges come from a seed or from your own JSON file and folders. `rank` and the Leaderboard tab compare any number of runs. The existing `run` path and its fixtures are unchanged.

**Same test for every model.** A benchmark key hashes the challenges, instructions and grading. Runs with different keys are not ranked together. Models run one after another, and a warm-up request keeps loading time out of the results. Grading data is never sent to a model.

**Whose failure.** Malformed replies, a full context and replies over the time limit count against the model. An unreachable server, or one that rejects the first request (for example, images sent to a text model), stops the run instead. No results are saved for that model.

**Verdicts.** An exact paired sign-flip test compares each model with the first and is corrected for every pair, because the first is chosen after seeing the results. A seeded test with 50 challenges requires that two or eight equally good models are called different in at most 7% of trials, and that a 40-point gap is found in more than 90%.

**Real model.** `qwen2.5-coder-14b` in LM Studio completed file finding, sorting, writing and coding. Its failures changed two things: the search tool now says that it matches plain text in file contents, and the file task now asks for the path as listed, after the model invented a parent folder. Image challenges were tested only with a simulated model, because the local one is text-only. These runs were too small to judge the model.

**Measurements.** [Eleven pairs](docs/performance/round-25-benchmarks-vs-round-24.json) against Round 24 (`36ff294`) on Node 24.16.0, Apple M5. Agent evidence is identical. AST minus Grep is +18.1 ms before and +18.0 ms after, and suite time is 1922 ms before and 1912 ms after. All 100 tests pass on Node 24.16.0 and 22.12.0. An earlier run alongside the local model had three test timeouts, which disappeared on an idle machine.

**Still open.** Writing rules measure instruction following, not quality. Generated images and documents are simple. Coding has only 3 to 5 tasks per level, too few to separate similar models. The time limit for a reply is not part of the key, so use the same one for every model. A run that stops early must be started again.

## Round 26 — twenty coding tasks per level

**Goal.** Give each coding level enough tasks to be useful. Round 25 had four easy, five medium and three hard.

**Change.** Each level now has 20 tasks, 48 of them new. Easy tasks have one mistake in a short function, medium tasks have several cases that interact, and hard tasks need a different algorithm or careful state. `bench --type coding` runs all 20 unless `--count` is lower.

**Checked by running.** Each of the 52 repairs written for `bench` carries a full solution and a shortcut, which is a tempting fix that passes the visible tests. Tests run all of them: the broken module must fail both test sets, the solution must pass both, and the shortcut must pass the visible tests and fail the hidden ones. This caught a wrong expected value in a maze task. The eight original suite tasks are unchanged.

**Code without JSON.** `qwen2.5-coder-14b` lost a medium task by sending nine edits in a row that were not valid JSON, because regular expressions such as `\d` need double escaping there. That measured escaping, not coding. Models now send the complete file as a code block. A backslash that JSON does not allow is read as a plain backslash, and errors name the first problem instead of the last.

**Not comparable with Round 25.** The reply rules are now part of the benchmark key for tasks that use tools. Older coding, file finding and file sorting runs are ranked separately from new ones. Writing and image runs are unaffected.

**Still open.** The levels are set by design, not measured. Calibration with the local model was stopped after three tasks because of the JSON problem, and the second attempt failed because the computer was asleep. Twenty tasks show large gaps only. The tasks are public in this repository, so a model trained on them would score too well.

**Tests.** Each of the 104 tests passed on Node 24.16.0 and 22.12.0, but neither version has had a clean full run. The computer kept going to sleep, and every full run had tests that timed out (four on Node 22.12.0). Each one passed when rerun while it was awake. No paired timing was done, because the eight suite tasks and their harness did not change.
