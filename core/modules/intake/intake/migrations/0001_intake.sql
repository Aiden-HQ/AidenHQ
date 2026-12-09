-- Intake's own state in mod_intake. The legacy outbox is gone: every write Intake owes is a keyed effect its subscriber
-- returns, applied with the subscription's checkpoint.

-- The owner's and learned rules (module rules are read from the intake.rules point, builtin ones are code).
create table rules (
  id bigserial primary key,
  origin text not null check (origin in ('owner', 'learned')),
  match jsonb not null,
  action text not null,
  key text,
  name text,
  source text not null unique,
  at timestamptz not null default now()
);

-- Conversation -> the owner task that tracks it.
create table markers (
  conv text primary key,
  task text not null,
  key text,
  author text,
  account text,
  name text,
  open boolean not null default true,
  at timestamptz not null default now()
);
create index markers_task on markers (task);

-- Items the agent acts on: `judge` items wait for its outcome; `route` and `close` items carry what code decided.
create table items (
  id text primary key,
  -- The queue's order and its page cursor: lossless, unlike a timestamp round-tripped through a client.
  seq bigserial not null unique,
  conv text not null,
  ev jsonb not null,
  hint jsonb,
  low boolean not null default false,
  -- The event carried the owner's authority (the kernel attested its sender): only then may an owner-authority run act on it.
  owner boolean not null default false,
  state text not null default 'queued' check (state in ('queued', 'decided', 'dropped')),
  outcome text,
  -- The run reading an item holds it for 30 minutes, so two parallel runs never file the same one.
  claim text,
  claim_at timestamptz,
  at timestamptz not null default now()
);
create index items_state on items (state, at);
create index items_conv on items (conv);

-- Every object settled once, with its outcome and the rule that settled it (the page's counts and each rule's hits).
create table processed (
  object text primary key,
  action text not null,
  rule text,
  -- A rule that matched but couldn't route to its teammate: { target, reason }.
  missed jsonb,
  at timestamptz not null default now()
);
create index processed_rule on processed (rule);

-- Bot replies by conversation: never judged, but they answer a later ask in their thread.
create table replies (id text primary key, conv text not null, ev jsonb not null, at timestamptz not null default now());
create index replies_conv on replies (conv);

-- The agent's outcomes per narrow key (a sender or a channel), for learned rules.
create table decisions (item text not null, key text not null, outcome text not null, at timestamptz not null default now(), seq bigserial not null, primary key (item, key));
create index decisions_key on decisions (key, at);

-- Each source's day 0: its first event, when its run was last asked for, and when the agent took it.
create table day0 (connection text primary key, first timestamptz not null, asked timestamptz not null default now(), done timestamptz);

-- A learned-rule proposal per key; an undone or refused one is proposed again only from decisions after `after`.
create table proposals (key text primary key, state text not null check (state in ('proposed', 'active', 'dropped')), after timestamptz not null default now());

-- Each delivered event's effects, written with its rows: a re-run of a batch returns them again, never new ones.
create table deliveries (handler text not null, position text not null, effects jsonb not null, at timestamptz not null default now(), primary key (handler, position));

-- A conversation a rule already filed for a teammate: one filing per conversation.
create table routed (marker text primary key, agent text not null, at timestamptz not null default now());

-- A rule Intake would not accept, with why (a teammate that can't take the sender's items): shown on Intake's page.
create table rejections (source text primary key, key text not null, target text not null, reason text not null, at timestamptz not null default now());

-- A filed task's number and id, from the core's task events: notes name the id, agents and markers the number.
create table tasks (number text primary key, id uuid not null);
