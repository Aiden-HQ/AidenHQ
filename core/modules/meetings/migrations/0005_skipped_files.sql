-- Drive files refused for good (a 404, a 403 that is no rate limit, an unsupported type), as of when: the scan lists them again only once Drive changes them.
create table skipped_files (
  file_id text primary key,
  skipped_at timestamptz not null,
  why text not null
);
