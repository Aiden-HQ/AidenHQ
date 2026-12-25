-- Agent services (request policies): what a conversation with someone other than the owner may cause. Every row today is
-- unbound (null policy); the owning lanes write these tables. Kinds: core/src/kinds/request.ts.

-- One per (conversation, agent, principal, offer) for a bound root; a background policy per filing or note; a child's is
-- derived (depth 1, same root, no reply).
create table core.request_policies (
  workspace_id uuid not null references core.workspaces(id),
  id uuid not null default gen_random_uuid(),
  root_id uuid not null,
  parent_id uuid,
  depth smallint not null,
  kind text not null check (kind in ('service', 'represent', 'background')),
  provenance text not null check (provenance in ('claim', 'filing', 'note', 'derived')),
  principal jsonb not null,
  agent_id uuid not null,
  offer text,
  offer_version integer,
  uses jsonb not null default '[]',
  gate text not null default 'none' check (gate in ('none', 'useful')),
  context text not null default 'conversation' check (context in ('conversation', 'asker')),
  conversation text,
  budget_sender text not null,
  budget_conversation text,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents(workspace_id, id),
  foreign key (workspace_id, root_id) references core.request_policies(workspace_id, id),
  foreign key (workspace_id, parent_id) references core.request_policies(workspace_id, id),
  check (depth in (0, 1)),
  check ((depth = 0 and parent_id is null and root_id = id) or (depth = 1 and parent_id is not null and root_id <> id)),
  check ((offer is null) = (offer_version is null)),
  check (kind = 'background' or offer is not null)
);
create unique index request_policies_bound on core.request_policies (workspace_id, conversation, agent_id, (principal->'subject'), offer) nulls not distinct
  where depth = 0 and kind <> 'background' and revoked_at is null;
create index request_policies_agent on core.request_policies (workspace_id, agent_id) where revoked_at is null;

-- One source message from someone other than the owner, after deduplication across doors (`ns|object`).
create table core.asks (
  workspace_id uuid not null references core.workspaces(id),
  id uuid not null default gen_random_uuid(),
  key text not null,
  first_position bigint not null,
  policy_id uuid,
  principal jsonb not null,
  conversation text not null,
  message text not null,
  at timestamptz not null,
  reply_state text not null default 'open' check (reply_state in ('open', 'reserved', 'sent', 'unknown', 'dropped')),
  reply_effect text,
  reserved_at timestamptz,
  primary key (workspace_id, id),
  unique (workspace_id, key),
  foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  -- A reply in flight or sent is owned by its write's effect key.
  check (reply_state not in ('reserved', 'sent', 'unknown') or (reply_effect is not null and reserved_at is not null))
);

-- One consequential action per ask, owned by the write that makes it.
create table core.request_actions (
  workspace_id uuid not null references core.workspaces(id),
  id uuid not null default gen_random_uuid(),
  ask_id uuid not null,
  effect_key text not null,
  capability text not null,
  version integer not null,
  resource text not null,
  transition text not null,
  args_digest text not null,
  state text not null default 'reserved' check (state in ('reserved', 'done', 'failed', 'unknown')),
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, ask_id),
  foreign key (workspace_id, ask_id) references core.asks(workspace_id, id)
);

-- What a bound run was given, by a stable id (a digest of policy, capability, resource and the call's effect key).
create table core.request_releases (
  workspace_id uuid not null references core.workspaces(id),
  id text not null,
  policy_id uuid not null,
  attempt_id text,
  capability text not null,
  version integer not null,
  resource text not null,
  tier text not null check (tier in ('team', 'anyone')),
  recipients text[],
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id)
);
create index request_releases_policy on core.request_releases (workspace_id, policy_id);

-- The conversation's members as fetched when an ask was admitted, one row per member, for the audience check.
create table core.ask_audiences (
  workspace_id uuid not null references core.workspaces(id),
  policy_id uuid not null,
  ask_id uuid not null,
  issuer text not null,
  subject text not null,
  is_agent boolean not null default false,
  fetched_at timestamptz not null default now(),
  primary key (workspace_id, ask_id, issuer, subject),
  foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  foreign key (workspace_id, ask_id) references core.asks(workspace_id, id)
);
create index ask_audiences_policy on core.ask_audiences (workspace_id, policy_id, fetched_at desc);

