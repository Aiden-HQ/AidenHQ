-- Meetings' own state in mod_meetings (the legacy ops-mcp SQLite store, without the vault): each Google Meet document
-- revision Nora registered, the meetings they were matched to with their notes, and the owner's action items filed.

-- One row per Drive document revision: its whole text as read at `version`.
create table sources (
  id text primary key,
  file_id text not null,
  version text not null,
  account text,
  title text not null,
  modified_at timestamptz not null,
  web_link text,
  content text not null,
  content_hash text not null,
  -- From the document's title: title_hint, date_hint (the owner's local date) and start_hint (an instant).
  hints jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'matched', 'needs_review', 'unmatched', 'processed', 'failed', 'superseded', 'ignored')),
  detail text,
  attempts int not null default 0,
  -- A user note given with an off-calendar resolution: who and what, in the owner's own words.
  user_note text,
  seq bigserial not null unique,
  first_seen_at timestamptz not null default now(),
  unique (file_id, content_hash)
);
create index sources_status on sources (status, seq);
create index sources_file on sources (file_id, seq);

-- The matcher's (or the owner's) decision for one revision, with the scored candidates it chose from.
create table decisions (
  source_id text primary key references sources,
  status text not null check (status in ('matched', 'needs_review', 'unmatched', 'ignored')),
  score real,
  event_id text,
  candidates jsonb not null default '[]',
  explanation text not null default '',
  decided_by text not null check (decided_by in ('matcher', 'owner'))
);

-- One meeting per calendar event occurrence (or `unscheduled:<source>` for one that was not on the calendar).
create sequence meetings_rev;
create table meetings (
  id text primary key,
  series_id text,
  title text not null,
  start_at timestamptz not null,
  end_at timestamptz not null,
  timezone text,
  attendees jsonb not null default '[]',
  html_link text,
  extraction jsonb,
  note text,
  note_hash text,
  published_at timestamptz,
  -- A published meeting that lost its last source (matched elsewhere, or ignored): its src_meetings row becomes a tombstone.
  deleted boolean not null default false,
  -- Bumped on every change: the `meetings` source reads rows past the last revision it committed.
  rev bigint not null default nextval('meetings_rev'),
  -- When `rev` last moved: the source stamps each row with it, so a note published or corrected now is news.
  changed_at timestamptz not null default now(),
  -- The revision of the publication that wrote the current note (its `publications` row); `rev` also moves for a calendar
  -- refresh or a new link, which publish nothing.
  pub_rev bigint
);
create index meetings_rev_idx on meetings (rev);

create table meeting_sources (
  meeting_id text not null references meetings,
  source_id text not null references sources,
  primary key (meeting_id, source_id)
);
create index meeting_sources_source on meeting_sources (source_id);

-- Each publication's actions, by the revision it gave the meeting: the `meeting_published` event names that revision, so
-- the actions it announced stay readable after a later publication replaces the meeting's extraction.
create table publications (
  meeting_id text not null references meetings,
  rev bigint not null,
  actions jsonb not null,
  at timestamptz not null default now(),
  primary key (meeting_id, rev)
);

-- The owner's action items Nora filed as tasks, by the action's stable key: a re-published meeting files none again.
create table actions_filed (
  meeting_id text not null references meetings,
  key text not null,
  task text not null,
  at timestamptz not null default now(),
  primary key (meeting_id, key)
);
