-- The poll the pass scheduled for itself: the scope's `next_at` after the pass ended, or the retry deadline a vendor's rate
-- limit asked for. A fleet read uses it to tell a source the poller was told to wait on from one that stopped being polled.
-- Null on rows written before this column existed (a reader falls back to the pass's own cadence).
alter table src_meta.ingest_run add column if not exists next_at timestamptz;
