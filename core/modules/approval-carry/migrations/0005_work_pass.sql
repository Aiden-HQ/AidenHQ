-- The settings pass records work instead of doing it: a merge group to check again (`recheck_at`, set when the checker App works
-- on its repo) and a kept dismissal to apply (`retry_at`) are both done by the due pass, a failed one waiting before its next try.
alter table groups add column recheck_at timestamptz;
alter table pending_dismissals add column retry_at timestamptz not null default now();
