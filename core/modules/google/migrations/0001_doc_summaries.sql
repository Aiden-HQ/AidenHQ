-- The short summaries of the owner's Docs and Slides that the doc-summaries routine writes: a pointer for finding a
-- document, never evidence. One row per file, for the revision it was made from.
create table doc_summaries (
  file_id text primary key,
  account text not null,
  title text not null,
  mime text not null,
  revision timestamptz not null,
  summary text not null,
  task uuid,
  summarized_at timestamptz not null default now()
);
-- What readers see: the summary and the revision it describes.
create view summaries as select file_id, account, title, mime, revision, summary, summarized_at from doc_summaries;
