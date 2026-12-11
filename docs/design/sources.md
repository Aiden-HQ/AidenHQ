# Shared sources and the warehouse

Each external system (Slack, GitHub, Jira, HubSpot, Drive, meeting notes, security findings) is ingested once into the shared
warehouse (Postgres). Every agent that needs that data reads rows that are new since its own cursor, instead of re-crawling the
live system. Ingest is code only; judgment about the rows stays with each consumer. One stored copy per source means a live
feed (such as the Slack event queue) is never drained by one consumer, bot posts and edits are kept, and backfilled items never
look like recent changes.

## Writers

Each source has exactly one writer, contributed by its module through the `warehouse.sources` point
(`modules/warehouse/schemas/sources.json`; compiled to `config/points/warehouse.json`, one module per schema): its `schema`, the
module's own service that writes it (`writer`) and the views agents read. Any module's source plugs in the same way. Compile
gives the writer service, and only it, its login (role `<schema>`, the generated secret `warehouse_<schema>_password` as
`WAREHOUSE_PASSWORD_FILE`) and the warehouse's `sources` network. A writer owns its schema, creates its tables and views at
start and grants SELECT on its views to `agents_open`. apps-mcp sets up the roles, schemas and shared `src_meta` tables
(`modules/apps-platform/apps-mcp/sql/sources.sql`, run by its `src/warehouse-sources.ts`) on the
warehouse's first start, after a recreate and whenever the list changes; a source that leaves the list keeps its role and
data. A fresh install sees an empty warehouse until each source module is connected.

Apps read a source only by declaring it (registry `sources: [github]`, needs `database: warehouse`): apps-mcp keeps a NOLOGIN
read role `read_<schema>` per readable source holding USAGE on the schema and SELECT on exactly the relations `agents_open`
can read, and makes each declaring app's (and preview's) login a member of it, reconciled every loop tick
(`src/app-sources.ts`, `sql/app-sources.sql`). Compile refuses a name that isn't a readable source.

| Schema | Writer | Covers |
|---|---|---|
| `src_slack` | slack-live | Every Slack workspace the owner connected, each row keyed by its workspace (`team_id`). Live messages come over Socket Mode (or the signed HTTP route) for the bot's workspace, once the owner has signed in to that workspace (a bot token alone stores nothing; the bot's own `auth.test` gives its team, and the owner's sign-in gives its domain), before any filtering: bot posts, thread replies, edits (a new revision; the old text goes to the change log), deletes (tombstones that keep no copy of the text). The poll is a backstop and the only feed of a workspace without the bot, read with the owner's sign-in: the 50 most recently active conversations hourly, the rest daily, and a weekly re-read of the last week tombstones what Slack no longer returns. Intervals widen as the list grows, so steady passes stay within 600 an hour against Slack's Tier 3 limit. A rate limit pauses the whole account, not just the conversation that met it, for the Retry-After Slack sent, or a fixed 30 s when it sent none. Permalinks open in the message's workspace (`https://<domain>.slack.com/archives/...`). Disconnecting a workspace deletes its rows. |
| `src_telegram` | telegram-live | Every chat of the owner's own Telegram account (TDLib, signed in by QR): messages with their reply and forward context, edits (a new revision; the old text goes to the change log), deletes (tombstones that keep no copy of the text), chats and users. Reading never marks a chat read. A first sync of the last 30 days, newest chats first, then every update live. |
| `src_whatsapp` | whatsapp-live | Every DM and group of the owner's own WhatsApp account (a whatsmeow linked device, signed in by QR or phone code): messages with their reply context, edits (a new revision; the old text goes to the change log), revokes (tombstones that keep no copy of the text), reactions, chats and people. Not status updates, channels or the Aiden chat. Reading never marks a chat read and presence is never sent. The history WhatsApp sends at link time (the last 30 days), then every event live; a message is acknowledged to WhatsApp only after it is stored. |
| `src_github` | github-mcp | Issues and PRs in the configured orgs (every `repo` is written `owner/name` in lowercase), and every Projects v2 board found in them (items and field values), using the owner's GitHub sign-in (background calls keep a 20% rate-limit reserve). Every 15 minutes. Also velocity data for the repos of `github_warehouse_coverage` (default: every repo of those orgs): `pr_stats` (size, first commit, merge), `pr_reviews`, `pr_timeline`, `pr_comments` (no text), `pr_threads`, `pr_files`, `checks`, `workflow_runs`, `workflow_jobs`, `releases`, `deployments`, `commits` (default branch) and `velocity_coverage`, 365 days as baseline rows (workflow runs 21 weeks) then live, in the same pass; columns and timestamp sources in [modules/github/README.md](../../modules/github/README.md#velocity-data-in-the-warehouse). |
| `src_jira` | jira-mcp | Issues, sprints and boards for the configured site, and Confluence pages (metadata and a search excerpt). Runs inside jira-mcp so there is one OAuth token pair and one refresh. |
| `src_hubspot` | hubspot-mcp | Contacts, companies, deals and activities. Runs inside hubspot-mcp, sharing its OAuth token pair. |
| `src_docs` | google (module) | Drive file metadata, one row per connected account and file (a file two accounts see is two rows; `listed_at` says when a listing last showed it): 30-day window, then every change. A recovery walk lists the user corpus, what was shared with the account (by share time) and each member shared drive; a listing Drive calls incomplete is read again and infers nothing, and after a complete one the files it did not return are asked of Drive (gone becomes a tombstone). Events are `drive_file` under the global key `drive/<file>/<revision>`. A separate pass stores a short summary of Docs and Slides. |
| `src_meetings` | ops-mcp | Every published meeting note, read from ops-mcp's own records (full note, capped, with a tombstone if it disappears). |
| `src_security` | security scanner | Findings in what the instance runs, by target. A finding reviewed as not affected is excluded from the `findings` view. |
| `src_tasks` | warehouse search service | The task search index ([task-search.md](task-search.md)); not readable by `agents_open`. |
| `src_meta` | apps-mcp (and its `sql/sources.sql`) | Shared tables, below. |

