# Conventions: core, state, events and data

The core's rules for workspace scoping, the event log, lifecycles, sources, settings, migrations and releases. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/` that touches them; the other areas are `conventions-core-*.md`.

- **[R:core.workspace-scoped]** MUST: every table of the core's own schemas (`core`, `events`, and the sources' `src_*`)
  carries `workspace_id uuid not null references core.workspaces`, and foreign keys between them include it. A module's
  own schema (`mod_<name>`) carries none: an install is one workspace, and the hosted team version runs one install per
  workspace (ADR 0026). Kernel queries run as the non-bypass role `aidenhq_app` (the app
  store); only migrations and test fixtures use the login role (the owner store). Enforced by: `core/test/flows/schema.test.ts`.
- **[R:core.functional-core]** MUST: every branching lifecycle is a pure reducer in its module's `decide.ts`; the module's shell
  loads state, calls the reducer and applies the result. A `decide*.ts` file and `core/src/kinds/` import only `zod`, the
  kinds entry, the SDK's contract files (`core/sdk/src/source.ts`, `module.ts`, `manifest.ts`) and their own module's `decide*.ts`. Enforced by: `.dependency-cruiser.mjs` (`pure-core`).
- **[R:core.state-in-sql]** MUST: stored invariants are SQL constraints (checks, unique and partial unique indexes, foreign
  keys), not code checks before a write. A transition is one conditional `UPDATE` whose `WHERE` is its guard; zero rows
  means it lost and returns a `Refusal`.
- **[R:core.event-positions]** MUST: an event's position comes from its workspace's `events.heads` row, locked in the append
  transaction, never from a sequence: positions follow commit order, a duplicate `(source, source_id)` takes none (its receipt in
  `events.keys`, the only dedupe, outlives the log: 30 days), and
  pruning raises `pruned_through` but never lowers the head. Readers checkpoint a position and treat `gap` as missed
  events. Enforced by: `core/test/flows/events.test.ts`.
- **[R:core.step-contract]** MUST: every side effect inside an attempt (model, tool, clock, randomness, network, a local
  write) runs inside a journaled step of `core/src/engine`'s `StepCtx`, the only code that imports the engine. A
  completed step returns its stored result; a model's output is journaled before any tool runs; every run envelope
  carries a contract number, and a run the code does not speak is replaced, never dropped. Enforced by:
  `core/test/flows/engine.test.ts`.
- **[R:core.pending-work]** MUST: pending work is one row per agent and task. It records only independent new input (a
  comment, an event, an assignment, a child's need); owner replies, decisions, deliveries and timers are suspensions of
  the attempt that asked. An attempt acks exactly the snapshot it read, so input that arrives during a run is the next
  work item. A module's news whose subject (module, body, authority, tools) matches news still unclaimed on the row merges
  into it; once a run claims it, later news is owed again. Enforced by: `core/test/flows/work.test.ts`, `core/test/flows/attempt.test.ts`.
- **[R:core.transitions]** MUST: every lifecycle move is a row of the transition table, applied under the task lock as
  a conditional update on run, fence, state and current assignee; a move that loses changes nothing else. Authority is
  rechecked at entry, before every local write and at finish, never frozen at admission. Enforced by:
  `core/test/flows/attempt.test.ts`.
- **[R:core.retry-rules]** MUST: a step that can rerun states its rule: a local write claims its effect key
  (`effectKey(work item, step)`) in the transaction that makes the change, and an external write goes through the write
  record. Effect keys and wait names come from the work item, never the run, so retries and contract successors find
  the first result.
- **[R:core.page-transaction]** MUST: a source page's `src_*` rows, change log, events, module state and cursor commit in one
  transaction (a page over 50 items in chunks, the cursor with the last), and page transactions serialize per workspace before
  opening a pooled connection so waiting pages never park the pool on the head lock. A page that can write a row or an event takes the workspace's
  `events.heads` lock first, so warehouse `seq` and event positions follow commit order, and so does any scope transition that appends an event;
  a page that can write neither (an empty live poll) leaves the head alone; a vendor call never runs inside a transaction, and a page from a superseded pass writes nothing. Enforced by:
  `core/test/flows/sources-commit.test.ts`.
- **[R:core.history-silent]** MUST: an item older than its scope's `live_since` (its account's, when pushed) is written as
  baseline with no change row and no event, and a resync walk is silent whatever its items' times; the live cursor is
  taken before any history page is read. Enforced by: `core/test/flows/sources-commit.test.ts`,
  `core/test/flows/sources-pass.test.ts` (and `sources-pass-2` to `-4`).
