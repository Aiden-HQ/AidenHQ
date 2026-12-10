# ADR 0032: The spend limits read an in-process running total

Status: accepted (2026-12-10)

## Context

Every paid call took one install-wide advisory lock and summed a month of `core.spend` under it (ADR 0013). On our
instance that was 132k rows a day and a half into the month, about 500 ms per check, run one to three times per
reservation. Model calls across the fleet queued behind each other: the lock's mean wait was 1.5 s. The owner
(2026-12-10) wants minimal database load and no locks on the spend path, and accepts a small overshoot. LiteLLM's
budget enforcement works the same way: an in-memory spend counter checked per request, synced to the database on a
timer.

## Decision

- **One running total per kernel, for the whole install.** `spendMeter` (`core/src/policy/meter.ts`) holds `base`, the
  database's day and month totals as of its last reconcile, and `local`, what this kernel admitted since: each reservation's estimate, an
  envelope's size or raise, and a settled call's change from its estimate.
- **Admission.** A model call, a keyed reservation, an envelope and a sandbox charge compare `base + local` plus their
  own amount against the limit. It is a memory read, with no lock and no query. The first check after a start (or a
  timezone change) reads the database in the caller's transaction.
- **A refusal reads first.** Before refusing, the check reads the database's total once more in its own transaction, so
  a stale or over-counted total never refuses on its own. Only refusals read, and they are rare: a refused attempt stops.
- **Amounts count once committed.** A reservation made inside a caller's transaction (a keyed call, an envelope) joins
  the total when that transaction commits (`afterCommit`), never when it rolls back.
- **Reconcile.** One indexed read of the month (settled rows from `spend_at` alone; only open reservations join their
  attempt) sets `base` and drops what it now covers from `local`. It runs in the background, single-flight, never
  holding up a call: every 15 minutes, and every minute once either limit is 80% used. A new owner-day or month starts
  its total empty and reads again within a minute.
- **Fail open.** A failed reconcile keeps the last `base` and `local` and logs it.
- **Unchanged.**
  - The per-task cap still reads the task's own rows, by index.
  - Reservations still write their `core.spend` rows, which back receipts and the costs page.
  - Idempotency keys (a keyed call's, an envelope's) take a lock on that key alone.

## Consequences

- **Overshoot bound.** One kernel can pass a limit by about its concurrent calls times the largest call's estimate,
  plus whatever another process spends before the next reconcile. The per-task cap takes no lock either: two calls of
  one task at the same moment can both pass it (a sandbox's own calls stay ordered by their envelope's row).
- **Settled costs.** A direct model call's receipt replaces its estimate at once. A keyed or sandbox call's cost reaches
  the total at the next reconcile.
- **Holds count until the next read.** An envelope's hold stays in the running total after its sandbox ends, until the
  next reconcile. That errs toward refusing, and the read before a refusal clears it.
- **Reads are up to 15 minutes old.** The Board's spend line and the policy gate read the same total.
- **Board reads.** The board's spend line reads the meter; its open-task ranking (`openTaskSpend`) sums settled rows apart from
  reservations (only those evaluate the running-call test) and the costs page reads its window in one grouped pass, with the
  owner-day bounds cut once, so every row test is a range on `at`. Both read the same rows as before.
- **Follow-up.** Batching the per-call spend row inserts (LiteLLM's batch writes) is a separate trade-off against losing
  rows in a crash.

## Supersedes

The install-wide spend lock of ADR 0013.
