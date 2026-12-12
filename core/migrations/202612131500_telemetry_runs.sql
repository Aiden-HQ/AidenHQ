-- Product telemetry's runs, tool calls and setup funnel (lifecycle/telemetry-runs.ts).
-- A box's tool call records how it failed, named where it was answered (`ToolFailure` in kinds/telemetry.ts), and how long a
-- dispatched call took.
alter table core.tool_calls add column failure text, add column ms integer;

-- Each setup milestone, once: when the install first got there. `before_telemetry`: the install was past it when this table
-- was made, so it is never reported as a new install's step.
create table core.milestones (
  workspace_id uuid not null references core.workspaces(id) on delete cascade,
  name text not null,
  at timestamptz not null,
  before_telemetry boolean not null default false,
  primary key (workspace_id, name)
);

insert into core.milestones (workspace_id, name, at, before_telemetry)
select w.id, m.name, m.at, true
from core.workspaces w
cross join lateral (values
  ('onboarded', w.onboarded_at),
  ('first_model', (select min(s.at) from core.spend s where s.workspace_id = w.id and s.outcome = 'ok')),
  ('first_connection', (select min(c.connected_at) from core.connections c where c.workspace_id = w.id and c.transport->>'kind' <> 'kernel')),
  ('first_run', (select min(a.ended_at) from core.attempts a where a.workspace_id = w.id and a.state = 'done'))
) as m(name, at)
where m.at is not null;
