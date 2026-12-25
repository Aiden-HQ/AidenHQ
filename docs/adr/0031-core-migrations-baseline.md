# ADR 0031: The core migrations squash into one baseline before public installs

Status: accepted (2026-12-10)

## Context

The core had 103 migration files: legacy `NNNN_` files up to 0096, cutover-only ones (`0041_cutover`, `0075_cutover_writes`,
`0086_writes_legacy`) and the `YYYYMMDDHHMM_` files after them. The runner refuses an applied file that was edited or removed,
so every install's ledger would pin them forever. Projects squash to a baseline before a major release (Django's
`squashmigrations`, Rails' schema load). The data review (item 12) asked for it before any public install exists.

## Decision

- `core/migrations/0000_baseline.sql` replaces every file up to `202612101100_tool_owner_actions.sql`, the set
  core-2026.12.10.1 packages (its `schema` is 103). It is `pg_dump --schema-only --no-owner` of a database those files
  built, without pg_dump's session settings, plus what pg_dump leaves out: the cluster roles `aidenhq_app` and
  `agents_open`, `aidenhq_app` granted to the migrating login, PUBLIC's CONNECT revoked on the database, and the engine
  queue's `absurd.queues` row. The schema is unchanged: the cutover tables stay until a later migration drops them.
- New migrations keep the `YYYYMMDDHHMM_name.sql` convention. The baseline is the only numbered file and sorts first, so a
  file from a lane opened before the squash still runs after it.
- One-time rule in the runner (`migrate`, `core/src/store`): a ledger without the baseline that holds exactly the 103
  squashed files, by name and sha256 (one digest of the sorted pairs), gets the baseline recorded in their place, in the
  same transaction as the files after it. Any other ledger without the baseline is refused with the release to update
  through. This is Django's rule for a squashed migration (`replaces`).
- The updater reads a ledger without the baseline as schema 0 (`installedSchema`), so the first update onto the baseline
  takes the pre-upgrade dump whatever the counts, and its resume check sees the rewritten ledger's count.
- The squash release is cut as a stop: `min_from` core-2026.12.10.1 ([R:core.migrations-forward], [R:core.release-stops]).
- The 103 files move to `core/test/fixtures/squashed-migrations/`. `core/test/updater/baseline.test.ts` proves a baseline
  database equal to one the old files built (pg_dump of schema and rows, the database ACL) and an old-chain install
  converting and then applying later files.

## Consequences

- A fresh install applies one file plus the files after it; no legacy or cutover file name enters a new ledger.
- Removed with the squash: the runner's conversion of a ledger keyed by number (every install with the squashed files ran
  it already), the freeze tests of the numbered files, and two tests that replayed squashed data migrations
  (`module_sql_names`, `memory_task_ends`).
- Removed too: `chats-migration.test.ts`, which replayed the squashed `0087_chats` backfill.
- Once no install can be below the squash release (every promoted release's `min_from` is at or after it), the one-time
  rule, the updater's baseline check, the fixture and its test go in one change.
- Done (2026-12-11): every release from core-2026.12.10.23 has `min_from` core-2026.12.10.22, so the one-time rule, the
  fixture and `baseline.test.ts` went. The runner now refuses any ledger without the baseline with "update through
  core-2026.12.10.22 first", and `core/test/updater/ledger.test.ts` proves 10.22's ledger upgrading and a dump restoring.
  The updater's read of such a ledger as schema 0 stays: the operator's resume reads it.
