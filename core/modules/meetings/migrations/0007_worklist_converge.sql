-- One worklist shape on every install. 0006 shipped once destructive (skipped_files became files; sources.attempts and
-- actions_filed were dropped) and once expand-only (all three stayed for a release's rollback). The worklist code reads
-- none of them, so finish that removal where they remain and add anything a shape is missing.
-- Rows the destructive 0006 dropped cannot be restored here; skipped_files' rows are in files.
alter table files
  add column if not exists account text,
  add column if not exists title text,
  add column if not exists listed_at timestamptz,
  add column if not exists read_at timestamptz,
  add column if not exists next_at timestamptz,
  add column if not exists fails int not null default 0,
  add column if not exists claim text,
  add column if not exists claim_until timestamptz;
alter table files alter column why drop not null;
create index if not exists files_next on files (next_at) where next_at is not null;

alter table sources
  add column if not exists next_at timestamptz,
  add column if not exists fails int not null default 0,
  add column if not exists claim text,
  add column if not exists claim_until timestamptz;
create index if not exists sources_next on sources (next_at) where next_at is not null;
alter table sources drop column if exists attempts;

alter table publications
  add column if not exists filed_at timestamptz,
  add column if not exists position text,
  add column if not exists legacy boolean not null default false,
  add column if not exists next_at timestamptz,
  add column if not exists fails int not null default 0,
  add column if not exists claim text,
  add column if not exists claim_until timestamptz;
create index if not exists publications_next on publications (next_at) where next_at is not null;

drop table if exists skipped_files;
drop table if exists actions_filed;
