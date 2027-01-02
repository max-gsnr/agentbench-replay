# AgentBench Replay

A local-first evaluation harness for coding agents. Compare two runs against the same bug-fix tasks, then replay their retrieved code, edits, and test output turn by turn.

## Quickstart

With Node.js 22.12+ and npm, from the repository root:

```sh
npm install
npm run serve
```

Open **http://127.0.0.1:4173**. The checked-in recordings are executions of two **scripted** local agents, not transcripts from a model. Suite Overview compares the shared tasks; open any row to scrub its synchronized trace. Use **← / →** to step, or **Jump to Divergence** to find the first meaningful tool-level difference. Choose Run A or Run B next to **Live Re-run** to replay that recording's scripted config and task selection. Use **Refresh** to load recordings added by the CLI without leaving the trace.

The default comparison is **5/8 → 7/8**: three improvements, one regression, and four tasks that both passed. No task failed both in that pairing; select **Baseline · Grep** on both sides to see the **Both Failed** view. Each task gets one attempt per run. Local token counts are approximate, and costs use a fixed illustrative rate ($1.50 per million tokens), not provider billing. Latencies measure execution and will vary between machines.

## CLI

```sh
npm run cli -- list-tasks
npm run cli -- run --config ast-lsp-v2 --task async-dag-scheduler
npm run cli -- run --config baseline-grep-v1 --out runs/my-baseline.json
npm run cli -- diff runs/my-baseline.json runs/ast-lsp-v2.json
npm run generate-runs
```

Skip `--task` to run all eight tasks. Without `--out`, the CLI saves the trace to `runs/` under a new ID. Use a lowercase alphanumeric/hyphen JSON filename in `runs/` to make a custom recording visible in the UI. Existing recordings are protected unless you also pass `--force`. The `generate-runs` script intentionally replaces the two bundled recordings.

Task comparison is separate from test outcome. It is `equal`, `different`, or `unverified`. An unverified task may have known differences (`firstDivergence`), but one or more turns could not be fully compared (`firstUnverified`). Older test recordings without completeness metadata are unverified; rerun them for a verified comparison.

An optional OpenAI-compatible Chat Completions adapter uses `OPENAI_API_KEY`, `OPENAI_MODEL` (default `gpt-4.1-mini`), and `OPENAI_BASE_URL` (default `https://api.openai.com/v1/`). For example:

```sh
npm run cli -- run --config openai-compatible --task lru-ttl-cache --trust-provider-code
```

Live model runs send fixture context, outputs, and proposed changes to the configured endpoint. The CLI flag explicitly authorizes executing model-written code. Only use it with a trusted provider in an isolated environment, such as a disposable VM with no sensitive files. Temporary directories and Node's permission limits are not a security sandbox. The web endpoint only accepts the two bundled scripted agents.

## Performance check

Run `npm run bench` after installing dependencies. It times both scripted suites sequentially and as an independent concurrent pair, exercises the store and a temporary loopback HTTP server, and prints per-sample timings, medians, and ratios against the recorded historical baseline where applicable. No API key or prebuilt web app is needed. See [the performance decision log](PERF_DECISION_LOG.md) for the methodology, measured limits, and trade-offs.

Use `npm run bench:paired` for alternating worker versus VM suite measurements with trace checks, or `npm run bench:workers` for instrumented worker phases. Set `AGENTBENCH_FIXTURE_WORKERS=1` to run JSON Patch and the AST resolver in their former single-use workers. Set `AGENTBENCH_SUBPROCESS_TESTS=1` for native fixture execution.

The [same-machine benchmark and handoff](PERF_DECISION_LOG.md#round-19--same-machine-verification-and-handoff) includes the raw samples and commands for comparing this checkout with earlier revisions.

## Architecture

See the [architecture walkthrough and code map](docs/architecture.md) for the execution flow and searchable ontology. After installing dependencies, run `npm run -s map` to list concepts or `npm run -s map -- comparison` to find the relevant source, tests and connected concepts.

- `src/tasks/`: synthetic starter files and unchanged Node test fixtures; the scripted policies carry predetermined candidate patches.
- `src/harness/`: fresh temporary workspace per task; grep and TypeScript AST retrieval, Node syntax diagnostics, unified diffs, and fixture tests run in a VM, worker or Node subprocess. Traces are saved as JSON. The comparison engine aligns shared tasks by ID and turns by array position.
- `src/server/` and `web/`: local HTTP API with a React/Vite interface; the server binds to loopback by default.
- `tests/`: fixture, tool, replay, comparison, and HTTP integration tests. Run `npm test` and `npm run build` locally.

For screenshots, start the server and open Suite Overview, then choose **JSON Patch moves replace array items** and seek to its edit turn in Time-Travel Diff.
