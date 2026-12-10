-- Where a finding sits on the pull request, as the review run read it from the PR's own diff: `line` (a line comment), `file`
-- (a file-level comment on a changed file's unchanged line), null (the review's body). The post places from it, with no read
-- of the code host's clipped file list.
alter table run_findings add column place text check (place in ('line', 'file'));

-- Findings answered or dismissed (in their thread, a PR comment, code_review_resolve or the owner's dismissal) whose review
-- thread code review resolves: drained per PR by the work pass, which finds the thread from its own posted comments.
-- `queued_at`: an answer that came before its comment landed waits for it while a review carrying it is still being posted.
create table thread_due (
  repo text not null,
  number integer not null,
  finding text not null,
  queued_at timestamptz not null default now(),
  ready_at timestamptz not null default now(),
  -- Resolves GitHub failed (not refused): the backoff of the next.
  tries integer not null default 0,
  -- The threads of this finding GitHub has answered (delivered, or refused as already resolved): a success on one thread
  -- never forgets a failure on another, and a thread is resolved once.
  settled jsonb not null default '[]',
  primary key (repo, number, finding)
);
