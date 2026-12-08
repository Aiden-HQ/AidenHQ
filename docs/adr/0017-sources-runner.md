# ADR 0017: One kernel-owned source runner, one transaction per page

Status: accepted (2026-12-06)

## Context

Each source module today keeps its own warehouse login, cursor files, outbox and timers (`sdk/source-store.ts`, per-module
feeds and backfills), and a missed stretch is found by the Fleet Steward. The core rebuild (spec 4.1, 4.6, 11.10) moves
ingest into the kernel on the one Postgres.

## Decision

- `core/src/sources` runs every source: a module declares its tables and views (untrusted, validated before any SQL)
  and maps vendor pages; the kernel owns cursors, repair, history, backoff and the store. Passes are engine runs spawned
  by the scheduler's one due pass, never a second poller.
- One transaction per page: the `src_*` rows, the change log, the events, the module state and the cursor commit
  together, after the workspace's head lock, so warehouse `seq` and event positions both follow commit order. A page
  over 200 items commits in chunks of 200 and only its last chunk saves the cursor and module state: earlier chunks may
  be visible before the page ends, and a crash between chunks re-reads the page, which dedupe absorbs.
- History is silent: rows before a scope's `live_since` are baseline with no event; the live cursor is taken first.
- One live consumer per source account, owned by its module, gated by `source_accounts.live`.
- Modules hold no database credentials. Each `src_<x>` schema is owned by its own login, which runs all of the module's
  DDL and view SQL and holds no other role; the kernel writes rows as `aidenhq_app`, which never reads a module view.
  Views, and the tables a declaration marks `open` (a source's `users`, which other rows join), are read by `agents_open`
  (and app logins granted per source), so a function in a view runs with a reader's rights, never the writer's. Column types come from a closed vocabulary; no trigger, rule or function may exist in a
  source schema.
- A source may declare one shared read budget per account (`rateLimit.everyMs`): each scope reserves its next read slot
  before calling the vendor, and a vendor `RateLimited` defers that account's budget by its `Retry-After` without failing
  the scope, so a backfill resumes instead of opening a timer per conversation. A pending history walk resumes before the
  next ordinary live poll.
- Bulk ingest is a per-connection toggle, off by default: only streams an enabled feature (`requiredBy`) or an enabled
  app's declared source needs are written.

## Consequences

- Ports (Slack, GitHub, Google and the rest) are mapping only; legacy ingest stays until phase 9.
- Phase 5 binds `bulk_ingest` to a setting and shows resync; 3b binds app-declared sources and reuses the grant helper.

## Supersedes

`kernel/sdk/src/source-store.ts`, per-module outboxes and cursor files, and the Steward's gap repair (retired in phase 9). The
runner repairs a bad cursor itself; a source that still fails or needs a resync is listed in `fleet_status`
(`failing_sources`) for the ported Fleet Steward to judge (owner, 2026-12-07).
