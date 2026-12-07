-- Code review's own state in mod_code_review: the PRs it watches (with each head's risk tier), one row per review run, and
-- the findings with their outcome. The merge rubric (src/rubric.ts) reads these rows and nothing else.
create table prs (
  repo text not null,
  number integer not null,
  head text not null,
  base_ref text not null default '',
  draft boolean not null default false,
  fork boolean not null default false,
  author text not null default '',
  association text not null default '',
  own boolean not null default false,
  open boolean not null default true,
  merged boolean not null default false,
  -- The tier of `tier_head` under the rules whose hash is `tier_config`; a head or hash that moved makes it stale.
  tier text check (tier in ('skip', 'trivial', 'standard', 'sensitive')),
  tier_rule integer,
  tier_why text,
  tier_head text,
  tier_config text,
  updated_at timestamptz not null default now(),
  primary key (repo, number)
);

-- `id` is derived from the head, moment, kind and combo (state.ts runId): a replayed event queues nothing twice.
create table runs (
  id text primary key,
  repo text not null,
  number integer not null,
  head text not null,
  moment text not null check (moment in ('open', 'push')),
  kind text not null check (kind in ('auto', 'command', 'oneoff')),
  engine text not null,
  model text not null,
  effort text not null,
  mandatory boolean not null,
  status text not null check (status in ('queued', 'running', 'done', 'failed', 'skipped')),
  why text,
  posted text check (posted in ('pending', 'posted', 'refused')),
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create index runs_pr on runs (repo, number);

create table findings (
  repo text not null,
  number integer not null,
  id text not null,
  run text not null references runs (id),
  severity text not null check (severity in ('important', 'nit', 'pre_existing')),
  path text not null,
  line integer not null,
  title text not null,
  why text,
  evidence text,
  outcome text check (outcome in ('fixed', 'dismissed')),
  -- What closed it: an answer's word and reason ("disputed: …"), or the owner's reason for a dismissal.
  outcome_reason text,
  outcome_by text,
  outcome_at timestamptz,
  primary key (repo, number, id)
);

-- A delivered subscriber position returns the effects it returned before.
create table deliveries (
  position text primary key,
  effects jsonb not null
);

-- The last aidenhq/review status asked for on a head: a status is written only when the verdict changes.
create table statuses (
  repo text not null,
  head text not null,
  state text not null,
  description text not null,
  primary key (repo, head)
);
