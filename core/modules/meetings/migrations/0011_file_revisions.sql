-- A Drive file is owed by revision identity, not by a log time a replay can move: the revision its last drive_file
-- announcement named, and the revision drive_read_file last returned.
alter table files
  add column if not exists listed_revision text,
  add column if not exists read_revision text,
  -- When the newest announcement was recorded: a read confirms a mixed-domain announcement only if it started after this.
  add column if not exists announced_at timestamptz;

-- Whether two revisions can be ordered: a Drive version and a modified time are different domains, so a mix is unknown.
create or replace function revision_comparable(listed text, read text) returns boolean
language sql immutable as $$
  select case
    when listed is null or read is null or listed = read then true
    when (listed ~ '^[0-9]+$') <> (read ~ '^[0-9]+$') then false
    when (listed ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$')
      <> (read ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$') then false
    else true
  end
$$;

-- Whether an announced revision is newer than the revision last read: versions numerically, times chronologically, opaque
-- ids in order. A mixed pair is not provably older, so a confirming read is due and register settles it at the revision read.
create or replace function revision_newer(listed text, read text) returns boolean
language sql immutable as $$
  select case
    when listed is null or read is null or listed = read then false
    when not mod_meetings.revision_comparable(listed, read) then true
    when listed ~ '^[0-9]+$' then listed::numeric > read::numeric
    when listed ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      then listed::timestamptz > read::timestamptz
    else listed > read
  end
$$;

-- A row read at its last announcement is settled at the revision its newest source holds. A row whose listing came after
-- that read is the legacy-unknown state (a genuinely newer announcement, or a replay's log time): its revision columns stay
-- null, so the next claim reads Drive and settles it at the current revision rather than dropping a real change.
with latest as (
  select distinct on (file_id) file_id, version from sources order by file_id, seq desc
)
update files f
set read_revision = latest.version,
    listed_revision = latest.version,
    announced_at = f.read_at,
    next_at = null,
    claim = null,
    claim_until = null
from latest
where latest.file_id = f.file_id
  and f.read_at is not null
  and f.why is null
  and (f.listed_at is null or f.listed_at <= f.read_at);

update files
set next_at = '-infinity',
    claim = null,
    claim_until = null
where read_at is not null
  and listed_at > read_at;
