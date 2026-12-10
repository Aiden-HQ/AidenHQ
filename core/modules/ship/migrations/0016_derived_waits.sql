-- Ship's waits are derived each round from facts and per-head rows (src/round.ts `decide`); only sticky facts are stored:
-- `stopped` (a draft or the stop label), `closed` (with `handed_back` when a member took it back), and `needs_handoff` (a fork's
-- PR that got a commit Ship did not vouch for). The round records what it waits on, for display and scheduling.
alter table adoptions
  add column handed_back boolean not null default false,
  add column needs_handoff text,
  add column wait_code text,
  add column wait_why text,
  -- When the current wait began, and what it is keyed by (head, hand-off, owner): one fix loop on a head ages as one wait.
  add column wait_since timestamptz,
  add column wait_key text,
  -- The `head:code` of the person-owned wait whose people were told (assigned, the task commented): told once each.
  add column told text,
  -- When the PR is next worth a round, and how many of its rounds in a row failed (their backoff).
  add column next_at timestamptz,
  add column fails integer not null default 0;

-- A fix task's own push, from the kernel's `code.pushed` receipt: the head it landed.
alter table fixes add column pushed text, add column ended_at timestamptz;
update fixes set ended_at = at where ended;

-- A per-head answer that keeps a code-made write from going again at that head as it was: GitHub's or the module's words.
alter table asks add column refused text;
alter table asks drop constraint asks_kind_check;
-- `dismiss`: the approval check's dismissal; `review`: Ship's request for a person's review at that head.
alter table asks add constraint asks_kind_check check (kind in ('retarget', 'update', 'rerun', 'unwedge', 'title', 'fork_review', 'approve', 'unapprove', 'resolve', 'dismiss', 'review', 'settle'));

-- A repair that ended for a person keeps its words at that head; its attempts are retried with backoff, never capped.
alter table repairs add column held text;
alter table repairs drop constraint if exists repairs_attempt_check;

-- When the event behind a queued intent was recorded: a hand-off's comment window starts there, not when the pass ran.
alter table pending add column at timestamptz not null default now();

-- Live rows. A repair hold keeps its words at its head; a fork's hold becomes the flag; a hand-back is a closed row. Every other
-- stored hold (the code host's refusal, a cap, a reapproval, a fix that ended, the legacy import's stalls) is re-derived by the
-- first pass from GitHub, which also closes the rows whose PRs are closed.
update repairs r set held = a.held_why from adoptions a
 where a.repo = r.repo and a.number = r.number and a.head = r.head and a.generation = r.generation and a.state = 'held' and a.held_for = 'repair' and r.phase = 'done';
update adoptions set needs_handoff = coalesce(held_why, 'a new commit came from the fork, so it needs a new hand-off') where held_kind = 'fork' and state <> 'closed';
update adoptions set handed_back = true where held_for = 'handback';
update adoptions set state = 'active' where state = 'held';
update adoptions set next_at = now() where state <> 'closed';
-- A fix task's start is no longer a queued read: its PR's round sees a close itself.
delete from pending where kind = 'started';

alter table adoptions drop column held_kind, drop column held_for, drop column held_why, drop column rounded_at, drop column settling_since;
alter table adoptions drop constraint adoptions_state_check, add constraint adoptions_state_check check (state in ('active', 'stopped', 'closed'));
create index adoptions_due on adoptions (next_at) where state <> 'closed';

-- The stuck PRs Ship raised as incidents (cause, episode): each is resolved only on observed progress.
create table stuck (cause text primary key, episode text not null, repo text not null, number int not null);

-- A conflict fix keeps the PR's own change: the files it adds and deletes when the fix was asked (`intent`); a merge that undid
-- them is asked again at its head (`intent_head`, with what it undid, and the intent the next fix keeps).
alter table fixes add column intent jsonb;
alter table adoptions add column intent_broken text, add column intent_head text, add column intent jsonb;
