-- The Gmail `Aiden` label a closed task's thread loses is a call, made by the work pass: the task event's handler (database
-- work only) records each owed clear here, and `source` is that event's position, the authority the call acts with (`of`).
create table label_clears (
  seq bigserial primary key,
  source text not null,
  thread_id text not null,
  account text,
  unique (source, thread_id)
);
