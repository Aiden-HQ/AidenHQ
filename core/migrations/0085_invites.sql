-- The newest invitation for each address: a link carries the number it was issued under and works only while it is this
-- address's latest, so a new link replaces the older one (an invitation is otherwise a stateless signed code).
create table core.invites (
  workspace_id uuid not null references core.workspaces (id) on delete cascade,
  email text not null check (email = lower(email)),
  issued bigint not null,
  primary key (workspace_id, email)
);
