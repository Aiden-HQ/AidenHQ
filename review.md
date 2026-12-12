Core typechecking passed, but the patch fails both the module-boundary and dead-export checks.

Full review comments:

- [P1] Import tool-row helpers through the public entry — /private/tmp/claude-501/lanes/wt-9.19-a/core/src/settings/executor.ts:2-2
  `bun run boundaries` rejects the direct imports of `tool-rows/upsert.ts` in this file and in `runtime/fleet-ops.ts` and `runtime/source-replay.ts`. Import from `tool-rows/index.ts` in all three places; it already re-exports both symbols, and [R:code.module-entries](docs/conventions-code.md#L27-L28) applies to type-only imports too.

- [P1] Remove the unmarked test-only installer export — /private/tmp/claude-501/lanes/wt-9.19-a/core/src/settings/index.ts:18-18
  Startup now uses `coreToolRows()` and `upsertToolRows()` directly, leaving `declared-modules.test.ts` as the only caller of `installCoreTools`. The dead-export lint fails because tests do not count as consumers under [R:code.tests-through-entries](docs/conventions-code.md#L36). Have the test use the same public APIs as startup and remove the wrapper, or mark the export as a test seam with a reason.