-- A chat made for one source conversation (a Slack thread) names it: the conversation key the source route uses, and the
-- channel, thread root and entry point it names, so its answer goes back there and the Board links to it. `agents.chat_task`
-- stays the DM's main-timeline chat; a chat without a `conversation` is a Board chat or that one.
alter table core.tasks
  add column conversation text,
  add column conversation_channel text,
  add column conversation_thread text,
  add column conversation_url text;
-- Two messages in one thread at once make one chat: the partial unique index settles them. A conversation is one chat per
-- agent (two agents addressed in one thread keep their own context).
create unique index tasks_one_conversation on core.tasks (workspace_id, chat_agent, conversation) where conversation is not null;

-- A reply's destination when the owner asked in a thread: the channel and thread root the chat's answer goes to.
alter table core.notices
  add column to_channel text,
  add column to_thread text,
  add column to_entry text;
