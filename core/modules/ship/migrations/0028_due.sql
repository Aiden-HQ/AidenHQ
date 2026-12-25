-- When the work pass next takes a PR, one row per PR: it replaces adoptions.next_at, fails and deferrals, pending.ready_at and tries,
-- and round_claims (they stay, unread, until a later release drops them). A PR with intents waiting has a row before it is adopted.
create table due (
  repo text not null,
  number integer not null,
  -- Null while the PR waits on nothing Ship can time (a sticky wait, a closed adoption).
  next_at timestamptz,
  -- Rounds in a row that failed or died with their call: five is Ship's degraded health. A round that lands clears it.
  tries integer not null default 0,
  -- Rounds in a row the pass ran out of room for: they back off in seconds and are no failure.
  cuts integer not null default 0,
  -- A round in flight: should its call die with it, the PR waits this out.
  claimed_until timestamptz,
  -- The latest failure's words, for the health report.
  err text,
  primary key (repo, number)
);
create index due_next on due (next_at) where next_at is not null;

-- Each PR gets the time it is due at today: a backoff it is waiting out (a failure or a deferral of its adoption, or a retried intent)
-- holds it whole; otherwise the soonest of its adoption's next round and its waiting intents.
with p as (
  select repo, number, min(ready_at) filter (where ready_at <= now()) as ready, max(ready_at) filter (where ready_at > now()) as later, max(tries) as tries
    from pending group by repo, number
), k as (
  select repo, number from adoptions where state <> 'closed' union select repo, number from p
)
insert into due (repo, number, next_at, tries, cuts, claimed_until)
select k.repo, k.number,
  case
    when p.later is not null or ((a.fails > 0 or a.deferrals > 0) and a.next_at > now())
      then greatest(p.later, case when (a.fails > 0 or a.deferrals > 0) and a.next_at > now() then a.next_at end)
    else least(case when a.state <> 'closed' then a.next_at end, p.ready)
  end,
  greatest(coalesce(a.fails, 0), coalesce(p.tries, 0)),
  coalesce(a.deferrals, 0),
  (select c.until from round_claims c where c.repo = k.repo and c.number = k.number and c.until > now())
from k left join adoptions a on a.repo = k.repo and a.number = k.number left join p on p.repo = k.repo and p.number = k.number;
