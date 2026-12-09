-- What an event leaves for the module's work pass (src/subscriber.ts `work`): the event path only records it, and the pass, on the
-- module's own `code-review.due` event or its tick, does the reads and host calls. One row per PR, coalesced to its newest head.
create table due (
  repo text not null,
  number integer not null,
  -- The strongest moment its events asked for since the last pass: open, push, or null (an edit or a draft toggle: classify only).
  moment text,
  -- A push was among them: when the opening the moment asks for is already had, the push's round is owed instead.
  pushed boolean not null default false,
  retargeted boolean not null default false,
  -- The head moved: running reviews of older heads are judged against the new head's tier.
  moved boolean not null default false,
  -- The PR's title and description are to be read (a resync names a PR never seen opened).
  intent boolean not null default false,
  ready_at timestamptz not null default now(),
  primary key (repo, number)
);
-- Comments on watched PRs, handled by the pass in log order (an answer or `aiden review` may read GitHub).
create table inbox (position text primary key, kind text not null, body jsonb not null, ready_at timestamptz not null default now());
-- Check boxes of skipped runs, stopped by the pass.
create table stops (check_id text primary key);
