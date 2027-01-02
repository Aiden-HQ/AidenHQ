# ADR 0042: A migration squash is data: its baseline names the ledger it replaces

Status: accepted (2026-12-12). Supersedes ADR 0031's one-time rule and its hard-coded ledger digest.

## Context

ADR 0031 squashed the core migrations once, with the replaced ledger's digest and release in the runner's code, then deleted
that code. Every later squash would have written and deleted the same rule again (P63).

## Decision

- `core/scripts/squash-migrations.ts <release>` squashes the core migrations a released stop packaged: it builds a database
  from them, writes `pg_dump` of its schema and rows plus the roles and the database's CONNECT grant as the next
  `NNNN_baseline.sql`, moves the replaced files to `core/test/fixtures/squashed-migrations/`, and names the new file in
  `BASELINE_MIGRATION`.
- The baseline's first line is `-- replaces: <sha256 of the replaced files' sorted "name sha256\n" lines> through <release>`.
- The runner (`migrate`): a ledger without the baseline whose rows no file names any more are exactly those files gets the
  baseline recorded in their place, never applied, in the same transaction as the files after it. Rows of files after the
  squash stay. Any other ledger is refused with "update through <release> first".
- Each squash renames the baseline, so a ledger from before it lacks the new name and the updater reads it as schema 0:
  the update onto the squash takes a dump.
- The release that ships a squash is a required stop whose `min_from` is `<release>` ([R:core.migrations-forward]).

## Consequences

- A later squash is the script's output: no runner code changes.
- `core/test/updater/ledger.test.ts` proves the old chain and the baseline build the same schema, rows and database ACL, and an
  install on `<release>` taking the baseline. The fixture and those tests go once every promoted release's `min_from` is at or
  after the squash release (done 2027-01-02, with core-2026.12.30 a required stop); the next squash brings them back from that stop.

## Supersedes

ADR 0031's one-time rule (already retired) and its digest constant.
