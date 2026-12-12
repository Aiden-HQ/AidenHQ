-- A churn recount replaces a PR's rewrite rows by PR (host-api.ts flow.churn): the lookup was a scan of the workspace's rows.
create index flow_churn_rewritten_pr on core.flow_churn (workspace_id, pr) where kind = 'rewritten';
