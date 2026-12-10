-- Resolved findings older than 90 days leave the store (src/record.ts) and the mirror: each deletion is kept here, ordered by
-- `seq` with the findings, until the mirror's cursor has passed it.
create table purged (
  target text not null,
  package text not null,
  version text not null,
  vuln_id text not null,
  seq bigint not null default nextval('seq')
);
create index purged_seq on purged (seq);
create index findings_resolved on findings (resolved_at) where not present and out_of_scope_reason is null;
