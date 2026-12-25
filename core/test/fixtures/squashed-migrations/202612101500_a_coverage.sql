-- C1 coverage: three facts per scope, kept apart. Activation stays `live_since`; verified coverage is `covered_to`; owed is
-- `owed_from`, one merged range to now that the scope's recovery walk (a history walk, `resync.owed`) reads back.

-- `polled_at` overstated coverage (the last page's fetch time, moved on an unread page too): coverage starts again from the
-- newest finished pass the ingest log still proves, else from activation. Expand only ([R:core.migrations-forward]): the old
-- `polled_at`, `repaired_from` and `repairs` and the `needs_resync` state stay for the previous release, unwritten from here
-- on; a later release drops them.
alter table core.source_scopes add column covered_to timestamptz;
update core.source_scopes s set covered_to = coalesce(
    (select max(i.started_at) from src_meta.ingest_run i
      where i.workspace_id = s.workspace_id and i.source = s.source and i.scope = s.account || '/' || s.scope
        and i.status is null and i.error is null and i.finished is true),
    s.live_since);
alter table core.source_scopes add column owed_from timestamptz;

-- `needs_resync` goes: such a scope reads on and owes its open gap (else its coverage), recovered by its walk.
update core.source_scopes s set state = 'live', next_at = now(), owed_from = coalesce(
    (select min((d.detail->>'from')::timestamptz) from core.dispositions d
      where d.workspace_id = s.workspace_id and d.source = s.source and d.account = s.account and d.scope = s.scope
        and d.outcome = 'window_expired' and d.resolved_at is null),
    s.covered_to, s.live_since)
 where s.state = 'needs_resync';
-- An owner's gap walk in flight (silent until now) becomes debt, read again announcing; a silent re-baseline (no open gap
-- at its start) finishes as it was.
update core.source_scopes s set owed_from = least(coalesce(s.owed_from, (s.resync->>'from')::timestamptz), (s.resync->>'from')::timestamptz),
    state = 'live', history = null, resync = null, next_at = now()
 where s.state = 'history' and s.resync is not null and exists (select 1 from core.dispositions d
   where d.workspace_id = s.workspace_id and d.source = s.source and d.account = s.account and d.scope = s.scope
     and d.outcome = 'window_expired' and d.resolved_at is null and d.detail->>'from' = s.resync->>'from');
-- A token repair listing in flight folds into the debt; the live token stays.
update core.source_scopes set owed_from = least(coalesce(owed_from, (live->'repair'->>'since')::timestamptz), (live->'repair'->>'since')::timestamptz),
    live = live - 'repair', next_at = now()
 where live ? 'repair';
-- Paused or disconnected at upgrade: owe from coverage (from now on the debt is recorded when a pause or disconnect begins).
update core.source_scopes s set owed_from = least(coalesce(s.owed_from, s.covered_to), s.covered_to), next_at = case when s.state = 'retired' then s.next_at else now() end
  from core.source_accounts a
 where a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account
   and (a.disconnected_at is not null or a.paused_until > now()) and s.covered_to is not null;

-- A connect and every scope listing bump the account's epoch: a listing applies its omissions only if it did not move.
alter table core.source_accounts add column epoch integer not null default 0;
-- The connection a source belongs to, written at schema apply: the receipt prune's floor follows a connection's debt.
alter table core.source_schemas add column connection text;

-- The agents' read of scope state names coverage and debt as the table does; `polled_at` stays, now reading coverage.
create or replace view src_meta.scopes as
 select workspace_id, source, account, scope, state, live as cursor, live_since, high_committed, covered_to as polled_at,
        (history is not null) as history_pending, next_at, last_error, auth, covered_to, owed_from
   from core.source_scopes;
comment on view src_meta.scopes is 'Each source scope''s cursor and state, one row per account and scope (polled_at is covered_to, kept for the previous release): covered_to is where its verified coverage starts, owed_from where the range it still owes (read back by a recovery walk) starts; auth is set while it waits on the owner to authorize.';
grant select on table src_meta.scopes to aidenhq_app;

-- Slack (lane S): every retained Slack receipt is translated to the team-namespaced key Slack emits from its namespace switch
-- (`team/<channel>:<ts>/<edited.ts>`, see the Slack module), through the module's own account-to-team map. An account the map
-- does not name keeps only its old receipt: its next overlapping read may announce a message once more. An install without
-- the Slack module has no map and no Slack receipts to translate.
do $slack$
begin
  if to_regclass('mod_slack.teams') is not null then
    execute $q$
insert into events.keys (workspace_id, source, source_id, at)
select k.workspace_id, k.source,
       replace(replace(t.team, '%', '%25'), '/', '%2F') || '/' ||
       replace(replace(p.id, '%', '%25'), '/', '%2F') || '/' ||
       replace(replace(p.revision, '%', '%25'), '/', '%2F'),
       k.at
from events.keys k
join lateral (select split_part(k.source_id, '/', 1) as enc, substr(k.source_id, strpos(k.source_id, '/') + 1) as rest) a on true
join mod_slack.teams t on t.account = (
  -- encodeURIComponent undone for the characters an account name can carry
  replace(replace(replace(replace(a.enc, '%2F', '/'), '%3A', ':'), '%40', '@'), '%20', ' ')
)
join lateral (
  select
    case when a.rest ~ '^[TE][A-Z0-9]+:[CGD][A-Z0-9]+:' then substr(a.rest, strpos(a.rest, ':') + 1) else a.rest end as bare
) b on true
join lateral (
  select
    case when b.bare ~ ':edit:[0-9]+\.[0-9]+$' then regexp_replace(b.bare, ':edit:[0-9]+\.[0-9]+$', '') else b.bare end as id,
    case when b.bare ~ ':edit:[0-9]+\.[0-9]+$' then substring(b.bare from ':edit:([0-9]+\.[0-9]+)$') else '' end as revision
) p on true
where k.source = 'slack' and strpos(k.source_id, '/') > 0
on conflict do nothing
    $q$;
  end if;
end
$slack$;

-- C2: a source event's receipt is now `ns/id/revision` (each part with `%` and `/` escaped). Every retained connector event is
-- seeded under that key from its own body, keeping its time, so a re-read across the switch is a duplicate, not news.
insert into events.keys (workspace_id, source, source_id, at)
select l.workspace_id, l.source,
       replace(replace(coalesce(l.body->>'ns', l.body->>'account', ''), '%', '%25'), '/', '%2F') || '/' ||
       replace(replace(l.body->>'id', '%', '%25'), '/', '%2F') || '/' ||
       replace(replace(coalesce(l.body->>'revision', ''), '%', '%25'), '/', '%2F'),
       l.at
  from events.log l
 where l.actor->>'kind' = 'connector' and jsonb_typeof(l.body->'id') = 'string'
on conflict do nothing;
