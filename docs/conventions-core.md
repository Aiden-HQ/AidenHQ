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
- **[R:core.policy-one-check]** Every tool call goes through `policy.authorize`, the only caller of `check`, inside the
  transaction that acts on it: fence and assignment, then the grant, then owner authority, then spend, all read fresh from
  the attempt, task, agent, grant, tool and spend rows. A write rechecks at its intent and again at its claim. Every model
  call reserves spend against the install-wide limit before it runs (`ModelStep`). Enforced by: `core/test/flows/policy.test.ts`.
- **[R:core.authority-from-sender]** Authority follows the verified sender (`authorityOf`): the owner's own session, or a
  connector that attests the owner; an agent carries the authority of the attempt that acted. An attempt runs with the
  lowest authority among its inputs, a reply only lowers it, and the stored attempt row is never raised by its caller. Enforced by: `core/test/flows/policy.test.ts`.
- **[R:core.destructive-only-review]** Only a destructive tool goes to review; reversible writes run with no review and no
  decision. An escalation opens a decision bound to the write's digest with a deadline, and only the owner (a session or a
  paired device) decides it. Enforced by: `core/test/flows/writes.test.ts`.
- **[R:core.signed-writes]** A tool that declares `signs` gets the agent's signature appended in code to that field before
  the digest is taken, so review, the owner's decision and the vendor see the same text; empty text is refused. Enforced by: `core/test/flows/writes.test.ts`.
- **[R:core.delivery-unknown]** A write is an intent row under its effect key, then one claim to `sending`, then the vendor
  call. A process that dies after the claim leaves the write `unknown` unless the executor's `status` proves the outcome;
  nothing re-sends, and only the owner resolves `unknown`. Sending again is a new write. Enforced by: `core/test/restart/gate.test.ts`.