-- What the verified identity source last said about a person: member or guest, org and email. Team status joins on it.
create table core.principal_facts (
  workspace_id uuid not null references core.workspaces(id),
  issuer text not null,
  subject text not null,
  member boolean not null default false,
  guest boolean not null default false,
  org text,
  email text,
  verified_at timestamptz not null,
  primary key (workspace_id, issuer, subject)
);

-- Every admission, call, delivery, gate and limit decision (each refusal is one).
create table core.request_decisions (
  workspace_id uuid not null references core.workspaces(id),
  id uuid not null default gen_random_uuid(),
  policy_id uuid,
  ask_id uuid,
  stage text not null check (stage in ('admit', 'call', 'deliver', 'gate', 'limit')),
  outcome text not null check (outcome in ('allowed', 'refused')),
  code text,
  detail text,
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  foreign key (workspace_id, ask_id) references core.asks(workspace_id, id)
);
create index request_decisions_policy on core.request_decisions (workspace_id, policy_id, at);
create index request_decisions_at on core.request_decisions (workspace_id, at);

-- The durable counts limits read before inference: one `call` row per logical tool effect of a policy.
create table core.request_usage (
  workspace_id uuid not null references core.workspaces(id),
  id uuid not null default gen_random_uuid(),
  at timestamptz not null default now(),
  sender text not null,
  conversation text,
  policy_id uuid,
  kind text not null check (kind in ('turn', 'route', 'call')),
  effect_key text,
  primary key (workspace_id, id),
  foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  check (kind <> 'call' or (policy_id is not null and effect_key is not null))
);
create unique index request_usage_call on core.request_usage (workspace_id, policy_id, effect_key) where kind = 'call';
create index request_usage_sender on core.request_usage (workspace_id, sender, at);
create index request_usage_conversation on core.request_usage (workspace_id, conversation, at) where conversation is not null;

-- Each agent's declared offers as loaded (module ceilings); `seen`: when this install first saw this version.
create table core.offers (
  workspace_id uuid not null references core.workspaces(id),
  agent_id uuid not null,
  offer text not null,
  version integer not null,
  module text not null,
  when_ text not null check (when_ in ('addressed', 'owner_addressed')),
  to_ text not null check (to_ in ('team', 'anyone')),
  brief text not null,
  gate text not null check (gate in ('none', 'useful')),
  context text not null check (context in ('conversation', 'asker')),
  uses jsonb not null default '{}',
  seen timestamptz not null default now(),
  primary key (workspace_id, agent_id, offer),
  foreign key (workspace_id, agent_id) references core.agents(workspace_id, id)
);

-- Provenance: the policy (and the ask it answers) rides on every row a conversation causes. Null = unbound.
alter table core.inputs add column policy_id uuid, add column ask_id uuid,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  add foreign key (workspace_id, ask_id) references core.asks(workspace_id, id);
alter table core.work_items add column policy_id uuid, add column ask_id uuid,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  add foreign key (workspace_id, ask_id) references core.asks(workspace_id, id);
alter table core.attempts add column policy_id uuid, add column ask_id uuid,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  add foreign key (workspace_id, ask_id) references core.asks(workspace_id, id);
alter table core.writes add column policy_id uuid, add column ask_id uuid, add column capability_version integer,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  add foreign key (workspace_id, ask_id) references core.asks(workspace_id, id);
alter table core.tasks add column policy_id uuid, add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id);
alter table core.wakes add column policy_id uuid, add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id);
alter table core.spend add column policy_id uuid, add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id);
-- The outsider spend share sums attributed rows by day.
create index spend_policy on core.spend (workspace_id, at) where policy_id is not null;

-- A claim is a summons (case 3) or the representative's (case 1), and names whose it is; `denied` is terminal. The open-claim
-- index per principal is added beside today's one-per-agent index, which an older kernel (a rollback) still infers: the
-- release that first opens two people's claims on one conversation and agent drops the older index.
alter table core.summon_claims add column kind text not null default 'summon' check (kind in ('summon', 'represent')),
  add column principal text, add column policy_id uuid,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id);
alter table core.summon_claims drop constraint summon_claims_state_check,
  add constraint summon_claims_state_check check (state in ('pending', 'filed', 'released', 'closed', 'denied'));
create unique index summon_claims_open_principal on core.summon_claims (workspace_id, connection, conversation, agent_id, (coalesce(principal, '')))
  where state in ('pending', 'filed');

-- From the manifest: a tool's outside capability, where its writes can be seen, and whether a read fetches arbitrary addresses.
alter table core.tools add column outside jsonb, add column visibility text check (visibility in ('workspace', 'external', 'person')),
  add column egress boolean not null default false;
