-- The runtime an attempt runs on (ADR 0024): `loop` (the owned loop) or `codex` (a Codex turn in its computer). Chosen when the
-- attempt first runs and kept for its life, so one suspended on a runtime resumes on it whichever the kernel now starts new
-- attempts on. Every attempt running when this lands was started by the owned loop.
alter table core.attempts add column runtime text check (runtime in ('loop', 'codex'));
update core.attempts set runtime = 'loop' where state = 'running';
