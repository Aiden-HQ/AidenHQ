-- deepsec's records per repository (legacy's deepsec store): the unfixed vulnerability write-ups its scans leave, kept here and never in
-- the repo. `data` is the base64 text of a gzipped { records: { path: record }, gone: { path: scan time } }; each deepsec check is handed
-- it as an input and its changed records are laid over it when the check ends (src/deepsec-store.ts).
create table deepsec_records (
  repo text primary key,
  data text not null,
  updated_at timestamptz not null default now()
);
