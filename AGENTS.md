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

## Continuing performance work

Read the [latest measurements and reproduction commands](PERF_DECISION_LOG.md#round-19--same-machine-verification-and-handoff). The current execution reference is `737d8f7`. Keep the original `2e727bc` as a separate long-term control. Measure one change at a time, append the decision and checks to the log, and retain raw samples in `docs/performance/`. The paired benchmark accepts a path to another trusted checkout with dependencies installed.

## Working conventions

- Use `npm test` and `npm run build` for full verification. For focused tests use e.g. `node --import tsx --test tests/harness.test.ts`.
- Native tests resolve symlinked temporary roots before granting access to the workspace. Keep permission grants limited to the workspace and TypeScript.
- Preserve the two checked-in recordings when experimenting. `npm run generate-runs` overwrites both. Use a fresh output path or in-memory `runScriptedPair()` for comparisons.
- Check both pass outcomes and trace completeness. A known divergence can coexist with an unverified comparison.
- Keep provider execution opt-in and CLI-only. VM and worker shortcuts are for audited fixtures. Read the [performance log](PERF_DECISION_LOG.md) before changing them.
