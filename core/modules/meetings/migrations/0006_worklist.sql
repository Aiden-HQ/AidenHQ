-- One worklist shape (C3): every row that owes work has `next_at` (null: nothing owed), `fails`, and a claim that expires.
-- A Drive file the module was told about is a row of `files` (the former skipped_files, widened): due while Drive has a
-- newer `listed_at` than `read_at`; a refusal for good retries after a day, so a permission repair recovers.
alter table skipped_files rename to files;
alter table files
  add column account text,
  add column title text,
  add column listed_at timestamptz,
  add column read_at timestamptz,
  add column next_at timestamptz,
  add column fails int not null default 0,
  add column claim text,
  add column claim_until timestamptz;
update files set read_at = skipped_at, next_at = skipped_at + interval '24 hours';
alter table files drop column skipped_at;
-- A file with nothing wrong has no reason; the column held a refusal's.
alter table files alter column why drop not null;
create index files_next on files (next_at) where next_at is not null;

-- A source revision that waits for matching or publishing is owed with a backoff, never given up on after N tries.
alter table sources
  add column next_at timestamptz,
  add column fails int not null default 0,
  add column claim text,
  add column claim_until timestamptz;
update sources set next_at = '-infinity' where status in ('pending', 'matched', 'unmatched', 'failed');
alter table sources drop column attempts;
create index sources_next on sources (next_at) where next_at is not null;

-- A publication's actions are filed as tasks by code: owed until the core shows every key. Publications made before this
-- migration are `legacy`: they file only the owner's own actions (their extraction predates `mine`), never others' commitments.
alter table publications
  add column filed_at timestamptz,
  add column position text,
  add column legacy boolean not null default false,
  add column next_at timestamptz,
  add column fails int not null default 0,
  add column claim text,
  add column claim_until timestamptz;
update publications set legacy = true, next_at = '-infinity';
create index publications_next on publications (next_at) where next_at is not null;

-- The core's filing keys replace this table (the carry-forward is #4080's).
drop table actions_filed;
