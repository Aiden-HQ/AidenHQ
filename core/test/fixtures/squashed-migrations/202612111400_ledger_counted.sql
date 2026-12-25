-- `core.ledger.usd` counts a row as the policy's `COUNTED` does, so every total the board shows agrees with Costs and the
-- limits: a call closed at its estimate was never priced (0), and a reservation counts its hold only while its attempt, its
-- sandbox or (keyed, no attempt yet) its first minutes are live. A stale reservation is 0.
create or replace view core.ledger as
  select s.workspace_id, s.id, s.attempt_id, s.step, s.try, s.status, s.day, s.model, s.generation_id, s.at,
         case when s.status = 'estimated' then 0
              when s.status <> 'reserved' then s.cost_usd
              when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '15 minutes')
                or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected'))
              then case when s.parent_id is not null then s.reserved_usd
                        else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c
                                                                   where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end
              else 0 end as usd
  from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
  union all
  select i.workspace_id, null::uuid, null::text, 'imported', 0, 'settled', i.day, null::text, null::text, i.day::timestamptz, i.usd
  from core.spend_imported i where i.task_id is null;
