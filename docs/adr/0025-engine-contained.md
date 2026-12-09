# ADR 0025: The durable engine stays contained, so a swap is a drain

Status: accepted (2026-12-09)

## Context

Absurd (ADR 0012) is pre-1.0 with one vendor. Before public installs exist, nothing outside the engine should depend on its
tables, states or upkeep, so replacing it later (DBOS or similar) needs no migration of user data.

## Decision

- **Only `core/src/engine` names `absurd.*`.** Runs are read through the `core.engine_runs` view (`run`, `holds_slot`,
  `outcome`, our words), and the scheduler's upkeep calls `engineUpkeep` (expired runs, partitions). The lint rule
  `aidenhq/no-engine-sql` refuses `absurd.` in SQL anywhere else under `core/src`.
- **A run id is opaque text.** `core.attempts.id`, `core.pending.live_run` and `core.source_scopes.live_run` hold the id the
  engine's `spawn` returned; nothing parses it or joins it to engine tables except through `core.engine_runs`. The module SDK
  carries the attempt id only as a string. Ids are not re-keyed now: a running box's token, held writes and parked waits
  name the current ids, and after a drain old ids are plain history.
- **Durable state is ours.** Waits are named by the work item's origin (`<origKey>:<kind>:<name>`), answers sit in
  `core.wait_results`, effects in `core.effects`, held writes in `core.writes`, model outputs in `core.model_outputs`. The
  engine's journal is a cache, pruned 14 days after a run ends.

## Swap plan

1. Pause admission: the scheduler spawns nothing new; owed work stays in `core.pending` (`revision > acked`).
2. Drain: running runs finish or end at their lease.
3. Map open waits back to `pending`: each run parked on a reply, decision, delivery or timer is cancelled and its
   `live_run` cleared, keeping its work item. Its answers and held writes are keyed by the item's origin, so the new
   engine's run of the same item (the contract-successor path, ADR 0012) finds them. A source pass parked on a delay is
   cancelled the same way and its scope's `live_run` cleared: the next pass resumes from the committed cursor.
4. Start the new engine behind the same `Engine`/`StepCtx` contract, and in one migration redefine `core.engine_runs` over
   the new engine's runs, then drop the `absurd` schema (the view depends on it).

## Supersedes

none (narrows ADR 0012's upkeep line: the scheduler calls the engine's upkeep, never Absurd directly)
