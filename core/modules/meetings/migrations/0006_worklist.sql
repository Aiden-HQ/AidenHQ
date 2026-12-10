-- One worklist shape (C3): every row that owes work has `next_at` (null: nothing owed), `fails`, and a claim that expires.
-- Expand only: this release adds what the new code reads and stops writing what it replaces; `skipped_files`,
-- `sources.attempts` and `actions_filed` stay for a worker rolled back to the last release, and a later migration drops them.

-- A Drive file the module was told about: due while Drive has a newer `listed_at` than `read_at`; a refusal for good retries
-- after a day, so a permission repair recovers. It starts from what `skipped_files` held (a refusal, as of when).
create table files (
  file_id text primary key,
  account text,
  title text,
  listed_at timestamptz,
  read_at timestamptz,
  why text,
  next_at timestamptz,
  fails int not null default 0,
  claim text,
  claim_until timestamptz
);
insert into files (file_id, read_at, why, next_at) select file_id, skipped_at, why, skipped_at + interval '24 hours' from skipped_files;
create index files_next on files (next_at) where next_at is not null;

-- A source revision that waits for matching or publishing is owed with a backoff, never given up on after N tries.
alter table sources
  add column next_at timestamptz,
  add column fails int not null default 0,
  add column claim text,
  add column claim_until timestamptz;
update sources set next_at = '-infinity' where status in ('pending', 'matched', 'unmatched', 'failed');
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
