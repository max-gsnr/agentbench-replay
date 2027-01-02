# AgentBench Replay

A local-first benchmark for your own models. Choose a use case (finding files, sorting files, writing, reading images or coding) and a difficulty, rank any number of models on identical challenges, then replay any two of them turn by turn.

## Quickstart

With Node.js 22.12+ and npm, from the repository root:

```sh
npm install
npm run serve
```

Open **http://127.0.0.1:4173**. The checked-in recordings are executions of two **scripted** local agents, not transcripts from a model. Suite Overview compares the shared tasks; open any row to scrub its synchronized trace. Use **← / →** to step, or **Jump to Divergence** to find the first meaningful tool-level difference. Choose Run A or Run B next to **Live Re-run** to replay that recording's scripted config and task selection. Use **Refresh** to load recordings added by the CLI without leaving the trace.

The default comparison is **5/8 → 7/8**: three improvements, one regression, and four tasks that both passed. No task failed both in that pairing; select **Baseline · Grep** on both sides to see the **Both Failed** view. New runs are also scored by hidden tests that the agent never sees, and a task passes only if both sets pass. The bundled recordings predate them. Each task gets one attempt unless you pass `--attempts`. Local token counts are approximate, and costs use a fixed illustrative rate ($1.50 per million tokens), not provider billing. Latencies measure execution and will vary between machines.

## Benchmark your own models

Start your model server (LM Studio, Ollama or any other OpenAI-compatible server), then:

```sh
npm run cli -- bench --type find-file --difficulty easy --count 50 --model my-finetune --model base-model
```

This ranks the models and says which gaps are larger than chance. The **Leaderboard** tab shows every run of the same benchmark. You can also [write your own challenges](docs/benchmarks.md#writing-your-own-challenges) from your real files. See the [benchmark guide](docs/benchmarks.md) for use cases, difficulty levels, options and limits.

## CLI

```sh
npm run cli -- list-tasks
npm run cli -- run --config ast-lsp-v2 --task async-dag-scheduler
npm run cli -- run --config baseline-grep-v1 --out runs/my-baseline.json
npm run cli -- run --config ast-lsp-v2 --attempts 5
npm run cli -- diff runs/my-baseline.json runs/ast-lsp-v2.json
npm run generate-runs
```

Skip `--task` to run all eight tasks. Without `--out`, the CLI saves the trace to `runs/` under a new ID. Use a lowercase alphanumeric/hyphen JSON filename in `runs/` to make a custom recording visible in the UI. Existing recordings are protected unless you also pass `--force`. The `generate-runs` script intentionally replaces the two bundled recordings.

Model results vary, so one attempt per task is weak evidence. `--attempts <n>` (up to 100) repeats every task and reports the pass rate with an approximate 95% interval. Comparing two repeated runs calls a task improved or regressed only if the change exceeds chance; otherwise it is `inconclusive`. Intervals describe repeats of these tasks, not performance on other tasks. Live runs cost that many times more, and a provider error ends the run without saving it. See [reading repeated attempts](docs/architecture.md#reading-repeated-attempts).

If a repair passes the visible tests but fails the hidden ones, `run` names the task. Comparing recordings scored by different tests sets `mixedScoring`, because their outcomes are not directly comparable.

Task comparison is separate from test outcome. It is `equal`, `different`, or `unverified`. An unverified task may have known differences (`firstDivergence`), but one or more turns could not be fully compared (`firstUnverified`). Older test recordings without completeness metadata are unverified; rerun them for a verified comparison.

An optional OpenAI-compatible Chat Completions adapter uses `OPENAI_API_KEY`, `OPENAI_MODEL` (default `gpt-4.1-mini`), and `OPENAI_BASE_URL` (default `https://api.openai.com/v1/`). For example:

```sh
npm run cli -- run --config openai-compatible --task lru-ttl-cache --trust-provider-code
```

Live model runs send fixture context, outputs, and proposed changes to the configured endpoint. The CLI flag explicitly authorizes executing model-written code. Only use it with a trusted provider in an isolated environment, such as a disposable VM with no sensitive files. Temporary directories and Node's permission limits are not a security sandbox. The web endpoint only accepts the two bundled scripted agents.

## Performance check

Credible measurements come first. Every agent and task runs through the same native path, one task at a time, and harness speed is secondary. [Round 20](PERF_DECISION_LOG.md#round-20--native-execution-is-the-only-path) explains why earlier fast paths were removed.

Run `npm run bench` after installing dependencies. It times both scripted suites, individual tools, the store and a temporary loopback HTTP server, and prints per-sample timings and medians. No API key or prebuilt web app is needed.

Use `npm run bench:paired -- <checkout>` to compare against another trusted checkout with dependencies installed. It requires identical evidence and reports both elapsed time and the latency recorded for each agent. Reject a harness change that alters the comparison between agents, however fast it is.

## Architecture

See the [architecture walkthrough and code map](docs/architecture.md) for the execution flow and searchable ontology. After installing dependencies, run `npm run -s map` to list concepts or `npm run -s map -- comparison` to find the relevant source, tests and connected concepts.

- `src/tasks/`: synthetic starter files and unchanged Node test fixtures, plus hidden tests used only for scoring; the scripted policies carry predetermined candidate patches.
- `src/harness/`: fresh temporary workspace per task; grep and TypeScript AST retrieval, Node syntax diagnostics, unified diffs, and fixture tests run in Node subprocesses. The code under test has its own process, separate from the assertions. Traces are saved as JSON. The comparison engine aligns shared tasks by ID and turns by array position.
- `src/bench/`: challenge generators, grading, the model client and custom tasks. File challenges run in memory and never touch real files.
- `src/server/` and `web/`: local HTTP API with a React/Vite interface; the server binds to loopback by default.
- `tests/`: fixture, tool, replay, comparison, and HTTP integration tests. Run `npm test` and `npm run build` locally.

For screenshots, start the server and open Suite Overview, then choose **JSON Patch moves replace array items** and seek to its edit turn in Time-Travel Diff.
