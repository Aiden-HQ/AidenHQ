-- One coverage decision (src/coverage.ts) read by the gate and the scheduler; the due table is the fair queue of PRs to
-- reconcile, each row's ready_at the next time anything about the PR changes by itself (a backoff ends, a post's word is due).

-- The moment, push and move flags were the old scheduler's inputs: the coverage decision reads the rows instead.
alter table due drop column moment, drop column pushed, drop column moved;

-- Times a finished review's post was sent: the backoff of a refused post, and the fence on a late outcome (`run@tries`).
alter table runs add column post_tries integer not null default 0;

-- A finding's anchor (the hash of its line's text), which an answer is carried forward on together with the finder's word.
alter table findings add column anchor text;
alter table run_findings add column anchor text;

-- Heads every mandatory reviewer of which reviewed whole, over a range starting at the merge base or another covered head
-- (legacy `covered`): the only place an incremental push review starts from. `base`: the resolved merge base those reviews
-- had; `base_ref`: the base branch, so a retarget never reads as covered.
create table covered (
  repo text not null,
  number integer not null,
  head text not null,
  base text not null,
  base_ref text not null,
  at timestamptz not null default now(),
  primary key (repo, number, head)
);

-- Imported legacy findings were written to `findings` only: the gate now reads the posted evidence in `run_findings`.
insert into run_findings (run, id, severity, path, line, title, why, evidence)
select f.run, f.id, f.severity, f.path, f.line, f.title, f.why, f.evidence from findings f
on conflict do nothing;

-- A post GitHub never confirmed was settled refused: it is sent-and-unsettled again, so the marker on the PR decides it.
update runs set posted = 'pending', why = null, post_position = coalesce(post_position, 'unconfirmed'), post_claimed_at = coalesce(post_claimed_at, now() - interval '1 day')
where posted = 'refused' and why = 'GitHub did not confirm the post';

-- Every open PR is reconciled once after the upgrade.
insert into due (repo, number) select repo, number from prs where open and number > 0 on conflict do nothing;

-- Checks that ended, settled by the work pass (`check.finished` only records them): one worker settles PR reviews, one-offs and audits alike.
create table finished (check_id text primary key);
