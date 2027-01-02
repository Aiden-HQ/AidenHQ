# Shared sources and the warehouse

Each external system (Slack, GitHub, Jira, HubSpot, Drive, meeting notes, security findings) is ingested once into the shared
warehouse (Postgres). Every agent that needs that data reads rows that are new since its own cursor, instead of re-crawling the
live system. Ingest is code only; judgment about the rows stays with each consumer. One stored copy per source means a live
feed (such as the Slack event queue) is never drained by one consumer, bot posts and edits are kept, and backfilled items never
look like recent changes.

## Writers

Each source has exactly one writer, contributed by its module: the module declares its `sources:` (tables and views, validated
before any SQL), and the kernel's source runner (`core/src/sources`, ADR 0017) owns the cursors, repair, history and store. A
module holds no database credentials. A table's plain projection (`Table.view`) and the source's `changes` view (`SourceDecl.changes`) are
derived from the declaration, so a column added to `cols` is in its view; `views` stays for joins and aggregates. Each `src_<x>` schema is owned by its own login, which runs all of the module's DDL and view
SQL, and the views are read by `agents_open` (and by app logins granted per source). A source that leaves the list keeps its
role and data. A fresh install sees an empty warehouse until each source module is connected.

Apps read a source only by declaring it (registry `sources: [github]`, needs `database: warehouse`): a NOLOGIN read role
`read_<schema>` per readable source holds USAGE on the schema and SELECT on exactly the relations `agents_open` can read, and
each declaring app's (and preview's) login is made a member of it. A name that isn't a readable source is refused.

| Schema | Module | Covers |
|---|---|---|
| `src_slack` | slack | Every Slack workspace the owner connected, each row keyed by its workspace (`team_id`). Live messages come over Socket Mode (or the signed HTTP route) for the bot's workspace, once the owner has signed in to that workspace (a bot token alone stores nothing; the bot's own `auth.test` gives its team, and the owner's sign-in gives its domain), before any filtering: bot posts, thread replies, edits (a new revision; the old text goes to the change log), deletes (tombstones that keep no copy of the text). A socket that reconnects (other than a refresh Slack asked for), or a delivery that could not be stored and names no conversation, owes the pins and the conversations active in the last week; a quieter conversation reads the gap at its next poll. The read back of a gap takes a conversation's history from at least a week back, so a reply in a thread begun before the gap is read whether or not the owner is in the thread; a thread begun more than a week ago is read back only when the owner is in it. A read-back or weekly sweep reads only stored threads whose root is older than its window (the most recently active first, continued across bounded pages), counts every thread checked against its page's work bound, and never probes stored top-level messages; a first reply to a stored root that had none yet is found by the poll's weekly re-read. The poll is a backstop and the only feed of a workspace without the bot, read with the owner's sign-in: the 50 most recently active conversations hourly, the rest daily, and a weekly re-read of the last week tombstones what Slack no longer returns. Intervals widen as the list grows, so steady passes stay within 600 an hour against Slack's Tier 3 limit. A rate limit pauses the whole account, not just the conversation that met it, for the Retry-After Slack sent, or a fixed 30 s when it sent none. Permalinks open in the message's workspace (`https://<domain>.slack.com/archives/...`). Disconnecting a workspace deletes its rows. |
| `src_telegram` | telegram | Every chat of the owner's own Telegram account (TDLib, signed in by QR): messages with their reply and forward context, edits (a new revision; the old text goes to the change log), deletes (tombstones that keep no copy of the text), chats and users. Reading never marks a chat read. A first sync of the last 30 days, newest chats first, then every update live. |
| `src_whatsapp` | whatsapp | Every DM and group of the owner's own WhatsApp account (a whatsmeow linked device, signed in by QR or phone code): messages with their reply context, edits (a new revision; the old text goes to the change log), revokes (tombstones that keep no copy of the text), reactions, chats and people. Not status updates, channels or the Aiden chat. Reading never marks a chat read and presence is never sent. The history WhatsApp sends at link time (the last 30 days), then every event live; a message is acknowledged to WhatsApp only after it is stored. |
| `src_github` | github | Issues and PRs in the configured orgs (every `repo` is written `owner/name` in lowercase), and every Projects v2 board found in them (items and field values; `project` keys are written `org/number` with the org in lowercase), using the owner's GitHub sign-in (background calls keep a 20% rate-limit reserve). Every 15 minutes. Also velocity data for the repos of `github_warehouse_coverage` (default: every repo of those orgs): `pr_stats` (size, first commit, merge), `pr_reviews`, `pr_timeline`, `pr_comments` (no text), `pr_threads`, `pr_files`, `checks`, `workflow_runs`, `workflow_jobs`, `releases`, `deployments`, `commits` (default branch) and `velocity_coverage`, 365 days as baseline rows (workflow runs 21 weeks) then live, in the same pass. A repo's walk runs every 15 minutes while it is active and less often as it sits quiet (an eighth of the time since its newest row, up to a day), and returns to 15 minutes at the next hourly listing after anything new lands. |
| `src_jira` | jira | Issues, sprints and boards for the configured site, and Confluence pages (metadata and a search excerpt). |
| `src_hubspot` | hubspot | Contacts, companies, deals and activities. |
| `src_docs` | google | Drive file metadata, one row per connected account and file (a file two accounts see is two rows; `listed_at` says when a listing last showed it): 30-day window, then every change. A recovery walk lists the user corpus, what was shared with the account (by share time) and each member shared drive; a listing Drive calls incomplete is read again and infers nothing, and after a complete one the files it did not return are asked of Drive (gone becomes a tombstone). Events are `drive_file` under the global key `drive/<file>/<revision>`. A separate pass stores a short summary of Docs and Slides. |
| `src_meetings` | meetings | Every published meeting note (full note, capped, with a tombstone if it disappears). |
| `src_security` | security | Findings in what the instance runs, by target. A finding reviewed as not affected is excluded from the `findings` view. |
| `src_meta` | kernel | Shared tables, below. |

