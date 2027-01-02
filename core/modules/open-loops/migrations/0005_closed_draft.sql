-- A row closed while its chase draft was still pending stays due so the agent hands it back to withdraw it; the prune keeps it until then.
update obligations
set next_at = now(), fails = 0
where closed_at is not null and next_at is null and (draft is not null or chased_at is not null);
