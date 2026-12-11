-- Out-of-scope findings age out on the same resolved window, so the purge's index covers every non-present row.
drop index findings_resolved;
create index findings_resolved on findings (resolved_at) where not present;
