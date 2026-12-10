-- Notes an event delivery stored before event deliveries were database only: owed to the preview pass, which sends them once
-- (src/previews.ts `onPreviews`) and deletes their rows in the transaction that keeps its effects.
create table preview_owed (
  position text not null,
  seq integer not null,
  effect jsonb not null,
  primary key (position, seq)
);
