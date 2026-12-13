-- Product telemetry's runs, tool calls and setup funnel (lifecycle/telemetry-runs.ts).
-- A box's tool call records how it failed, named where it was answered (`ToolFailure` in kinds/telemetry.ts), how long a
-- dispatched call took, and the offered tool's access as it was when called.
alter table core.tool_calls add column failure text, add column ms integer, add column access text;
-- The exporter reads each closed hour of runs and tool calls, and a run's latest box (the spend ledger has its index on `at`).
create index tool_calls_at on core.tool_calls (workspace_id, at);
-- A model call records the provider that served it.
alter table core.spend add column provider text;
create index attempts_ended on core.attempts (workspace_id, ended_at) where ended_at is not null;
create index sandboxes_launched_by on core.sandboxes (workspace_id, launched_by) where launched_by is not null;

-- The last closed hour the exporter's hourly kinds were acknowledged through (null: none yet).
alter table core.telemetry add column hours_through timestamptz;

-- Each setup milestone, once: when the install first got there (`at`) and when its ledger first showed it (`recorded_at`, by
-- which it is sent). `before_telemetry`: the install was past it when this table was made, so it is never reported as a new
-- install's step.
create table core.milestones (
  workspace_id uuid not null references core.workspaces(id) on delete cascade,
  name text not null,
  at timestamptz not null,
  recorded_at timestamptz not null default now(),
  before_telemetry boolean not null default false,
  primary key (workspace_id, name)
);

insert into core.milestones (workspace_id, name, at, before_telemetry)
select w.id, m.name, m.at, true
from core.workspaces w
cross join lateral (values
  ('onboarded', w.onboarded_at),
  ('first_model', (select min(s.at) from core.spend s where s.workspace_id = w.id and s.outcome = 'ok')),
  -- A connection forgotten since keeps no `connected_at`; the log still holds its connect (the model providers' own are the
  -- kernel's, `PROVIDER_IDS`).
  ('first_connection', least(
    (select min(c.connected_at) from core.connections c where c.workspace_id = w.id and c.transport->>'kind' <> 'kernel'),
    (select min(l.at) from events.log l where l.workspace_id = w.id and l.kind = 'connection.status' and l.source = 'connections'
       and l.body->>'status' = 'connected' and l.body->>'connection' <> all(array['openrouter', 'chatgpt', 'claude'])))),
  ('first_run', (select min(a.ended_at) from core.attempts a where a.workspace_id = w.id and a.state = 'done'))
) as m(name, at)
where m.at is not null;
