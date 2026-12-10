-- The github feed's `github.pr_state` snapshots (src/subscriber.ts onState): the last one taken per repo, by log position, so a
-- replayed or older one is skipped, and its fingerprint, so an idle heartbeat that drifts nothing writes nothing.
create table snapshots (
  repo text primary key,
  position bigint not null,
  fingerprint text not null
);
-- A PR a snapshot showed drifted from its row: the work pass reads it live before reconciling. The author's kind is the feed's
-- judgement, which no live read gives: the snapshot's, with its log position, is applied only over an older one.
-- `drift_pos`: the snapshot's log position; a PR event logged after it brings newer facts, and clears the drift.
alter table due add column drift boolean not null default false, add column drift_pos bigint, add column author_kind text, add column author_pos bigint;
-- The log position of the feed's word the row's author facts (association, own) came from: an older one never overwrites them.
alter table prs add column author_pos bigint;
-- The log position of the work pass whose live read last wrote the row: a PR event logged before it tells of an older GitHub.
alter table prs add column state_pos bigint;
-- The last aidenhq/review state this module set per PR and the head it set it on (src/status.ts statusCall): a snapshot showing
-- another state at that head marks the PR due, so a lost or overwritten status is set again. Its own table, so a status send
-- never takes the PR row's lock.
create table status_set (
  repo text not null,
  number integer not null,
  head text not null,
  state text not null,
  primary key (repo, number)
);
-- Every open PR reconciled once, so each gated head's status is set and recorded.
insert into due (repo, number) select repo, number from prs where open and number > 0 on conflict do nothing;
