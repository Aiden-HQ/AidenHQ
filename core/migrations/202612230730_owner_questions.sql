-- A short question an official module asks the owner, with up to three buttons and a deadline (`owner.question`). It is answered
-- once, by the owner, while it is open; its end is the module's `question.outcome` event. `task_id`: the lead agent's chat, where
-- the Board shows it. `settled_at`: when the message that asked it, on a phone or in Telegram, was made to say how it ended;
-- `settle_after`: when to try that again after a send that failed.
create table core.owner_questions (
  workspace_id uuid not null references core.workspaces(id) on delete cascade,
  id uuid not null,
  module text not null,
  key text not null,
  task_id uuid not null,
  text text not null,
  quote text,
  options text[] not null check (cardinality(options) between 1 and 3),
  state text not null default 'open' check (state in ('open', 'answered', 'expired', 'withdrawn')),
  answer text check ((answer is not null) = (state = 'answered')),
  answered_by jsonb,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  ended_at timestamptz check ((ended_at is null) = (state = 'open')),
  settled_at timestamptz,
  settle_after timestamptz,
  primary key (workspace_id, id),
  unique (workspace_id, module, key),
  foreign key (workspace_id, task_id) references core.tasks(workspace_id, id) on delete cascade
);
create index owner_questions_task on core.owner_questions (workspace_id, task_id, created_at);
create index owner_questions_live on core.owner_questions (workspace_id, expires_at) where state = 'open' or settled_at is null;
