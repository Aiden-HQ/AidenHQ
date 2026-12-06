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
- **[R:core.step-contract]** Every side effect inside an attempt (model, tool, clock, randomness, network, a local
  write) runs inside a journaled step of `core/src/engine`'s `StepCtx`, the only code that imports the engine. A
  completed step returns its stored result; a model's output is journaled before any tool runs; every run envelope
  carries a contract number, and a run the code does not speak is replaced, never dropped. Enforced by:
  `core/test/flows/engine.test.ts`.
- **[R:core.pending-work]** Pending work is one row per agent and task. It records only independent new input (a
  comment, an event, an assignment, a child's need); owner replies, decisions, deliveries and timers are suspensions of
  the attempt that asked. An attempt acks exactly the snapshot it read, so input that arrives during a run is the next
  work item. Enforced by: `core/test/flows/work.test.ts`, `core/test/flows/attempt.test.ts`.
- **[R:core.transitions]** Every lifecycle move is a row of the phase-1 transition table, applied under the task lock as
  a conditional update on run, fence, state and current assignee; a move that loses changes nothing else. Authority is
  rechecked at entry, before every local write and at finish, never frozen at admission. Enforced by:
  `core/test/flows/attempt.test.ts`.
- **[R:core.retry-rules]** A step that can rerun states its rule: a local write claims its effect key
  (`effectKey(work item, step)`) in the transaction that makes the change, and an external write goes through the write
  record. Effect keys and wait names come from the work item, never the run, so retries and contract successors find
  the first result.
- **[R:core.side-by-side]** New-core module files live only under `core/modules/<m>/` (`manifest.yaml`, `src/`, `test/`),
  never under `modules/`, and a port never edits a file the old core reads, so `main` stays releasable until phase 9
  deletes the legacy part; new-core code imports nothing outside `core/` (a helper it needs is copied in with its tests).
  See the rebuild roadmap, "Where the code lives". Enforced by: `scripts/test/legacy-unaffected.test.ts`,
  `.dependency-cruiser.mjs` (`core-standalone`).
