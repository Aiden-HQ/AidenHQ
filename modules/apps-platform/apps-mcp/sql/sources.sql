-- Shared sources (docs/design/sources.md): the roles, schemas and src_meta every source writer needs. Idempotent; apps-mcp
-- runs it as the superuser (src/warehouse-sources.ts) on the warehouse's first start, after a recreate and whenever the
-- sources list or this file (its image) changes, after a preamble that sets `aidenhq.sources`: the compiled
-- warehouse.sources list (config/points/warehouse.json), each { schema, login?, readable, extensions }.
--
-- Each writer logs in as role <schema> (member of `writers`) and owns schema <schema>; it creates its own tables and views at
-- start (src/sources.ts in its connection) and grants SELECT on its views to agents_open, which `readonly` (apps-mcp's
-- warehouse tools) reads through. A source with views is readable by every agent with warehouse read, Slack DMs and private
-- channels included (owner, 2026-11-11: Glean and the live tools already expose them); channel_type stays a column so a
-- gate can be added later. One without views (src_tasks, the board's task search) gets no agents_open grant.
-- `login` is the SCRAM verifier compile derived from the writer's secret (never the password). A source without one (its
-- secret has no value yet) is left as it is; a source that leaves the list is never dropped.

-- This session only (apps-mcp's psql): a held lock fails the run within seconds, so the loop tick ends and the next one retries
-- (the provisioner records success only after the run returns).
SET lock_timeout = '5s';
SET statement_timeout = '60s';
SET client_min_messages = warning;
DO $$
DECLARE
  s jsonb;
  r text;
  v text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agents_open') THEN CREATE ROLE agents_open NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'writers') THEN CREATE ROLE writers NOLOGIN; END IF;

  FOR s IN SELECT jsonb_array_elements(current_setting('aidenhq.sources')::jsonb) LOOP
    r := s->>'schema';
    v := s->>'login';
    IF r !~ '^src_[a-z][a-z0-9_]{0,30}$' OR r = 'src_meta' THEN RAISE EXCEPTION 'not a source schema: %', r; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      CONTINUE WHEN v IS NULL;
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L IN ROLE writers', r, v);
    ELSIF v IS NOT NULL AND v IS DISTINCT FROM (SELECT rolpassword FROM pg_authid WHERE rolname = r) THEN
      -- The same password's verifier: the writer's sessions and its next login are unaffected.
      EXECUTE format('ALTER ROLE %I PASSWORD %L', r, v);
    END IF;
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I', r, r);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', r);
    IF (s->>'readable')::boolean THEN EXECUTE format('GRANT USAGE ON SCHEMA %I TO agents_open', r);
    ELSE EXECUTE format('REVOKE USAGE ON SCHEMA %I FROM agents_open', r);
    END IF;
    IF (s->>'extensions')::boolean THEN
      -- The extensions' types and operators live in public, which init revokes from PUBLIC: only such a writer may use them.
      EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', r);
      EXECUTE format('ALTER ROLE %I SET search_path = %I, src_meta, public', r, r);
    ELSE
      EXECUTE format('REVOKE USAGE ON SCHEMA public FROM %I', r);
      EXECUTE format('ALTER ROLE %I SET search_path = %I, src_meta', r, r);
    END IF;
  END LOOP;
END $$;
SELECT set_config('aidenhq.sources', '', false);

-- pgvector, for task search (the warehouse module's search service, docs/design/task-search.md; src_tasks above).
-- The extension ships with the warehouse image: an older image still running (the app redeploys on its own schedule) skips it,
-- and task search answers "unavailable" until the new image runs and this runs again; nothing else here waits on it.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_available_extensions WHERE name = 'vector') THEN CREATE EXTENSION IF NOT EXISTS vector;
  ELSE RAISE NOTICE 'pgvector is not in this warehouse image yet: task search waits for the new image';
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS src_meta;
REVOKE ALL ON SCHEMA src_meta FROM PUBLIC;
GRANT USAGE ON SCHEMA src_meta TO writers, agents_open;

-- One sequence for every source row and change: a row's seq is bumped whenever it is written with a difference, so
-- "rows new since my cursor" is `seq > cursor` on any view.
CREATE SEQUENCE IF NOT EXISTS src_meta.seq;
GRANT USAGE ON SEQUENCE src_meta.seq TO writers;

