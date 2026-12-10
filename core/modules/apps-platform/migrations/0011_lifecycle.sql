-- The deploy lifecycle (src/deploy.ts): what a generation was judged against, so a deploy cut off by a restart is settled later the
-- way it would have been. `prev_gen`: the generation serving (and kept by the launcher) when it started, which a failed verdict
-- restores; `baseline`: its restart count at start (an app with no health path must not restart); `judge_by`: when its grace ends;
-- `config`: the keyed fingerprint of what it runs (a deploy that matches the serving one changes nothing).
alter table deploys add column prev_gen integer;
alter table deploys add column baseline integer;
alter table deploys add column judge_by timestamptz;
alter table deploys add column config text;
-- The call that holds an app's claim, which renews it while it runs (only it releases or renews it).
alter table ops add column holder text;
-- The health tick's last look at each app (src/health.ts), which the Apps page reads instead of asking the launcher, and the door
-- check's verdict on where it opens (`door_ok` null: not checked yet), for the address it checked (`door_url`: a verdict on another
-- address says nothing of the current one).
alter table health_seen add column state text;
alter table health_seen add column healthy boolean;
alter table health_seen add column at timestamptz;
alter table health_seen add column door_ok boolean;
alter table health_seen add column door_why text;
alter table health_seen add column door_url text;
-- Looks in a row whose door check failed: three raise the app's door incident.
alter table health_seen add column door_fails integer not null default 0;
-- `alerts_filed` is no longer read or written (the fleet's app escalations are the kernel's incidents now, src/health.ts `escalate`);
-- a worker of the release before may still run against this schema during the update, so the table goes in a later release.