Slack is stored in full, including DMs and private channels, and is readable by every agent with warehouse read.
`channel_type` is a column so a gate could be added later; there is none today.

Long documents are stored as metadata, a cheap-model summary and a link. A summary records the revision, model and prompt
version it came from, is made only after the document has been quiet a few hours, and is a pointer, never evidence: consumers
read the document live before quoting or acting. Document text is fenced as data for the summariser, which has no tools.

## Scopes and repair

Each connection's account has a scope per table or feed it reads (`core.source_scopes`). A scope is `starting`, `history`,
`live`, `needs_authorization` or `retired`; the Board's Connections page lists each with its state and whether it is
behind or has a gap.

- **Coverage (C1).** A scope keeps three facts apart: activation (`live_since`, which a reconnect never moves), verified
  coverage (`covered_to`, where the last complete, read live page sequence began) and owed (`owed_from`, one merged range
  to now). Every gap widens the owed range from the last proven boundary: a disconnect or reconnect, a dead cursor (a fresh
  cursor from now replaces it), a paused account, a connector's `sources.gap` signal, an owner's or agent's replay "from
  T". The scope's own pass claims the debt into a recovery walk (a history walk with a frozen `[from, to]`, `resync.owed`)
  before any vendor call; the walk pages the source's bounded history read, takes turns with live reads and backs off on
  its own clock, announces every item in its range that was never announced (`events.keys` dedupes; the event carries
  `recovered` and `occurred_at`), and clears only its own debt: a gap arriving during it starts the next walk. What the
  vendor can no longer serve is a `window_expired` disposition with exact bounds (`Page.lost`).
- **Where debt comes from.** Day 0: an account's first connect owes its history window (activation less the source's history
  days), read back announcing with `recovered` and `day0`, for Intake to judge. A scope declared with `historyDays: -1` has
  no window: its first read is a silent baseline from 1970-01-01, never a Day-0 owed walk, and `baseline_from` records the
  start it used; a disconnect partway through that baseline keeps its last page, and the reconnect resumes it before
  reading the gap. A scope the vendor created during a gap (`ScopeDecl.created` after activation) still owes from its
  creation, as news, whichever history mode it declares; a scope only newly kept starts silent at now. An account pause owes
  from coverage. A connector says what its own feed could not prove with `sources.gap({scopes?, from?})`. A reconnect keeps
  activation and bumps the account's listing `epoch`: a scope listing taken before it retires nothing.
- **Doorbell.** A pulled source whose vendor pushes to a local queue (an adapter's `updateFeed`: Telegram, WhatsApp) also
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
  repository) runs only with bulk ingest on. A connection cut over from legacy whose source schemas held rows ends bulk-on;
  a new connection starts bulk-off.
- **Empty.** A source reads Empty when a recent finished pass reported warehouse rows and the source's data tables now hold
  none, so a view serving nothing is a contradiction rather than "nothing yet". Empty is shown on the source's running
  scopes; Resync is offered only on a running scope that walks history, since a feed with no history would report success
  without writing the missing tables. `fleet_status.empty_sources` reports the same condition to the steward.
