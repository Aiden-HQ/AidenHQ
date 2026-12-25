-- A write whose delivery was already unknown when its install took 202612220200_write_proof_ended is closed unverified, quietly
-- (owner, 2026-12-21): it is too old to prove, so its checks end and neither an agent nor the owner is asked (`closed_at`; Needs
-- You and the owner's ask skip it). It stays `unknown`, so the owner may still resolve it. The cutoff is that file's `applied_at`:
-- one upgrade runs both files in one transaction, so there it is this upgrade's start and every write unknown before it is closed;
-- a host that took 0200 earlier keeps the new path for writes that went unknown since. Nothing is announced or enqueued.
alter table core.writes add column if not exists closed_at timestamptz, add column if not exists closed_why text;
update core.writes w set closed_at = now(), closed_why = 'pre-upgrade', proof_ended_at = coalesce(w.proof_ended_at, now()), owner_needed_at = null
from core_meta.migrations m
where m.name = '202612220200_write_proof_ended.sql' and w.state = 'unknown' and w.closed_at is null and coalesce(w.unknown_at, w.updated_at) < m.applied_at;