CREATE TABLE IF NOT EXISTS src_meta.ingest_run (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  scope text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  rows integer NOT NULL DEFAULT 0,
  error text,
  commit text,
  status text
);
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS commit text;
-- A non-error marker for a scope that was not a normal pass (e.g. security's "retired": a target no longer in the
-- inventory whose replacement was scanned cleanly). status is null for a normal pass; error stays the failure signal.
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS status text;
-- A pass's counts (SourceStore.run): total = what the source reported for the scope, fetched = distinct records the pass read.
-- Recorded whenever the vendor gave a reliable total, finished or not (a failed pass keeps them null).
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS total integer;
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS fetched integer;
-- Whether the pass read its scope from its start to its end (a comparable pass). Null on rows written before this column.
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS finished boolean;
-- A gap marker's own text: what the feed may have missed. Never in error, so a gap is not a failed pass.
ALTER TABLE src_meta.ingest_run ADD COLUMN IF NOT EXISTS detail text;
CREATE INDEX IF NOT EXISTS ingest_run_source ON src_meta.ingest_run (source, finished_at DESC);
COMMENT ON TABLE src_meta.ingest_run IS 'One row per ingest pass of a source writer: source (slack, telegram, github, jira, hubspot, meetings, docs, security, app-auditor), scope (what it covered), rows written with a difference, error when it failed, commit for a repo target (the checkout''s git HEAD, so the row says which tree the pass read), status for a non-error marker (e.g. retired), total and fetched whenever the vendor gave a reliable total (finished or not; fetched below total = records missed), and finished = the pass read its scope from its start to its end (a comparable pass; null on rows written before the column existed). status = ''gap'' is a feed gap whose text is in detail; a gap is not a failure (error NULL), not retired, and the scope''s next normal pass row (status null) is its recovery. status = ''running'' is a pass''s start row, written before it runs; it is not a good or failed pass, and the pass writes its own finish row (status null) when it ends or its deadline passes.';
GRANT INSERT ON src_meta.ingest_run TO writers;
GRANT USAGE ON SEQUENCE src_meta.ingest_run_id_seq TO writers;
GRANT SELECT ON src_meta.ingest_run TO agents_open;

-- Consumer cursors (source_new / source_ack in apps-mcp), keyed by the consumer's Paperclip agent id, the view and the
-- read's filter (filter_key: '' unfiltered, else a hash of the filter), so acking a filtered read never moves the cursor of
-- another filter past rows it hasn't read; written only by apps-mcp as the superuser.
CREATE TABLE IF NOT EXISTS src_meta.cursor (
  agent_id text NOT NULL,
  view text NOT NULL,
  filter_key text NOT NULL DEFAULT '',
  seq bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, view, filter_key)
);
ALTER TABLE src_meta.cursor ADD COLUMN IF NOT EXISTS filter_key text NOT NULL DEFAULT '';
DO $$ BEGIN
  IF (SELECT array_length(conkey, 1) FROM pg_constraint WHERE conrelid = 'src_meta.cursor'::regclass AND contype = 'p') = 2 THEN
    ALTER TABLE src_meta.cursor DROP CONSTRAINT cursor_pkey, ADD PRIMARY KEY (agent_id, view, filter_key);
  END IF;
END $$;
COMMENT ON TABLE src_meta.cursor IS 'Each consumer agent''s read position (src_meta.seq) per source view and filter (filter_key '''' = unfiltered); advanced by source_ack.';
GRANT SELECT ON src_meta.cursor TO agents_open;

-- People across sources: one row per human, and each source identity (src_<source>.users) linked to one. apps-mcp
-- (modules/apps-platform/apps-mcp/src/people.ts) is the one writer: it proposes links only on an exact email match across sources,
-- never on names. Approving (or rejecting) is the librarian's (person_identity_decide); a proposal is never overwritten.
CREATE TABLE IF NOT EXISTS src_meta.person (
  person_id bigserial PRIMARY KEY,
  display_name text,
  email text UNIQUE, -- lowercased; the email that proposed this person
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS src_meta.person_identity (
  source text NOT NULL, -- a source with a users table (slack, github, jira, hubspot, ...)
  source_user_id text NOT NULL, -- that source's users.user_id
  person_id bigint NOT NULL REFERENCES src_meta.person ON DELETE CASCADE,
  confidence real NOT NULL,
  status text NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected')),
  evidence text NOT NULL,
  display_name text, -- as the source showed it when proposed
  email text,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (source, source_user_id)
);
ALTER TABLE src_meta.person_identity ADD COLUMN IF NOT EXISTS decided_by text; -- agent key that confirmed or rejected it (person_identity_decide)
ALTER TABLE src_meta.person_identity ADD COLUMN IF NOT EXISTS decision_reason text;
CREATE INDEX IF NOT EXISTS person_identity_person ON src_meta.person_identity (person_id);
CREATE OR REPLACE VIEW src_meta.people_identities AS
  SELECT p.person_id, p.display_name AS person_name, p.email AS person_email, i.source, i.source_user_id, i.display_name, i.email,
    i.status, i.confidence, i.evidence, i.proposed_at, i.decided_at, i.decided_by, i.decision_reason
  FROM src_meta.person p JOIN src_meta.person_identity i USING (person_id);
COMMENT ON VIEW src_meta.people_identities IS 'Who is who across sources: each source user id (join src_<source>.users on user_id) linked to a person. status proposed = matched on the same email in two or more sources, not yet confirmed by the librarian; approved = confirmed. Users not listed are unlinked. Never link people by name yourself.';
GRANT SELECT ON src_meta.person, src_meta.person_identity, src_meta.people_identities TO agents_open;
