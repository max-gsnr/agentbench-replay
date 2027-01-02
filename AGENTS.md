# AgentBench Replay

From the repository root, use Node 22.12+ and `npm ci` if dependencies are missing.
Start with the [architecture and graph guide](docs/architecture.md) or query one neighborhood directly.

```sh
npm run -s map                             # list concepts
npm run -s map -- verification             # implementation, related tests and neighbors
npm run -s map -- runEval                  # definition and importing modules
npm run -s map -- --path replay verification
npm run -s map -- --json                   # graph for programmatic use
```

The map reads the current checkout. If dependencies are unavailable, read
[docs/ontology.json](docs/ontology.json) directly. Update its concept links, symbol references
and unique test title prefixes when changing these relationships. Check with `npm run -s map -- --check`.

## Priorities

This is a measurement tool. If two agents are compared with it, the differences must be attributable to the agents. In order:

1. Accuracy and integrity
2. Representative of real work
3. Fair across agents and tasks
4. Reproducible and isolated
5. Extensible
6. Fast

Accept a performance change only if it preserves everything above it. Native execution in subprocesses is the only execution path, and the tests never share a process with the code they test. Hidden tests decide the score and must never reach an agent or the code under test. Do not add code that recognizes a fixture, substitutes another runtime, or runs tasks concurrently while recording latency. The 100x target in older log rounds was an experiment, not a goal.

Check harness changes with `npm run -s bench:paired -- <checkout>`. Evidence must match and `medianAgentLatencyPerTaskMs` must tell the same story about the agents. Append each decision to the [log](PERF_DECISION_LOG.md) and keep raw samples in `docs/performance/`.

## Working conventions

- Use `npm test` and `npm run build` for full verification. For focused tests use e.g. `node --import tsx --test tests/harness.test.ts`.
- Native tests resolve symlinked temporary roots before granting access to the workspace. Keep permission grants limited to the workspace and TypeScript.
- Preserve the two checked-in recordings when experimenting. `npm run generate-runs` overwrites both. Use a fresh output path or in-memory `runScriptedPair()` for comparisons.
- Attempts at a task share its ID in `EvalRun.tasks`. Group them with `groupAttempts`, never drop a failed or interrupted attempt, and do not claim a change that `compareOutcomes` calls inconclusive.
- Check both pass outcomes and trace completeness. A known divergence can coexist with an unverified comparison.
- Keep provider execution opt-in and CLI-only.
- Benchmark challenges must stay deterministic by seed, have one verifiable answer, and never expose `expect` to a model. A change to generation, instructions or grading gives a new benchmark key, so old runs no longer rank with new ones.