- **[R:core.one-live-consumer]** MUST: each source account has one live consumer, owned by its module, and nothing reads it
  while its `source_accounts.live` flag is false; reconcile never writes that flag. A pushed envelope is acknowledged
  only after its page commits. Enforced by: `core/test/flows/sources-pass.test.ts` (and `sources-pass-2` to `-4`), `core/test/flows/sources-push.test.ts`.
- **[R:core.routed-before-delivered]** MUST: subscribers read only up to the router's position: no router row means nothing is
  delivered. Owner fields (`from_owner`, `to_agent`, `entry`) count only from a connection that attests, and readers never
  see them otherwise; a summoned conversation's lines reach its task, never triage, until a host-marked release hands
  them back once. A source's events reach module code only through the module that owns the connection or its `calls.as`
  agent's designated read grant. A module subscriber's effects act with the authority of the logged event they name,
  never their own; a `reply` speaks as the owner only for an attested owner's event. Enforced by:
  `core/test/flows/summon.test.ts`, `core/test/flows/subscribe.test.ts`.
- **[R:core.settings-revisions]** MUST: a setting, agent field, grant, schedule or module switch changes only through
  `settings` (`save`, `undo`, the owner's save, a module writer tool's or its own subscriber's `settings.save`, and the `core.change_settings`,
  `core.change_authority` and `core.record_decision` tools for agents). Every save locks each subject's counter in sorted
  order and checks its base before its first write; undo is a new revision, and undoing a change to an inherited value
  makes it inherit again. Defaults are never stored, and the loader writes manifest values only through `seedDefault`.
  An agent's change names the revision it read (`base`): a stale one is refused at intent, before the reviewer reads it, naming each
  stale subject's current revision and value (or that it already holds what was asked), and a save that loses a race during review
  fails the write with the same words. An agent's change is rated from the effective change read under those locks, the rating is bound into the write's
  digest and rechecked at execute; no agent tool refuses a request for its sender, except `record_decision`, which records only the owner's own words from a message in the run's input. Reads that gate money or authority (spend limits, autonomy) read the row in their own
  transaction, never the in-memory view. Enforced by: `core/test/flows/settings-revisions.test.ts`,
  `core/test/flows/settings-authority.test.ts` (and `settings-authority-2`), `core/test/flows/settings-live.test.ts`, `core/test/flows/autonomy.test.ts`.
- **[R:core.owner-granted]** MUST: a write skips both the review and the autonomy hold only as a tool its official module lists in
  `tools.owner_granted`, on a grant the owner saved directly, in a live run with the owner's authority and no request policy. The
  rule is `check`'s alone (`src/policy/decide.ts`), read live at intent, claim and resume; no other path reads the list as leave to
  act. Enforced by: `core/test/flows/owner-grants.test.ts`, `core/sdk/test/manifest.test.ts`.
- **[R:core.migration-order]** MUST: the migrator applies every unapplied migration in file-name order, even one that sorts below the
  newest applied (lanes merge in parallel), and refuses one whose applied file was edited unless `<file>.accepted` lists the
  current file's sha first and the applied ledger sha after it. New migrations are  files in `core/migrations/` named
  `YYYYMMDDHHMM_name.sql` (UTC, when you create the file), so two lanes never take the same name;
  the one `NNNN_baseline.sql`, the squash of a stop's files (ADR 0031, ADR 0042), sorts first. A migration that needs
  another of yours takes a later minute than it. The ledger is keyed by file name. Enforced by:
  `core/test/flows/store.test.ts`, `core/test/flows/migrations.test.ts`, `core/test/updater/ledger.test.ts`.
- **[R:core.migrations-forward]** MUST: migrations are forward-only and expand then contract. A release adds what the new code
  needs and keeps reading the old shape; dropping or rewriting a column, table or value lands only in a later release, after
  a release that no longer reads it. The one exception is a source table's key, which cannot be widened beside the old one
  (the source loader refuses a changed key): its migration rewrites it before the new declaration loads, guarded with
  `to_regclass` and run per `core.source_schemas` row, so a release before it cannot write that table again
  (`202612101930_google_docs_account.sql`, `src_docs.doc` by account). No migration edits or deletes an applied file. A squash into a baseline lands only in
  a required stop release ([R:core.release-stops]), so every host runs the squashed files before it.
- **[R:core.release-stops]** MUST: a required stop is a core release that a promoted release names as `min_from`. Every release the
  stable channel (the distro's `stable.json`) lists, its `newest` and each stop, keeps its GitHub release, assets and
  images; a stop keeps them forever. No prune, retention job or registry policy may delete them. Other cuts may be pruned.
