# ADR 0013: One policy check and the ported write record

Status: accepted (2026-12-06)

## Context

The legacy kernel tiered every write, filed approval cards and froze authority at admission. The trust model (spec 4.13)
asks for one install-wide spend limit, AI review only for destructive writes and authority that follows the sender.

## Decision

- `policy.authorize` is the one check before every tool call, read fresh in the acting transaction; `ModelStep` reserves
  spend under a lock on the workspace row before each model call and settles it from the receipt.
- `core.writes` ports the legacy record's behaviour: intent under an effect key, digest over the signed arguments,
  decisions bound to the digest with a 7-day deadline, one claim to `sending`, and `delivered | unknown`.
- Not ported: tiers and `computeTier`, autonomy caps and shadowing, cards and their rendering, plan and revalidate against
  module executors, filed checks, the `conn.tool` and kind split, app idempotency keys, stale refiling, and the
  security-PR and instance-repo gates.

## Consequences

- Phase 3a fills `core.tools` and implements `Executor`; phase 2 provides the reviewer and the model call; phase 5 binds
  the limits to settings and decides through the Board.

## Supersedes

none
