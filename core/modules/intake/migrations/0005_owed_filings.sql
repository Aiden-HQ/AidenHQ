-- Code files and closes every task Intake decides (C4), through the core's filing keys: an item owes its own few filing
-- operations (create, close, note) in order, until the dispatcher reads each back as done; a settled one leaves the list.
-- `next_at` is when the dispatcher next looks at the item (null: nothing owed), `fails` its backoff, `position` the event
-- the item came from (the authority its filings carry).
alter table items add column filings jsonb not null default '[]';
alter table items add column next_at timestamptz;
alter table items add column fails int not null default 0;
alter table items add column position text;
create index items_next on items (next_at) where next_at is not null;
create index items_position on items (position) where position is not null;

-- A route or a close Intake's rules decided that still waited for the agent becomes an owed operation, filed by code.
update items set
  state = 'decided',
  outcome = case when hint->>'target' = 'owner' then 'owner' else 'agent:' || (hint->>'target') end,
  decided_at = now(),
  next_at = now(),
  filings = jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'op', 'create',
    'key', 'intake:route:' || substr(encode(sha256(convert_to(hint->>'marker', 'UTF8')), 'hex'), 1, 32),
    'owner', case when hint->>'target' = 'owner' then true end,
    'agent', case when hint->>'target' <> 'owner' then hint->>'target' end,
    'title', coalesce(hint->>'title', 'From Intake'),
    'body', coalesce(hint->>'body', ''),
    'labels', hint->'labels',
    'markers', coalesce((select jsonb_agg('source:' || c) from jsonb_array_elements_text(hint->'convs') c), jsonb_build_array('source:' || conv)),
    'evidence', jsonb_strip_nulls(jsonb_build_object('conv', conv, 'author', ev->>'author', 'account', case when ev->>'connection' = 'google_workspace' then ev->>'resource' end))
  )))
where state = 'queued' and hint->>'action' = 'route';

-- A close waiting for the agent (a label removed): closes the conversation's Intake filing, under either key it may carry.
update items set
  state = 'decided',
  outcome = 'closed',
  decided_at = now(),
  next_at = now(),
  filings = jsonb_build_array(
    jsonb_build_object('op', 'close', 'key', 'intake:route:' || substr(encode(sha256(convert_to('source:gmail:label:' || substr(conv, length('gmail:') + 1), 'UTF8')), 'hex'), 1, 32), 'why', coalesce(hint->>'why', 'Closed by Intake.')),
    jsonb_build_object('op', 'close', 'key', 'intake:conv:' || substr(encode(sha256(convert_to(conv, 'UTF8')), 'hex'), 1, 32), 'why', coalesce(hint->>'why', 'Closed by Intake.'))
  )
where state = 'queued' and hint->>'action' = 'close';

-- Each delivery's effects are kept as the kernel's own effect JSON: a cached route's `create_task` names its filing key now.
update deliveries d set effects = coalesce((
  select jsonb_agg(case
    when x->>'kind' = 'create_task' and x->'markers'->>0 like 'source:%' and x->>'key' is null
      then x || jsonb_build_object('key', 'intake:route:' || substr(encode(sha256(convert_to(x->'markers'->>0, 'UTF8')), 'hex'), 1, 32), 'dedupe_closed', true)
    else x end order by i)
  from jsonb_array_elements(d.effects) with ordinality as e(x, i)), '[]'::jsonb)
where d.effects @> '[{"kind": "create_task"}]';
