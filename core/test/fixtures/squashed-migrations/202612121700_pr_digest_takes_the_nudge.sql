-- The stale PR nudge folded into the PR digest (its Quiet group). An install that ran the nudge keeps that report: the digest is
-- switched on, and takes the nudge's repositories and idle days where it has no setting of its own. The nudge's module row is then
-- switched off, so its missing folder is never reported as a module that failed to load.
insert into core.settings (workspace_id, key, value)
select s.workspace_id, case s.key when 'stale_pr_nudge_repos' then 'pr_digest_repos' else 'pr_digest_stale_days' end, s.value
from core.settings s
join core.modules m on m.workspace_id = s.workspace_id and m.name = 'stale-pr-nudge' and m.enabled
where s.key in ('stale_pr_nudge_repos', 'stale_pr_nudge_days')
on conflict (workspace_id, key) do nothing;
-- The nudge's idle days when it ran on its default (2): the digest's own default is 3.
insert into core.settings (workspace_id, key, value)
select m.workspace_id, 'pr_digest_stale_days', '2'::jsonb
from core.modules m
where m.name = 'stale-pr-nudge' and m.enabled
on conflict (workspace_id, key) do nothing;
update core.modules d set enabled = true
from core.modules n
where n.workspace_id = d.workspace_id and n.name = 'stale-pr-nudge' and n.enabled and d.name = 'pr-digest' and not d.enabled;
update core.modules set enabled = false where name = 'stale-pr-nudge' and enabled;
