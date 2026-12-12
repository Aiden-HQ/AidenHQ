-- The vault's data key, stored only wrapped (docs/design/master-key.md): by the server key (`master.key`), by the owner's
-- password, and by a recovery code. One data key and one owner per workspace. A `pending` recovery row holds only the digest of
-- a code shown and not yet typed back.
create table core.key_wraps (
    workspace_id uuid not null references core.workspaces (id),
    kind text not null check (kind in ('server', 'password', 'recovery')),
    state text not null check (state in ('current', 'pending')),
    user_id uuid,
    wrap jsonb,
    pending_digest text,
    bound_to text,
    made_at timestamp with time zone not null default now(),
    constraint key_wraps_pkey primary key (workspace_id, kind, state),
    constraint key_wraps_user_fkey foreign key (workspace_id, user_id) references core.users (workspace_id, id) on delete cascade,
    constraint key_wraps_owner check ((kind = 'server') = (user_id is null)),
    constraint key_wraps_shape check (case when state = 'pending' then kind = 'recovery' and wrap is null and pending_digest is not null else wrap is not null and pending_digest is null end),
    constraint key_wraps_bound check ((kind = 'password') = (bound_to is not null))
);
grant select, insert, update, delete on table core.key_wraps to aidenhq_app;