- **Retired.** A scope the source no longer declares, or one bulk ingest left out, is `retired`: its rows follow its
  `retire` (`keep` or `purge`), and its latest retirement record keeps the reason and whether bulk ingest dropped it. The
  Board and Resync read that record; pressing Resync on a retired scope the source still declares restores bulk intent and
  re-baselines it. A scope the source no longer declares stays retired.
- **Resync.** On a running scope, Resync owes from a given instant or the open `window_expired` range's start, and the
  recovery walk reads it back announcing; on an empty scope it re-baselines (silently) from the scope's own live cursor and
  the source's history walk, keeping the cursor's position and module state so items that arrived since the last poll still
  reach their subscribers. An agent replays a scope "from T" with `core.source_replay` (an unreviewed write: a re-read).
- **Cutover.** The pre-copy applies every loaded module's source schemas first, then refuses (rather than skips) a served
  source's legacy table that holds rows with no new-core target, so a declaration that fails stops the copy instead of
  leaving rows behind.

## Conventions in kernel/sdk/src/source-store.ts

All writers share one `SourceStore` (a byte-identical copy lives in each connection; edit the shared one and run
`node scripts/sync-shared.ts`).

- **Typed upserts** keep `first_seen_at` and write the common columns `baseline`, `ingested_at` and `seq`.
- **`seq`** comes from one sequence, `src_meta.seq`, and is bumped whenever a row is written with a difference. "New since my
  cursor" is therefore `seq > cursor` on any view.
- **Change log.** Differences in a table's tracked fields are written to `<schema>.change` with `observed_at`. Source times
  (`source_updated_at`) are kept separate and never invented.
- **Baseline.** The first sync of a source, channel, org or board writes rows with `baseline = true` and no change-log entries.
  Consumers skip baseline rows unless they ask for them, so backfill never looks like news.
  History is never posted to the event log: it lives only as baseline rows.
- **Late items.** Vendor lists and search indexes show items late, so a writer's durable checkpoint (what the next pass
  resumes from, including after a scan is interrupted) never sits at the newest item seen: it re-reads a 2-hour overlap
  behind it (unchanged rows are a no-op upsert), or follows the vendor's change feed (Drive's Changes API, Gmail history).
  A position that pages through one large scan is not that checkpoint: it may move forward with id dedupe, but the
  position a later pass resumes from still keeps the overlap.
