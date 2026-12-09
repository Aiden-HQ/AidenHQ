-- When Alertmanager stopped listing a filed alert (`gone_at`, cleared if it comes back) and when its task was closed for it
-- (`resolved_at`): an alert gone for five minutes has resolved, and its task is closed in code, not polled by the agent.
alter table filed add column gone_at timestamptz;
alter table filed add column resolved_at timestamptz;
