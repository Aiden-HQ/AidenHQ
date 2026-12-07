-- Flow's code churn (docs/design/flow.md): per merged PR the lines it added, and per pair the lines a later PR rewrote of an earlier
-- one's within 30 days. A module's churn pass puts them (`flow.churn`), keyed so a repeat or a recount of the window changes nothing
-- twice. They outlive the event log's two weeks: the read counts only PRs merged over 30 days ago.
create table core.flow_churn (
  workspace_id uuid not null references core.workspaces,
  key text not null,
  kind text not null check (kind in ('added', 'rewritten')),
  pr text not null,
  by_pr text,
  lines integer not null check (lines >= 0),
  days integer,
  merged_at timestamptz not null,
  primary key (workspace_id, key)
);
create index flow_churn_merged on core.flow_churn (workspace_id, merged_at);
