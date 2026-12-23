# ADR 0032: The spend limits read an in-process running total

Status: accepted (2026-12-10); amended 2026-12-23: nothing is reserved in advance, so a limit counts money spent only

## Context

Every paid call took one install-wide advisory lock and summed a month of `core.spend` under it (ADR 0013). On our
instance that was 132k rows a day and a half into the month, about 500 ms per check, run one to three times per
reservation. Model calls across the fleet queued behind each other: the lock's mean wait was 1.5 s. The owner
(2026-12-10) wants minimal database load and no locks on the spend path, and accepts a small overshoot. LiteLLM's
budget enforcement works the same way: an in-memory spend counter checked per request, synced to the database on a
timer.

## Decision

- **A limit counts money spent, nothing else.** Spent is a `core.spend` row settled at its cost, or interrupted at the
  provider's figure, plus imported days (`SPENT`, `src/policy/limits.ts`). An open call, a box's envelope and a row left
  unpriced count as nothing. The day, month, per-task and outsider-share limits, the Spend page, `core.ledger` and the
  agents' cost tools read that one definition (owner, 2026-12-23; holding a $5 envelope per running box had reported
  many times the real spend and stopped the install).
- **Nothing is reserved in advance.** A call, a keyed call, a box and a box's call are refused only when what is already
  spent has reached the limit. The open row a call writes is the record that gets priced (attribution, the true-up by
  generation id, crash recovery). The session's envelope only groups a box's calls.
- **One total per kernel, for the whole install.** `spendMeter` (`core/src/policy/meter.ts`) holds the database's day and
  month totals as of its last read. A check is a memory read, with no lock and no query. The first check after a start
  (or a timezone change) reads the database in the caller's transaction.
- **Read again every minute.** A total a minute old is read again in the background, single-flight, never holding up a
  call. A new owner-day or month starts empty.
- **Fail open.** A failed read keeps the last total and logs it.
- **Unchanged.** The per-task cap reads the task's own rows, by index. Idempotency keys (a keyed call's, an envelope's)
  take a lock on that key alone.

## Consequences

- **Overshoot bound.** A limit can be passed by what the calls in flight when it is reached go on to cost, plus calls
  started before the total is read again (about a minute). The per-task cap reads the rows each time, so it is passed
  only by the task's calls in flight.
- **Plan runs.** A Claude plan run is held by its own harness to what is left under the limits at its launch, so plan
  runs launched together can each spend that much.
- **The policy gate and the Board's spend line** read the same total.
- **Follow-up.** Batching the per-call spend row inserts (LiteLLM's batch writes) is a separate trade-off against losing
  rows in a crash.

## Supersedes

The install-wide spend lock of ADR 0013.
