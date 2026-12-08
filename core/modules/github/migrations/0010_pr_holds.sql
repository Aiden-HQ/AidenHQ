-- The pull requests whose `ship:stop` label `pr_hold` put on, with the task that did: a later `hold: false` lifts only a label recorded here
-- (one a person put on stays theirs). Recorded once GitHub confirmed the label; cleared once it is lifted.
create table pr_holds (
  repo text not null,
  number integer not null,
  task_id uuid not null,
  held_at timestamptz not null default now(),
  primary key (repo, number)
);
