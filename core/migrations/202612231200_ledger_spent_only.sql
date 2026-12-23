-- `core.ledger.usd` is money spent, as the policy's `SPENT` counts it: an open call holds nothing until it is priced, so
-- every total the board and the agents' tools show agrees with the spend limits and the Spend page.
create or replace view core.ledger as
select s.workspace_id, s.id, s.attempt_id, s.step, s.try, s.status, s.day, s.model, s.generation_id, s.at,
  case when s.status in ('settled', 'interrupted') then s.cost_usd else 0::numeric end as usd
from core.spend s
union all
select i.workspace_id, null::uuid, null::text, 'imported', 0, 'settled', i.day, null::text, null::text, i.day::timestamptz, i.usd
from core.spend_days i;
