-- Open Loops' one table: the scheduling and evidence state of each obligation (a `waiting-on` task someone owes the owner).
-- Closure is the task's status; a row of a closed task is kept 90 days, then pruned in batches.
create table obligations (
  task_id text primary key,
  number int not null,
  key text not null,
  -- Where the ask came from: its connection and conversation (so a reply is found and a chase goes back there), when and who.
  conn text,
  account text,
  resource text,
  conv text,
  thread text,
  url text,
  party_name text,
  party_addr text,
  asked_at timestamptz not null default now(),
  due_at timestamptz,
  -- The worklist: due when `next_at` has come and no live claim holds the row; `rev` moves on new evidence, so an older run's answer is refused.
  next_at timestamptz,
  fails int not null default 0,
  claim text,
  claim_until timestamptz,
  rev int not null default 0,
  -- References to what arrived since (never message text): [{at, by, kind, item}].
  evidence jsonb not null default '[]',
  judged_at timestamptz,
  chased_at timestamptz,
  -- A judged `delivered` the dispatcher turns into the task's close; a thread read that failed this claim forbids a chase.
  decision jsonb,
  read_failed text,
  unaddressable text,
  noted boolean not null default false,
  closed_at timestamptz,
  seq bigserial
);
-- The key names one open obligation; a producer may file the same key again once its task is closed.
create unique index obligations_key on obligations (key) where closed_at is null;
create index obligations_conv on obligations (conv) where closed_at is null;
create index obligations_next on obligations (next_at) where next_at is not null;
create index obligations_closed on obligations (closed_at) where closed_at is not null;