Slack is stored in full, including DMs and private channels, and is readable by every agent with warehouse read.
`channel_type` is a column so a gate could be added later; there is none today.

Long documents are stored as metadata, a cheap-model summary and a link. A summary records the revision, model and prompt
version it came from, is made only after the document has been quiet a few hours, and is a pointer, never evidence: consumers
read the document live before quoting or acting. Document text is fenced as data for the summariser, which has no tools.

## Scopes and repair

Each connection's account has a scope per table or feed it reads (`core.source_scopes`). A scope is `starting`, `history`,
`live`, `needs_authorization` or `retired`; the Board's Connections page lists each with its state and whether it is
behind or has a gap.

- **Passes.** The scheduler's due pass claims each due scope in one transaction (`live_run`, plus a `live_until` the pass's
  heartbeat renews) and runs the pass in the kernel, at most 16 at a time. A pass reads live first, then history (a first
  sync, a baseline or a recovery walk) for the rest of its 10-minute budget, and a wait ends it with the scope due when the
  wait ends. While a history walk is pending, live runs only when its own `everyMs` cadence is due, an earlier live sequence
  is unfinished, or a doorbell ring arrived: a walk's short retry does not re-run live, and a recovery walk's long wait still
  wakes for live on its cadence. Pages commit through one lane per workspace before their transaction opens, in chunks of 50
  items that yield to the event loop, so a full sweep never parks the pool on the event head, and scheduler claims and kernel
  reads keep going. A kernel killed mid-pass leaves its claim to expire (2 minutes); the sweep releases the scope, finishes the
  interrupted pass's `ingest_run` row as failed, and the next pass resumes from the committed cursors and state.
