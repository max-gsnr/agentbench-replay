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

## Working conventions

- Use `npm test` and `npm run build` for full verification. For focused tests use e.g. `node --import tsx --test tests/harness.test.ts`.
- On macOS, if native fixture tests fail with `ERR_ACCESS_DENIED` for a path under `/private/var`, use `TMPDIR="$(realpath "$TMPDIR")" npm test` to resolve the temporary directory symlink.
- Preserve the two checked-in recordings when experimenting. `npm run generate-runs` overwrites both. Use a fresh output path or in-memory `runScriptedPair()` for comparisons.
- Check both pass outcomes and trace completeness. A known divergence can coexist with an unverified comparison.
- Keep provider execution opt-in and CLI-only. VM and worker shortcuts are for audited fixtures. Read the [performance log](PERF_DECISION_LOG.md) before changing them.