- **Text caps.** Long text is cut to about 4 KB with a `*_truncated` flag and a URL for the rest.
- **Authorization backoff.** A scope whose pass the vendor refuses for authorization only (a sign-in that expired or was
  revoked, an org's SAML SSO, an OAuth app the org restricts, a GitHub App not installed) cannot recover by polling: after
  three such refusals in a row with no successful pass between, the scope stops running at its normal cadence and
  shows one `needs_authorization` state carrying the provider's own words and the connect/authorize page (the provider's
  page when it names one, else the board's Connect dialog for the connection). It then retries on a backoff, `30 minutes`
  doubling per refusal to a day. A transient or non-auth failure (a timeout, a 5xx, a 429) neither starts nor deepens it;
  one successful pass, a reconnect or an explicit reset returns the scope to its normal cadence at once. The github source
  reports the refusal as a typed need from its fetch (the kernel fills in the connect link); every other source keeps the
  failed-pass behaviour until it reports the same.
- **An absent warehouse.** `SourceStore` treats a connection-level failure (the name does not resolve, or the port refuses) as
  the warehouse not being deployed yet, not a failed pass: the first one warns once and the store backs off for a minute, so a
  feed's polls neither attempt a connection nor log a failure until then; one probe after each minute retries, so the writer
  recovers on its own when the warehouse comes up. A pass still rejects (`run` keeps throwing, so a caller does not read a
  resolved pass as "the row landed"), and `gap` resolves whether its marker landed, so a feed keeps its local gap open until a
  poll writes the recovery row. A statement-level error (any other code) is never backed off. `WAREHOUSE_HOST`/`WAREHOUSE_PORT`
  still choose the address.
- **Ingest runs.** Each pass writes a `src_meta.ingest_run` row (source, scope, rows written, error, for a repo target the
  commit scanned, and `status` for a non-error marker such as a retired security target). apps-mcp reports each source's
  last good pass and whether the latest failed; the Fleet Steward's detector raises a stale or failing source, and a failing
  pass is only an outage 30 minutes after the last good one (slack's is an hour). The board's Connections stale dot uses the
  same allowance, so the two views agree on when a source is stale.
  The configured scope list is authoritative: a source that stops syncing a scope (an org dropped from its config) writes
  `status = 'retired'` for it, and `/internal/sources` leaves a scope out of both its failing and short lists while its newest
  pass is retired, so its detector key recovers within one tick instead of after the 8-day window.
  A gap marker (`status = 'gap'`, the missed stretch in `detail`) is not a pass: it has no error, so `/internal/sources` never
  counts it as a scope's good pass or as its latest failure, the scope's next normal pass row is its recovery, and a name
  whose only rows are gap markers (a feed with no warehouse source of its own) is not reported at all. A scope left behind by a
  rename (no retired marker ever written) drops out too: a failing scope needs a run of failed passes, at least two since its
  last good pass, so one failure with nothing after it is not "every pass has failed".
  A pass writes its row when it starts, `status = 'running'` with no error: while it runs it is not a pass, so `/internal/sources`
  and the app-maintainer heartbeat leave it out of a scope's good pass and latest result, and a stuck source still reads stale
  while its pass runs. Its finish updates that same row, so a finished pass is never left reading as running. Neither leaves a
  gap row in `last_ok` either.
  A warehouse whose provisioner has not added the pass counters (`finished`, `total`, `fetched`) or a cut pass's `detail` yet
  answers the short-scope read with no short scopes rather than an error, so `/internal/sources` keeps serving the failing list
  through that migration window.
  The security source is read from its CVE `pass` scope: a target's own row is that target's finding, not a failed pass, and a
  newer success in another scope of the source (the Zero Wire feed) never reads over a failed pass.
  `SourceStore.run` ends a pass that runs past its deadline (100 minutes by default; `deadlineMs` for a writer whose longest pass
  is longer) as a failed pass naming the source, scope and elapsed time, so the writer's timer re-arms instead of stopping on a
  wedged outbound call. Work the timed-out pass still has running is fenced: its later warehouse queries and connections are
  refused, so it cannot write a stale result over the retry that replaced it, and a connection it still held is destroyed at the
  deadline (rolled back and removed, not returned to the pool), so the retry cannot inherit its open transaction and a statement
  that never settles cannot keep the connection checked out. The start and finish rows are
  bounded client-side too, and a connection that does not answer one is destroyed rather than returned to the pool, so one wedged
  connection cannot hold a slot through the whole pass; a finish row that times out on a pass that succeeded is logged rather than
  failing that pass.
  A writer records on every pass the counters it measured (`SourceStore.run`'s `pass.total`/`pass.fetched`; HubSpot first)
  and whether the pass ran from the scope's start to its end (`pass.finished`); a pass that stopped early (budget, a resume
  inside a bulk edit) still records its counters with `finished` false. A cut pass also records why in the row's `detail`
  (`pass.detail`, the first cut path's own words: the rate reserve, a refused batch, an unrecorded page failure, its time
  budget), so the cause is readable without the writer's logs; a finished pass carries none. The Fleet Steward flags a scope
  whose last two finished passes both fetched fewer, and its key's reason names the scope's current state: the latest pass's
  time and cut reason (fenced, as any ingest text is) and when its last finished pass ran.

## Reading

apps-mcp (`core/modules/apps-platform/src/warehouse.ts`) gives agents four tools:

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
  handled. A `source_export` cursor is its last exported row's `${seq}.${filter}` token, so one ack covers the whole batch;
  only a complete file records its last row as served, so an interrupted or retried export advances nothing and repeats rows
  at worst. Export files stay in the task's workspace until its volume is reclaimed or the agent removes them.

The views `source_new` serves are the `VIEWS` table built from the contributed sources. Cursors live in `src_meta.cursor`, keyed
by the agent's identity (the kernel's assertion, never a tool argument), the view and the filter (`filter_key`: empty when
unfiltered, else a hash of the scopes and `q`, carried in the cursor token as `<seq>.<key>`), and only apps-mcp writes them.
Acking a filtered read therefore never moves another read's cursor past rows it didn't return; a filtered read starts after the
later of its own cursor and the unfiltered one. A channel, repo or project with no row in any view of that source is refused,
with the nearest real values, so a guessed scope can't read nothing silently.

## People

`src_meta.person` and `src_meta.person_identity` link a human's ids across sources. apps-mcp (`people.ts`) proposes a link only
on an exact (case-insensitive) email match across the sources' `users` tables, never on names. Bots and noreply addresses are
skipped, and a proposal is never overwritten. Confirming or rejecting a link is a decision, not something an agent infers (a
tool for the librarian role); the view `src_meta.people_identities` shows status and evidence.

## Where judgment goes

Each consumer applies its own code prefilter (channels, keywords, products) and then its own model. There is no shared extractor
and no signal webhooks. If a gate is needed later, it belongs in the consumer's read path (an optional step of `source_new`),
never in ingest, so stored rows stay raw and a gate's mistakes stay visible.
