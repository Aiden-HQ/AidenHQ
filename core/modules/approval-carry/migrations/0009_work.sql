-- One work queue replaces the PR retry clock (`due`), repo listings, kept dismissals and a merge group's recheck time: one claim,
-- one backoff. A PR's row carries its head, target, reviews and whether the next judging may start a run in `data`; a group's key
-- is its commit and a dismissal's the head it was asked for.
create table work (
  kind text not null check (kind in ('pr', 'listing', 'group', 'dismissal')),
  repo text not null,
  number integer not null default 0,
  key text not null default '',
  data jsonb not null default '{}',
  tries integer not null default 0,
  next_at timestamptz not null default now(),
  primary key (kind, repo, number, key)
);
create index work_next on work (next_at);

insert into work (kind, repo, number, data, tries, next_at)
  select 'pr', repo, number, jsonb_build_object('head', head, 'base_ref', base_ref, 'reviews', reviews, 'rerun', rerun), tries, next_at from due;
insert into work (kind, repo, next_at, tries) select 'listing', repo, next_at, tries from listings;
insert into work (kind, repo, key, next_at) select 'group', repo, group_sha, recheck_at from groups where active and recheck_at is not null;
insert into work (kind, repo, number, key, data, next_at)
  select 'dismissal', repo, number, head, jsonb_build_object('review_ids', to_jsonb(review_ids)), retry_at from pending_dismissals;

-- A change to the setting now lists every enabled repo, so what each repo's setting was is no longer kept; the observe-mode
-- outcomes had no reader; the kernel keeps the receipt.
drop table due, listings, pending_dismissals, repo_state, outcomes;
alter table groups drop column recheck_at;
alter table ratings drop column receipt;
