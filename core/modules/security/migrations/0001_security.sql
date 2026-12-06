-- Security's own state in mod_security. `findings` is the truth of what the scans found; the `security` source mirrors
-- it into src_security (the read model agents query), and `seq` is the mirror's cursor.
create sequence seq;

create table findings (
  target text not null,
  package text not null,
  version text not null,
  vuln_id text not null,
  tool text not null default 'grype',
  finding_id text not null unique,
  target_kind text not null,
  pkg_type text,
  purl text,
  locations text[] not null default '{}',
  severity text not null,
  cvss real,
  fixed_version text,
  fix_state text,
  aliases text[] not null default '{}',
  title text,
  description text,
  url text,
  present boolean not null default true,
  resolved_at timestamptz,
  resolved_reason text,
  out_of_scope_reason text,
  last_seen timestamptz not null default now(),
  kev boolean,
  kev_added date,
  epss real,
  epss_percentile real,
  -- Security Watch's review of this finding as it stood (at_*): it holds only while the finding is unchanged.
  verdict text check (verdict in ('confirmed', 'not-affected')),
  verdict_reason text,
  verdict_by text,
  verdict_at timestamptz,
  at_severity text,
  at_fixed_version text,
  at_fix_state text,
  at_present boolean,
  first_seen_at timestamptz not null default now(),
  seq bigint not null default nextval('seq'),
  primary key (target, package, version, vuln_id)
);
create index findings_seq on findings (seq);
create index findings_present on findings (target, tool) where present;

-- Cloudflare Zero Wire briefings on critical CVEs.
create table zerowire (
  guid text primary key,
  title text,
  url text,
  published timestamptz,
  summary text,
  cves text[] not null default '{}',
  exploitation text,
  seq bigint not null default nextval('seq')
);
create index zerowire_seq on zerowire (seq);

-- One row per recorded scan pass: what it wrote and why it failed or what it left unverified.
create table passes (
  id bigserial primary key,
  recorded_at timestamptz not null default now(),
  finished_at timestamptz,
  written integer not null,
  failure text,
  notes text[] not null default '{}'
);

-- A finding that already has its fix task, so a replayed batch or a changed row files nothing twice.
create table filed (
  finding_id text primary key,
  at timestamptz not null default now()
);

-- The Red Teamer's reports, each with its proof of concept: the finding itself, never a patch.
create table reports (
  id bigserial primary key,
  recorded_at timestamptz not null default now(),
  target text not null,
  severity text not null check (severity in ('critical', 'high', 'medium', 'low')),
  title text not null,
  proof text not null,
  impact text not null,
  suggested_fix text
);
