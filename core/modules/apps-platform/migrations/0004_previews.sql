-- Pull request previews (src/previews.ts). The open pull requests of the repositories the change feed reads, as its events
-- say them (a close removes the row); `head` is null until an event names it.
create table prs (
  repo text not null,
  number integer not null check (number > 0),
  head text,
  base_ref text,
  fork boolean not null default false,
  primary key (repo, number)
);
-- The repositories whose open PRs are known whole (the feed's baseline, `github.resync`, was seen): until then a repository's
-- previews are neither started nor removed, since an empty `prs` there means unknown, never "all closed".
create table prs_known (repo text primary key);

-- Each preview's PR note: what it last said (`<sha>:<state>:<url>`, null: nothing yet, or say it again) and, for a preview carried
-- from legacy, the comment legacy posted (rewritten in place, so a PR keeps one note).
create table previews (
  name text primary key,
  app text not null,
  pr integer not null check (pr > 0),
  repo text,
  said text,
  comment bigint
);

-- Each delivered event is handled once: a redelivery returns the effects the first one owed.
create table preview_deliveries (
  position text primary key,
  effects jsonb not null,
  at timestamptz not null default now()
);
