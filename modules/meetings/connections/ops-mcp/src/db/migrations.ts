// Numbered, append-only migrations. Never edit a migration that has shipped.
export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE sources (
  id                TEXT PRIMARY KEY,
  source_type       TEXT NOT NULL CHECK (source_type IN ('local_transcript', 'google_drive', 'manual')),
  external_id       TEXT NOT NULL,           -- canonical path or provider file ID
  path              TEXT,
  content_hash      TEXT NOT NULL,           -- sha256 hex
  size              INTEGER,
  revision          INTEGER NOT NULL,        -- 1-based per (source_type, external_id)
  previous_source_id TEXT REFERENCES sources(id),
  created_at        TEXT,
  modified_at       TEXT,
  first_seen_at     TEXT NOT NULL,
  last_processed_at TEXT,
  status            TEXT NOT NULL,
  status_detail     TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  UNIQUE (source_type, external_id, content_hash)
);
CREATE INDEX sources_status ON sources(status);
CREATE INDEX sources_external ON sources(source_type, external_id, revision);

CREATE TABLE meetings (
  id                  TEXT PRIMARY KEY,
  calendar_provider   TEXT NOT NULL,
  calendar_event_id   TEXT NOT NULL,
  calendar_series_id  TEXT,
  title               TEXT NOT NULL,
  start_at            TEXT NOT NULL,         -- UTC ISO-8601
  end_at              TEXT NOT NULL,         -- UTC ISO-8601
  timezone            TEXT,                  -- event's source timezone
  attendees_json      TEXT NOT NULL DEFAULT '[]',
  match_score         REAL,
  match_status        TEXT NOT NULL CHECK (match_status IN ('matched', 'needs_review', 'unmatched', 'ignored')),
  canonical_note_path TEXT,
  canonical_note_hash TEXT,                  -- hash of the note as last written by us
  extraction_hash     TEXT,
  extraction_json     TEXT,                  -- last validated extraction, reused on retry
  html_link           TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (calendar_provider, calendar_event_id)
);

CREATE TABLE meeting_sources (
  meeting_id TEXT NOT NULL REFERENCES meetings(id),
  source_id  TEXT NOT NULL REFERENCES sources(id),
  linked_at  TEXT NOT NULL,
  link_method TEXT NOT NULL,                 -- auto | manual | carried_forward
  PRIMARY KEY (meeting_id, source_id)
);

CREATE TABLE meeting_targets (
  meeting_id         TEXT NOT NULL REFERENCES meetings(id),
  obsidian_path      TEXT NOT NULL,
  routing_method     TEXT NOT NULL,          -- rule | memory_series | memory_title | topic | manual
  routing_confidence REAL NOT NULL,
  write_status       TEXT NOT NULL,          -- written | exists | obsidian_write_pending | conflict
  written_at         TEXT,
  PRIMARY KEY (meeting_id, obsidian_path)
);

CREATE TABLE match_decisions (
  source_id        TEXT PRIMARY KEY REFERENCES sources(id),
  status           TEXT NOT NULL CHECK (status IN ('matched', 'needs_review', 'unmatched', 'ignored')),
  score            REAL,
  chosen_event_id  TEXT,
  components_json  TEXT NOT NULL DEFAULT '{}',
  explanation      TEXT NOT NULL DEFAULT '',
  candidates_json  TEXT NOT NULL DEFAULT '[]',  -- scored candidate snapshot (incl. event data)
  decided_by       TEXT NOT NULL,              -- matcher | user
  review_issue_id  TEXT,
  decided_at       TEXT NOT NULL
);

