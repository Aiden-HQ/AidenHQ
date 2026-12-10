# ADR 0012: Absurd 0.5.1 is the durable engine, behind one step contract

Status: accepted (2026-12-06)

## Context

Attempts need durable steps, leases, waits and retries on the one Postgres. The phase-0 engine spike
(`docs/product-history/research/2026-12-06-core-rebuild/engine-spike.md` in the instance repo) ran Absurd and DBOS
through the same gates; both passed, and the decision rule chose Absurd.

## Decision

- Engine: `absurd-sdk` 0.5.1 (Apache-2.0) with its SQL vendored byte for byte as `0004_engine_vendor.sql`:
  upstream `sql/absurd.sql` at tag `0.5.1`, commit `201a1ef4b5a05f98219e4c784df93ad0320a7fde`, SHA-256
  `9119e6ae8cee54e3aca5d98bb3279bded79e44cc82d02fdff83bbc95d6c7d0dc`. Since ADR 0031 it is part of
  `core/migrations/0000_baseline.sql` (the original stays in `core/test/fixtures/squashed-migrations/`), and a flow test
  checks `absurd.get_schema_version()`. It is excluded
  from migration line counts. An upgrade is a new migration with upstream's own SQL migration, never an edit of `0004`.
- One unpartitioned queue, `runs`, created in `0005`. The app role operates it (Absurd's functions run as the caller);
  queue DDL and partition upkeep stay on the owner role.
- `core/src/engine` is the only code that imports Absurd. It exposes `spawn`, `signal` and `cancel` that join the
  caller's transaction, and a `StepCtx` (`step`, `waitFor`, `sleepUntil`, `heartbeat`, the attempt number as fence).
  Wait names are `<origKey>:<kind>:<name>`, keyed by the work item's origin, never by a run id.
- We own three things Absurd leaves to the app:
  - wake: our claim loop over `claimTasks`/`executeTask`, woken by `pg_notify('core_wake')` from every spawn and signal,
    with a one-second backstop;
  - supervision: a parent process kills a worker whose event loop stops pinging for two leases;
  - upkeep: the scheduler's hourly pass runs `cleanup_all_queues`, and partition upkeep if a queue is ever partitioned.
- Every run envelope carries a contract number. A run whose contract the code does not speak is completed as
  `incompatible` and re-spawned as `<origKey>:c<contract>` in one transaction that also moves whatever pointed at it.

## Consequences

- Absurd's lease fencing protects the journal, not a step's side effects: local effects are keyed in Postgres and
  external writes go through the write record. A timeout leaves no Absurd checkpoint, so `waitFor` journals its own
  expiry marker.
- We own about 4.8k upstream lines if Absurd stalls.

## Supersedes

none
