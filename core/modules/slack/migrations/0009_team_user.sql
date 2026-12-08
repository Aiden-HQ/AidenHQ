-- The signed-in account's own Slack user id in its team (auth.test), kept so slack_owner can say who the owner is in each workspace.
alter table teams add column user_id text;