CREATE TABLE sync_cursors (
  name       TEXT PRIMARY KEY,
  cursor     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE routing_memory (
  key_type     TEXT NOT NULL CHECK (key_type IN ('series', 'title')),
  key          TEXT NOT NULL,
  target       TEXT NOT NULL,                -- vault path, or '' for "no target"
  confirmed_at TEXT NOT NULL,
  PRIMARY KEY (key_type, key, target)
);

CREATE TABLE processing_runs (
  id          TEXT PRIMARY KEY,
  tool        TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL,                 -- running | ok | error
  source_ids  TEXT NOT NULL DEFAULT '[]',
  detail_json TEXT NOT NULL DEFAULT '{}'
);

-- Idempotency for Paperclip tasks created by ops-mcp.
CREATE TABLE external_tasks (
  marker       TEXT PRIMARY KEY,             -- e.g. meeting:<event>:action:<hash>
  kind         TEXT NOT NULL,                -- action | meeting_review | routing_review | conflict | system
  issue_id     TEXT,                         -- NULL while creation is pending
  issue_ref    TEXT,                         -- human identifier, e.g. PEN-12
  status       TEXT NOT NULL,                -- open | resolved | pending_create
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE drive_registrations (
  file_id    TEXT NOT NULL,                 -- Drive file ID
  revision   TEXT NOT NULL,                 -- the file's version (or modifiedTime) the pages belong to
  content    TEXT NOT NULL,                 -- the pages received so far, in order
  complete   INTEGER NOT NULL DEFAULT 0,    -- 1 once the last page arrived
  updated_at TEXT NOT NULL,
  PRIMARY KEY (file_id, revision)
);
`,
  },
  {
    // When the row's extraction was last stored. `updated_at` moves on any touch (a link, a note
    // adoption), so folding two rows for one document needs the extraction's own time. Nullable, so
    // existing tables upgrade in place; a null timestamp falls back to `updated_at`.
    version: 3,
    sql: `
ALTER TABLE meetings ADD COLUMN extraction_at TEXT;
`,
  },
  {
    // The Meeting Log entry a publish actually appended to each target. A later republish keeps the first entry
    // (`appendUnderHeading` reports `exists`), so removing a corrected match's entry must compare against the text
    // that is there, not against a fresh render of a newer extraction.
    version: 4,
    sql: `
ALTER TABLE meeting_targets ADD COLUMN entry_text TEXT;
`,
  },
  {
    // A Drive revision carried forward to its previous revision's meeting may be a later occurrence of a
    // recurring meeting that reuses one document: it goes back to pending, so the next scan matches it again.
    // A revision published while the vault was down (`obsidian_write_pending`) stored its extraction on the
    // earlier occurrence's meeting. Keep that extraction on the source instead, so the reset revision still
    // has it for a vault retry; re-matching sends it to its own occurrence rather than over the earlier note.
    version: 5,
    sql: `
CREATE TEMP TABLE recheck AS
  SELECT s.id AS source_id, ms.meeting_id
  FROM sources s JOIN meeting_sources ms ON ms.source_id = s.id
  WHERE s.source_type = 'google_drive' AND ms.link_method = 'carried_forward' AND s.status NOT IN ('processed', 'superseded', 'ignored');
UPDATE sources
   SET metadata_json = json_set(metadata_json, '$.pending_extraction', json_object(
         'extraction', (SELECT json(m.extraction_json) FROM meetings m JOIN recheck r ON r.meeting_id = m.id WHERE r.source_id = sources.id),
         'hash', (SELECT m.extraction_hash FROM meetings m JOIN recheck r ON r.meeting_id = m.id WHERE r.source_id = sources.id)))
 WHERE id IN (SELECT source_id FROM recheck)
   AND status = 'obsidian_write_pending'
   AND EXISTS (SELECT 1 FROM meetings m JOIN recheck r ON r.meeting_id = m.id WHERE r.source_id = sources.id AND m.extraction_json IS NOT NULL);
UPDATE meetings
   SET extraction_json = NULL, extraction_hash = NULL, extraction_at = NULL
 WHERE canonical_note_path IS NOT NULL
   AND id IN (SELECT r.meeting_id FROM recheck r JOIN sources s ON s.id = r.source_id
              WHERE s.status = 'obsidian_write_pending'
                AND json_extract(s.metadata_json, '$.pending_extraction.extraction') IS NOT NULL);
DELETE FROM meeting_sources WHERE source_id IN (SELECT source_id FROM recheck);
DELETE FROM match_decisions WHERE source_id IN (SELECT source_id FROM recheck);
UPDATE sources SET status = 'pending', status_detail = NULL, attempts = 0 WHERE id IN (SELECT source_id FROM recheck);
DROP TABLE recheck;
`,
  },
  {
    // Drive documents are read whole by ops-mcp itself (drive.ts): only complete texts are kept.
    version: 6,
    sql: `
DELETE FROM drive_registrations WHERE complete = 0;
ALTER TABLE drive_registrations DROP COLUMN complete;
`,
  },
];
