-- An agent box's prompts and handbook (`texts`) live beside its small `spec`, so a read of the spec never detoasts them; a run's
-- journaled tool answers are rows (one per step), not a blob rewritten whole by every call.
alter table core.sandboxes add column texts jsonb;

create table core.sandbox_answers (
    workspace_id uuid not null,
    sandbox text not null,
    gen integer not null,
    step text not null,
    seq bigint not null,
    -- null when the answer was never kept (images): the step still counts as applied.
    text text,
    is_error boolean not null,
    constraint sandbox_answers_pkey primary key (workspace_id, sandbox, gen, step),
    constraint sandbox_answers_workspace_id_sandbox_fkey foreign key (workspace_id, sandbox) references core.sandboxes (workspace_id, id) on delete cascade
);
create index sandbox_answers_seq on core.sandbox_answers (workspace_id, sandbox, gen, seq);
grant select, insert, delete, update on table core.sandbox_answers to aidenhq_app;
