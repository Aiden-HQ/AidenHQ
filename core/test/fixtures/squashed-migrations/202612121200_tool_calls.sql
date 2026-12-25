-- What an agent box's calls were answered, one row per call (the recorded-task eval's tape). A row is written in the transaction
-- that counts the call on the box's run state (`calls`), so a box whose rows match its count, with no `unrecorded` mark, holds
-- its run's whole record. Pruned with its work item's model outputs.
create table core.tool_calls (
    workspace_id uuid not null,
    sandbox text not null,
    seq integer not null,
    gen integer not null,
    work_item text not null,
    -- null when the call named no tool the run holds.
    connection text,
    tool text not null,
    args jsonb not null,
    text text not null,
    digest text not null,
    is_error boolean not null,
    images integer not null default 0,
    at timestamp with time zone not null default now(),
    constraint tool_calls_pkey primary key (workspace_id, sandbox, seq),
    constraint tool_calls_workspace_id_sandbox_fkey foreign key (workspace_id, sandbox) references core.sandboxes (workspace_id, id) on delete cascade
);
create index tool_calls_work_item on core.tool_calls (workspace_id, work_item);
grant select, insert, delete on table core.tool_calls to aidenhq_app;
