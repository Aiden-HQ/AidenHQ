-- This install's own instance id as its reports name it (`instance=<id>`), kept when a report is filed (inside an agent's run,
-- the only place the workspace is known), so the Maintainer's code can tell this install's reports from others'.
alter table origin add column instance text;
