-- Every workspace holds its event head from creation, so an append locks it with one read and no upsert first.
insert into events.heads (workspace_id) select id from core.workspaces on conflict do nothing;
create function events.seed_head() returns trigger language plpgsql as $$
begin
  insert into events.heads (workspace_id) values (new.id) on conflict do nothing;
  return null;
end $$;
create trigger workspaces_event_head after insert on core.workspaces for each row execute function events.seed_head();