- **Coverage (C1).** A scope keeps three facts apart: activation (`live_since`, which a reconnect never moves), verified
  coverage (`covered_to`, where the last complete, read live page sequence began) and owed (`owed_from`, one merged range
  to now). Every gap widens the owed range from the last proven boundary: a disconnect or reconnect, a dead cursor (a fresh
  cursor from now replaces it; a refused pagination cursor instead restarts its walk's listing from page 1 with no gap once
  per refused page token, and the same token refused again or a listing past its restart bound backs the scope off without
  failing it; a history refusal waits on the history walk's clock and leaves live polling on its cadence), a paused account,
  a connector's `sources.gap` signal, an owner's or agent's replay "from T". The scope's own pass claims the debt into a
  recovery walk (a history walk with a frozen `[from, to]`, `resync.owed`)
  before any vendor call; the walk pages the source's bounded history read, takes turns with live reads and backs off on
  its own clock, announces every item in its range that was never announced (`events.keys` dedupes; the event carries
  `recovered` and `occurred_at`), and clears only its own debt: a gap arriving during it starts the next walk. What the
  vendor can no longer serve is a `window_expired` disposition with exact bounds (`Page.lost`). A finished walk is recorded
  (`source.resynced` and its disposition) only when it resolved one of those, or when a Resync rebuilt the scope.
- **Where debt comes from.** Day 0: an account's first connect owes its history window (activation less the source's history
  days), read back announcing with `recovered` and `day0`, for Intake to judge. A scope declared with `historyDays: -1` has
  no window: its first read is a silent baseline from 1970-01-01, never a Day-0 owed walk, and `baseline_from` records the
  start it used; a disconnect partway through that baseline keeps its last page, and the reconnect resumes it before
  reading the gap. A scope the vendor created during a gap (`ScopeDecl.created` after activation) still owes from its
  creation, as news, whichever history mode it declares; a scope only newly kept starts silent at now. An incomplete first
  listing leaves Day 0 open: a scope it missed still owes the account's history window when a later listing declares it,
  and a full listing settles Day 0. An account pause owes
  from coverage. A connector says what its own feed could not prove with `sources.gap({scopes?, from?})`. A reconnect keeps
  activation and bumps the account's listing `epoch`: a scope listing taken before it retires nothing.
- **Doorbell.** A pulled source whose vendor pushes to a local queue (an adapter's `updateFeed`: Telegram, WhatsApp), written
  with the SDK's `feedSource` (the live walk, gap markers, history paging; the module keeps its update shapes and `map`), also
  declares a `listen` that only rings: `feedDoorbell` parks on the adapter's `<service>_wait` (the queue's head, never a
  read or an ack) and calls `sources.wake` each time the head moves. The ring, fenced by the account's listen lease, counts
  on each scope (`wakes`), makes an idle healthy scope due now and runs the due pass at once, so a new message is read in
  well under a second while the pass, the cursor and coverage stay the one data path. A pass that read live before the
  latest ring reads live again (between a walk's pages too), or ends due now; `everyMs` stays as the safety net.
- **Receipts.** A connection's receipts (`events.keys`) are kept back to the oldest range its sources still owe or walk, so a
  walk never announces twice; past that they age out after 30 days like any other.
- **Identity (C2).** An event's key is `ns/id/revision`: the vendor namespace (the account, or the event's `ns` for a
  source declaring `namespace: "event"`), the object and its transition, so push, poll, recovery and another account of
  the same namespace announce an item once.

