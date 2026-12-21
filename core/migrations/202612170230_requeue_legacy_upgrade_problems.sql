-- A pre-#5059 spend-limit refusal left the github module's pass claim set while the kernel now treats it as retry-pending.
-- Clear those claims so the module actually retries; skip fingerprints that already have a later delivered filing.
-- `retry_at` is the github module's 0018, which runs at module load, after core migrations: a schema from before it takes
-- only `sent = null`, and 0018 then adds `retry_at` as now(), so the row retries at once all the same.
do $requeue$
declare
  ws uuid;
  retry text;
begin
  if to_regclass('mod_github.upgrade_problems') is null then return; end if;
  select workspace_id into ws from core.module_schemas where module = 'github' and schema = 'mod_github' order by workspace_id limit 1;
  if ws is null then return; end if;
  if not has_table_privilege(current_user, 'mod_github.upgrade_problems', 'update') then
    raise exception 'legacy upgrade-problem requeue: % cannot update mod_github.upgrade_problems', current_user;
  end if;
  retry := case when exists (
    select 1 from pg_attribute
     where attrelid = 'mod_github.upgrade_problems'::regclass and attname = 'retry_at' and not attisdropped
  ) then ', retry_at = now()' else '' end;
  execute $q$
    update mod_github.upgrade_problems g
       set sent = null$q$ || retry || $q$
     where g.sent is not null
       and exists (
         select 1 from events.log e
          where e.workspace_id = $1
            and e.kind = 'call.outcome'
            and e.body->>'position' = g.sent
            and e.body->>'ref' = g.fingerprint
            and e.body->>'connection' = 'github'
            and e.body->>'tool' = 'github_product_issue'
            and e.body->>'outcome' = 'refused'
            and btrim(coalesce(e.body->>'code', '')) = ''
            and btrim(coalesce(e.body->>'why', '')) = 'the install''s spend limit is reached'
       )
       and not exists (
         select 1 from events.log d
          left join core.upgrade_problems c
            on c.workspace_id = d.workspace_id
           and c.position = g.position::bigint
           and c.fingerprint = g.fingerprint
          where d.workspace_id = $1
            and d.kind = 'call.outcome'
            and d.position > g.position::bigint
            and d.body->>'ref' = g.fingerprint
            and d.body->>'connection' = 'github'
            and d.body->>'tool' = 'github_product_issue'
            and d.body->>'outcome' = 'delivered'
            and (coalesce(d.body->>'args_digest', '') = '' or c.filing_digest is null or d.body->>'args_digest' = c.filing_digest)
       )
  $q$ using ws;
end
$requeue$;
