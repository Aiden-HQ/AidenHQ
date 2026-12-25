-- When a PR's rows became prunable (manifest `retention`): set when its adoption closes and is not a hand-back, cleared when the PR is
-- adopted or reopened again. Null while the PR is open or handed back. Rows already closed count from now.
alter table adoptions add column closed_at timestamptz;
alter table fixes add column closed_at timestamptz;
alter table repairs add column closed_at timestamptz;
alter table asks add column closed_at timestamptz;
update adoptions set closed_at = now() where state = 'closed' and not handed_back;
update fixes f set closed_at = now() from adoptions a where a.repo = f.repo and a.number = f.number and a.closed_at is not null;
update repairs r set closed_at = now() from adoptions a where a.repo = r.repo and a.number = r.number and a.closed_at is not null;
update asks k set closed_at = now() from adoptions a where a.repo = k.repo and a.number = k.number and a.closed_at is not null;
create index adoptions_closed on adoptions (closed_at) where closed_at is not null;
create index fixes_closed on fixes (closed_at) where closed_at is not null;
create index repairs_closed on repairs (closed_at) where closed_at is not null;
create index asks_closed on asks (closed_at) where closed_at is not null;
