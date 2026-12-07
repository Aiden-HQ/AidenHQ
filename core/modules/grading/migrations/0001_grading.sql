-- One grade per closed task, in Grading's own schema. Keyed by the task's number: a replayed event changes nothing.
create table grades (
  task integer primary key,
  verdict text not null check (verdict in ('met', 'unmet')),
  reason text not null,
  agent text not null,
  at timestamptz not null default now()
);
