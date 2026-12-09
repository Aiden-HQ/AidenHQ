-- A fix task Ship filed itself (not one carried over by the legacy import, whose task may have closed before the import and
-- never sends the end that clears it): only these keep a PR waiting while they are at work.
alter table fixes add column filed boolean not null default false;

-- A round's own delivery carries the fix task it created; a legacy import's row has none, so its task may already be closed.
with filed as (
  select distinct m.marker
    from deliveries d, jsonb_array_elements(d.effects) e, jsonb_array_elements_text(e->'markers') as m(marker)
   where e->>'kind' = 'create_task' and jsonb_typeof(e->'markers') = 'array'
)
update fixes f set filed = true from filed where filed.marker = f.marker;