- **Bulk intent.** A scope a feature requires runs while bulk ingest is off; an optional one (org, velocity, a whole
  repository) runs only with bulk ingest on. A new connection starts bulk-off. A feature names itself in the source's `requiredBy`;
  a source that should serve any module declares `requiredBy: ["@feeds"]` instead, and a loaded, enabled module asks for the stream in
  its manifest `feeds: [<connection>.<stream>]` (a table name, or a scope's name before `:`). The entry counts only where that module's
  agents or subscriptions can read the connection (an open table, like `users`, needs no read). Which repos the GitHub feed covers
  come the same way: a setting that names `github` in `read_by` and gives `feed_repos` (a JSON pointer to its list).
- **Empty.** A running scope reads Empty when its own recent finished pass reported warehouse rows and its rows are now
  gone, so a view serving nothing is a contradiction rather than "nothing yet". A scope's rows are the rows of the
  source's tables whose text scope column holds the source's scheduler scopes (Slack's channel ids); a source with no such
  table (a feed, or scope columns that hold something else, like Jira's board id) is asked as a whole: none of its data
  tables holds a row. Resync asks the same question, so the Board offers it and it rebuilds exactly the scope that lost its
  rows. Resync is offered only on a running scope that walks history, since a feed with no history would report success
  without writing the missing tables. `fleet_status.empty_sources` reports the same condition to the steward.
- **Retired.** A scope the source no longer declares, or one bulk ingest left out, is `retired`: its rows follow its
  `retire` (`keep` or `purge`), and its latest retirement record keeps the reason and whether bulk ingest dropped it. The
  Board and Resync read that record; pressing Resync on a retired scope the source still declares restores bulk intent and
  re-baselines it. A scope the source no longer declares stays retired. A source whose `scopes()` cannot finish a vendor
  listing calls its `preserve(scope, requiredBy?)` callback with the scope names or prefixes it could not settle (a prefix
  ends in `:`, `/` or `@`, for example `velocity:acme/`) and the policy that would apply if it succeeded: existing scopes
  matching one stay as they are while that policy needs them (and untouched when the policy is unknown), neither retired nor
  purged, and the next reconcile lists again. A successful listing — a confirmed 404, or an empty result — is complete and
  retires what it no longer declares.
- **Resync.** On a running scope, Resync owes from a given instant or the open `window_expired` range's start, and the
  recovery walk reads it back announcing; on an empty scope, a newly declared `starting` one, or a retired one the source
  still declares it re-baselines (silently) from the scope's own live cursor and the source's history walk, keeping the
  cursor's position and module state so items that arrived since the last poll still reach their subscribers. A resync of
  a scope with no stored row lists the source's current `scopes()` and declares only that scope against the connection's
  bulk intent, leaving the account's other scopes to the hourly reconcile, so settings saved since the last listing
  declare and re-baseline it at once; when it is still absent the refusal names "Keep a saved copy" being off (the owner's
  choice, so it says nothing needs repair), else the source declaring no such scope under its current settings, with the
  coverage settings its manifest's `sources.<name>.coverage.settings` names and its module's Settings tab. The fleet op's pre-check names the same stored cause in its card from the scope row and bulk flag, with no vendor
  call, and leaves reconciliation to decide whether the current settings declare the scope. An agent replays a scope
  "from T" with `core.source_replay` (an unreviewed write: a re-read).
- **Coverage gap.** A module's `sources.<name>.coverage.settings` names the settings that set what bulk warehouse
  coverage the source copies. When a connected source declares that hint and has no stored scope that walks history yet,
  the connection's saved copy in its Board details (even with no scope rows) says warehouse ingest has nothing to copy yet, names
  those settings and links the module's Settings tab.
- **A source nobody set up.** A source's tables exist from its first load, so with "Keep a saved copy" off and no enabled
  feature or app that needs one of them they are empty for good. `warehouse.read` names each such schema a statement mentions (`not_kept`), and the
  warehouse tools say beside the answer that this is the owner's choice, not lost data. An empty source that something here
  writes is never explained away.

## Conventions

- **Typed upserts** keep `first_seen_at` and write the common columns `baseline`, `ingested_at` and `seq`.
- **`seq`** comes from one sequence, `src_meta.seq`, and is bumped whenever a row is written with a difference. "New since my
  cursor" is therefore `seq > cursor` on any view.
- **Change log.** Differences in a table's tracked fields are written to `<schema>.change`. Source times
  (`source_updated_at`) are kept separate and never invented.
- **Baseline.** The first sync of a source, channel, org or board writes rows with `baseline = true` and no change-log entries.
  Consumers skip baseline rows unless they ask for them, so backfill never looks like news. An owed recovery walk still
  announces every item in its range as an event (`recovered: true`), but an item whose vendor time is before the scope's
  activation is written as baseline, so `source_new` skips it while subscribers get the announcement.
- **Ingest runs.** Each pass writes a `src_meta.ingest_run` row (source, scope, rows written, error, `status`), which the
  Board's Connections page reads for a source's last good pass.

## Reading

The apps-platform module (`core/modules/apps-platform/src/warehouse.ts`) gives agents four tools (and `waiting_replies`, below):

- `warehouse_query`: one read-only SELECT as the `readonly` login (15 s limit, 200 rows, 200,000-byte result cap). Grants are
  the real control. Rows are untrusted data.
- `source_new(view, filter, limit)`: rows of a view newer than the caller's cursor, oldest first. Filters are code: channel ids,
  repos, projects (the column each view maps them to in its module's `warehouse.sources` entry) and a full-text `q` on views
  that have one. Baseline rows are skipped. A page is at most `limit` rows (max 500) and at most `page_chars` (12,000)
  characters of row JSON, each row cut to `row_chars` (3,000); a size guard that ends it early returns fewer rows with
  `capped: true`, `byte_cap` present only when the internal fetch guard ended it, and `more` true while rows remain.
  `rows_truncated` marks a delivered row that was cut to `row_chars`. The page fits the agent-facing tool result, and its
  cursor names the last delivered row, so no omitted row is skipped. Rows younger than five seconds wait, so a transaction
  that took a lower `seq` but committed later is not missed.
- `source_export(view, filter, rows, bytes)`: the bulk path for a large backlog. It writes the rows after the caller's own
  cursor for that filter (the same start as `source_new`) as JSON Lines to
  `/workspace/.aidenhq/exports/source-export-<id>.jsonl` in the calling agent attempt's own sandbox workspace, and returns
  `{file, rows, first_seq, last_seq, cursor, bytes}`; the file is complete before the cursor exists. One line is one row
  object (no `tsv`), oldest first. A batch holds at most `rows` (default 5,000, max 20,000) and about `bytes` of row JSON
  (default 16 MB, min 256 KB, max 32 MB), ending at a row boundary, so no row inside the last written seq is cut or skipped.
  The first row always goes, so a batch may pass the byte bound by at most that one row. A row larger than the 32 MB file is
  refused rather than truncated, naming the row and the way past it (read it with `source_new`, ack that cursor, export again);
  every smaller row is written whole, however large. An empty batch returns
  `{file: null, rows: 0, first_seq: null, last_seq: null, cursor: null, bytes: 0}`. It needs the attempt's own workspace: a
  call outside an agent attempt is refused, and `source_new` stays its path. The transport is one bounded kernel host call
  (`apps.workspace_export`): the kernel checks the box is the calling attempt's own (same agent, task and generation), reads
  with the same agents' reader login and filter SQL, then re-checks the caller's authority in a short transaction before and
  again after the launcher writes through that generation's container only, under `.aidenhq/exports`, never elsewhere in the
  volume: a grant revoked before the write withholds the file, one revoked during the write removes the file it wrote, refuses
  the result and advances no cursor, and no connection or row lock is held across the write.
- `source_ack(view, cursor)`: advances the cursor to what `source_new` or `source_export` returned, after the rows were
  handled. Each cursor is bound to the exact view and filter of the call that returned it: it may only be acked for that
  same view and filter, never reused across views or filters. The cursor token names the view that issued it (`<view>:<seq>`
  unfiltered, `<view>:<seq>.<filter>` filtered); a cross-view or wrong-filter ack is refused before any write, and a
  cross-view refusal names the view that issued the cursor and says to fetch the requested view again with `source_new` and
  ack the cursor it returns. A `source_export` cursor is its last exported row's token, so one ack covers the whole batch;
  only a complete file records its last row as served, so an interrupted or retried export advances nothing and repeats rows
  at worst. Export files stay in the task's workspace until its volume is reclaimed or the agent removes them.

The views `source_new` serves are the `VIEWS` table built from the contributed sources. Cursors live in `src_meta.cursor`, keyed
by the agent's identity (the kernel's assertion, never a tool argument), the view and the filter (`filter_key`: empty when
unfiltered, else a hash of the scopes and `q`, carried in the cursor token as `<view>:<seq>` or `<view>:<seq>.<key>`), and only the apps-platform module writes them.
Acking a filtered read therefore never moves another read's cursor past rows it didn't return; a filtered read starts after the
later of its own cursor and the unfiltered one. GitHub project scopes hash their canonical `org/number` key, and a read also
consults the pre-canonical spelling so an existing mixed-case cursor keeps its position. A channel, repo or project with no row in any view of that source is refused,
with the nearest real values, so a guessed scope can't read nothing silently.

## Waiting replies

`apps.waiting_replies(days, limit)` (`core/modules/apps-platform/src/waiting.ts`) answers "which messages need my reply" in one
call, so the matching is code and the model only judges what matters. It returns the conversations of the last `days` (14)
where someone else spoke last and the message is direct to the owner, names them, or follows them in a thread they wrote in;
direct messages and mentions first, then threads, newest first, 20 unless `limit` says (at most 30). Each has its source, name,
kind, `since` (the oldest unanswered message), the last three unanswered messages cut short, and a link where the app has one.
An owner's message or recorded reaction answers what came before it: anywhere in a direct conversation; in a group, the same
thread (the main line counts as one) or a thread under the message. Bots, muted and archived chats are left out; the
Slack warehouse holds no mutes, archives or reactions, so those are not honoured there; DMs a bot of the instance is in
(`src_slack.bot_dm`) never count. A source holding nothing as old as the period is named in `held_only_from` with its oldest
message's time. Mail is not held in the warehouse, so it is not covered. A source holding no message is not listed in `checked`, and with none the tool
says so rather than "nothing is waiting".

The tool names no source. Each chat source declares one view, `src_<source>.chat_messages`, with these columns, and any source
that does is covered:

| Column | Meaning |
|---|---|
| `conversation`, `id` | the conversation's key and the message's id in it |
| `thread` | the id of the message the thread hangs under; null on the main line and for that message itself |
| `name`, `sender` | the person or group, and who wrote this message |
| `kind` | `direct` (every message is to the owner) or `group` |
| `sent_at`, `text`, `url` | when, what, and a link (null where the app has none) |
| `from_owner`, `to_owner`, `owner_reacted` | the owner wrote it; it names or replies to them; they reacted to it |
| `ignore` | from a bot or a notice, or in a muted or archived conversation, or a direct chat with a bot |

Deleted and system messages are left out of the view.

## People

`src_meta.person` and `src_meta.person_identity` link a human's ids across sources. The apps-platform module (`core/modules/apps-platform/src/people.ts`) proposes a link only
on an exact (case-insensitive) email match across the sources' `users` tables, never on names. Bots and noreply addresses are
skipped, and a proposal is never overwritten. Confirming or rejecting a link is a decision, not something an agent infers (a
tool for the librarian role); the view `src_meta.people_identities` shows status and evidence.

## Where judgment goes

Each consumer applies its own code prefilter (channels, keywords, products) and then its own model. There is no shared extractor
and no signal webhooks. If a gate is needed later, it belongs in the consumer's read path (an optional step of `source_new`),
never in ingest, so stored rows stay raw and a gate's mistakes stay visible.
