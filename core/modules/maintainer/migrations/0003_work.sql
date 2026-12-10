-- The Maintainer's work moves out of its event handlers (they record, a work pass reads GitHub) and its filing is checked
-- against live tasks, not a once-ever list.
drop table filed;

-- Work owed: an event that needs a GitHub read (a label's trust, a decision comment, a merged PR, a fix task that ended, a
-- brief), a repo to sweep or an issue the sweep found changed. `position` is the event it came from (its authority); a failed
-- read waits until `next_at`, doubling, and is never dropped.
create table pending (
  id bigserial primary key,
  position text not null,
  kind text not null,
  repo text not null,
  number integer not null default 0,
  data jsonb not null default '{}',
  next_at timestamptz not null default now(),
  tries integer not null default 0,
  unique (kind, repo, number, position)
);
create index pending_next on pending (next_at, id);

-- What the Maintainer last acted on per issue: GitHub's `updated_at` then (`updated_at`), and the revision at which each sweep
-- verdict was refused for good (it is proposed again only once the issue changes).
create table seen (
  repo text not null,
  number integer not null,
  updated_at text not null,
  no_reply_at text,
  quiet_at text,
  primary key (repo, number)
);

-- The Engineer tasks the Maintainer filed for a fix, learned from their creation, so their end is heard.
create table fix_tasks (
  task text primary key,
  repo text not null,
  number integer not null
);

-- Deliveries are kept two weeks (a subscriber replays within its 7-day window).
alter table deliveries add column at timestamptz not null default now();
