-- Approval carry-forward's own state in mod_approval-carry. Each delivered event is processed once, by its position; every
-- effect it owes is returned with it, so a re-delivery returns exactly what the first one did.
create table deliveries (
  position text primary key,
  effects jsonb not null default '[]'
);

-- Each approval as first seen: its commit, the base branch at the review's own time (from the PR's timeline, never the base at
-- the first poll, so a retarget before the first poll still fails) and the base commit the person reviewed against (M). Fixed
-- when the review is first seen and never rewritten; observe mode keeps using it after GitHub dismisses the approval.
create table baseline (
  repo text not null,
  number integer not null,
  review_id bigint primary key,
  reviewer text not null,
  commit text not null,
  base_ref text not null,
  approved_base text not null,
  seen_at timestamptz not null default now()
);
create index baseline_pr on baseline (repo, number);

-- One judge run per binding: the PR head, the approval's commit, the base commit the head contains and the model. Only a
-- `done` row is reused; a `failed` one is history and the next evaluation at the same binding claims the next attempt.
create table ratings (
  id bigserial primary key,
  repo text not null,
  number integer not null,
  head text not null,
  approved text not null,
  base_merged text not null,
  model text not null,
  attempt integer not null,
  -- What the run was started with beyond its key: the receipt does not bind spec fields, so the judge repeats them in its result and the module compares.
  approved_base text not null default '',
  context text not null default '',
  check_id text,
  check_hash text,
  state text not null check (state in ('running', 'done', 'failed')),
  result jsonb,
  receipt jsonb,
  cost_usd numeric,
  at timestamptz not null default now(),
  unique (repo, number, head, approved, base_merged, model, attempt)
);
create unique index ratings_check on ratings (check_id) where check_id is not null;

-- Merge groups the feed reported: active until the queue drops the group's commit.
create table groups (
  group_sha text primary key,
  repo text not null,
  base_ref text not null,
  prs jsonb not null,
  active boolean not null default true,
  at timestamptz not null default now()
);

-- Each verdict, bound to the PR, head, target, base, settings and reviews it read.
create table verdicts (
  repo text not null,
  number integer not null,
  head text not null,
  binding text not null,
  mode text not null,
  conclusion text,
  reason text not null,
  title text not null,
  uncovered bigint[] not null default '{}',
  covers jsonb not null default '[]',
  summary text not null,
  at timestamptz not null default now(),
  primary key (repo, number, binding)
);
create index verdicts_latest on verdicts (repo, number, at desc);

-- What each repo's setting was when last seen, so a change that matters (newly enabled, another mode or model) evaluates its open PRs once.
create table repo_state (
  repo text primary key,
  enabled boolean not null,
  mode text not null,
  model text not null
);

-- Observe mode's tuning record: the rating beside what the approver did next.
create table outcomes (
  rating_id bigint not null references ratings (id),
  next_state text not null,
  by text not null,
  at timestamptz not null default now(),
  primary key (rating_id, by)
);
