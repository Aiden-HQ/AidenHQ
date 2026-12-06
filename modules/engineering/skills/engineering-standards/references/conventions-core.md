# Conventions: core

How the rebuilt core (`core/`) is written. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/`.

- **[R:core.workspace-scoped]** Every tenant-owned table carries `workspace_id uuid not null references core.workspaces`,
  and foreign keys between tenant tables include it. Kernel queries run as the non-bypass role `aidenhq_app` (the app
  store); only migrations and test fixtures use the login role (the owner store). Enforced by: `core/test/flows/schema.test.ts`.
- **[R:core.functional-core]** Every branching lifecycle is a pure reducer in its module's `decide.ts`; the module's shell
  loads state, calls the reducer and applies the result. A `decide*.ts` file and `core/src/kinds/` import only `zod`, the
  kinds entry and their own module's `decide*.ts`. Enforced by: `.dependency-cruiser.mjs` (`pure-core`).
- **[R:core.state-in-sql]** Stored invariants are SQL constraints (checks, unique and partial unique indexes, foreign
  keys), not code checks before a write. A transition is one conditional `UPDATE` whose `WHERE` is its guard; zero rows
  means it lost and returns a `Refusal`.
- **[R:core.event-positions]** An event's position comes from its workspace's `events.heads` row, locked in the append
  transaction, never from a sequence: positions follow commit order, a duplicate `(source, source_id)` takes none, and
  pruning raises `pruned_through` but never lowers the head. Readers checkpoint a position and treat `gap` as missed
  events. Enforced by: `core/test/flows/events.test.ts`.
