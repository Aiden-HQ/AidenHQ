// src_slack writer (shared sources, docs/design/sources.md); every row carries its workspace (team_id). Every Socket Mode event of the bot's workspace is teed here before any Triage filter: bot posts kept, edits update the row (the old text goes to the change log), deletes become tombstones, thread replies kept. A gap sync per connected workspace, read as the owner through slack-mcp's relay (`?team=`), fills disconnects and is the only feed of the other workspaces: conversations.history per channel the owner is in plus conversations.replies for recently active threads; weekly it re-reads the last week in full and tombstones what Slack no longer returns (Events have no replay). A workspace slack-mcp lists as removed has its rows deleted. No LLM.
import { toSourceEvent, type Route, type SourceEvent } from "./map.js";
import { carriesCode } from "./pair.js";
import type { Logger } from "pino";
import { capText, SourceStore, tableDdl, type Pass, type Row, type Table } from "@aidenhq/sdk/source-store";
import { permalink } from "./map.js";
import type { DatabaseSync } from "node:sqlite";
import type { EventPost } from "@aidenhq/sdk/event-send";
import { outbox } from "@aidenhq/sdk/outbox";
import { tx, type Kv } from "@aidenhq/sdk/sqlite";

export type Workspace = { team_id: string; name?: string; domain: string; user_id?: string };
export type Workspaces = { primary: string | null; bot: string | null; workspaces: Workspace[]; removed: string[] };
export type Team = { team: string; domain: string };

export function primaryTeam(ws: Workspaces): Team | undefined {
  const w = ws.workspaces.find((x) => x.team_id === ws.primary);
  return w ? teamOf(w) : undefined;
}

/** A listed workspace as the team its rows are written under; throws while slack-mcp doesn't know its domain (no link is guessed). */
export function teamOf(w: Workspace): Team {
  if (!w.team_id || typeof w.domain !== "string" || !/^[a-z0-9.-]+$/i.test(w.domain)) throw new Error(`src_slack: workspace ${w.team_id} has no known domain yet`);
  return { team: w.team_id, domain: w.domain };
}

export const MESSAGE: Table = {
  name: "message",
  key: ["team_id", "channel_id", "ts"],
  cols: {
    team_id: "text", channel_id: "text", ts: "text", channel_type: "text", user_id: "text", bot_id: "text", subtype: "text", text: "text", text_truncated: "boolean",
    thread_ts: "text", source_ts: "timestamptz", edited_at: "timestamptz", deleted: "boolean", permalink: "text",
  },
  tracked: ["text", "deleted"],
  scope: "channel_id",
  url: "permalink",
  search: ["text"],
};
// A delete blanks the text without logging it: the tombstone keeps no copy.
const TOMBSTONE: Table = { ...MESSAGE, tracked: ["deleted"] };
export const CHANNEL: Table = { name: "channel", key: ["team_id", "channel_id"], cols: { team_id: "text", channel_id: "text", name: "text", channel_type: "text" }, tracked: [] };
export const USERS: Table = { name: "users", key: ["team_id", "user_id"], cols: { team_id: "text", user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean", tz: "text", tz_offset: "integer", title: "text", deleted: "boolean" }, tracked: ["tz", "title", "deleted"] };

// One view per shape, readable by every warehouse reader (DMs and private channels included); channel_type is Slack's own, kept so a gate can be added later.
export const DDL = `${tableDdl("src_slack", MESSAGE)}
${tableDdl("src_slack", CHANNEL)}
${tableDdl("src_slack", USERS)}
-- Columns added to users after the first release: a table still without them gets its people refresh reset (cleared scope), so the next pass re-reads every user as a baseline and backfills them without logging the new values as changes.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'src_slack' AND table_name = 'users' AND column_name = 'tz') THEN
    DELETE FROM src_slack.scope WHERE scope LIKE '%:users';
  END IF;
END $$;
ALTER TABLE src_slack.users ADD COLUMN IF NOT EXISTS tz text, ADD COLUMN IF NOT EXISTS tz_offset integer, ADD COLUMN IF NOT EXISTS title text, ADD COLUMN IF NOT EXISTS deleted boolean;
CREATE OR REPLACE VIEW src_slack.messages AS
  SELECT m.team_id, m.channel_id, c.name AS channel_name, COALESCE(m.channel_type, c.channel_type, 'unknown') AS channel_type, m.ts, m.thread_ts,
    m.user_id, m.bot_id, m.subtype, m.text, m.text_truncated, m.deleted, m.edited_at, m.source_ts, m.permalink,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_slack.message m LEFT JOIN src_slack.channel c USING (team_id, channel_id);
COMMENT ON VIEW src_slack.messages IS 'Every Slack message the owner''s sign-ins see, in every connected workspace (team_id): public and private channels, DMs, group DMs (channel_type). One row per (team_id, channel_id, ts), current text (bot and attachment text included); edits bump seq and log the old text in src_slack.changes; deleted = tombstone. baseline = from a channel''s first backfill, not a recent message. text is capped at 4 KB (text_truncated; permalink, in the message''s workspace, for the rest). tsv: full-text (simple config). (team_id, user_id) joins src_slack.users.';
CREATE OR REPLACE VIEW src_slack.threads AS
  SELECT team_id, channel_id, max(channel_name) AS channel_name, max(channel_type) AS channel_type, thread_ts,
    min(ts) AS first_ts, max(ts) AS last_ts, count(*) FILTER (WHERE ts <> thread_ts AND NOT deleted) AS reply_count,
    array_agg(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL) AS participants,
    (array_agg(text ORDER BY ts DESC) FILTER (WHERE NOT deleted))[1] AS last_text,
    max(source_ts) AS last_at, bool_and(baseline) AS baseline, max(ingested_at) AS ingested_at, max(seq) AS seq,
    regexp_replace(max(permalink), '/archives/.*$', '') || '/archives/' || channel_id || '/p' || replace(thread_ts, '.', '') AS permalink
  FROM src_slack.messages WHERE thread_ts IS NOT NULL GROUP BY team_id, channel_id, thread_ts;
COMMENT ON VIEW src_slack.threads IS 'One row per Slack thread (team_id, channel_id, thread_ts): first and last ts, reply count, participants (src_slack.users ids in its team_id), the last message text; seq is the newest message''s, so a thread comes back in source_new when it gets activity.';
CREATE OR REPLACE VIEW src_slack.changes AS
  SELECT seq, entity, entity_id, split_part(entity_id, '/', 1) AS team_id, scope AS channel_id, field, old_value, new_value, url, observed_at, false AS baseline FROM src_slack.change;
COMMENT ON VIEW src_slack.changes IS 'Changes with observed_at, by entity. entity = message: edits (field text: old_value is the previous revision) and deletes (field deleted), entity_id team_id/channel_id/ts. entity = users: a person''s changed tz, title or deleted (deactivated), entity_id team_id/user_id, channel_id empty. Filter on entity before field.';
COMMENT ON TABLE src_slack.users IS 'Slack people per workspace, by (team_id, user_id): handle, display name, email (when the token may read it), bots, and each person''s own timezone (tz = IANA name, tz_offset = seconds from UTC now, so it moves with daylight saving), job title and deleted (deactivated). A changed tz, title or deleted is logged in src_slack.changes; refreshed daily.';
GRANT SELECT ON src_slack.messages, src_slack.threads, src_slack.changes, src_slack.users TO agents_open;`;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const rec = (v: unknown): Record<string, any> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined);
const tsDate = (ts: unknown): Date | null => (str(ts) && Number.isFinite(Number(ts)) ? new Date(Math.round(Number(ts) * 1000)) : null);

function channelType(t: unknown): string | undefined {
  return ({ channel: "public", group: "private", im: "im", mpim: "mpim" } as Record<string, string>)[String(t)];
}
/** A conversation from users.conversations / conversations.info as our channel_type (fails closed to private). */
const conversationType = (c: Record<string, any>): string => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private || c.is_group ? "private" : c.is_channel ? "public" : "private");

export function fullText(m: Record<string, any>): string {
  const parts = [str(m.text)];
  // Link unfurls are Slack's previews of a URL in the text, added later by a message_changed: not the message's words.
  for (const a of Array.isArray(m.attachments) ? m.attachments : []) if (!a?.from_url && !a?.is_msg_unfurl) parts.push(str(a?.pretext), str(a?.title), str(a?.text) ?? str(a?.fallback));
  for (const f of Array.isArray(m.files) ? m.files : []) parts.push(str(f?.title));
  return parts.filter(Boolean).join("\n");
}

export function messageRow(team: Team, channel: string, m: Record<string, any>, type: string | undefined): Row {
  const t = capText(fullText(m));
  return {
    team_id: team.team, channel_id: channel, ts: m.ts, ...(type ? { channel_type: type } : {}), user_id: str(m.user) ?? null, bot_id: str(m.bot_id) ?? null, subtype: str(m.subtype) ?? null,
    text: t.text, text_truncated: t.truncated, thread_ts: str(m.thread_ts) ?? null, source_ts: tsDate(m.ts), edited_at: tsDate(m.edited?.ts), deleted: false, permalink: permalink(channel, m.ts, team.domain),
  };
}

const tombstone = (team: Team, channel: string, ts: string, type?: string): Row => ({ team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), text: null, text_truncated: false, deleted: true, permalink: permalink(channel, ts, team.domain) });

/** A Slack message object as its write: a message row, or a tombstone for a deleted thread parent (subtype "tombstone" while the thread has replies). */
/** May this conversation be a DM (or a group DM)? Only `im`/`mpim` and an unknown type (Slack didn't say) are: a public or
 * private channel never is, and a code-shaped message there is ordinary text that must be kept. */
const mayBeDm = (type: string | undefined): boolean => type === "im" || type === "mpim" || type === undefined;

export function messageWrite(team: Team, channel: string, m: Record<string, any>, type: string | undefined, mayBeDirect = mayBeDm(type)): { table: Table; row: Row } {
  if (m.subtype === "tombstone") return { table: TOMBSTONE, row: tombstone(team, channel, m.ts, type) };
  // A pairing code is a live credential: a history read can see it through the owner's sign-in and it must never land in src_slack, which agents read. Metadata is kept, text blanked. An edit's code sits under `message.text` and may arrive with no channel_type, so an unknown type counts as possibly a DM; a public or private channel's same shape is ordinary text and is kept.
  if (mayBeDirect && carriesCode(m)) return { table: MESSAGE, row: { ...messageRow(team, channel, { ...m, text: "" }, type), text: null } };
  return { table: MESSAGE, row: messageRow(team, channel, m, type) };
}

export function eventWrite(body: unknown, team: Team): { table: Table; row: Row } | null {
  const ev = rec(rec(body)?.event);
  const channel = str(ev?.channel);
  if (!ev || ev.type !== "message" || !channel) return null;
  const type = channelType(ev.channel_type);
  const raw = str(ev.channel_type);
  const mayBeDirect = raw === "im" || raw === "mpim" || raw === undefined;
  if (ev.subtype === "message_deleted") {
    const ts = str(ev.deleted_ts);
    return ts ? { table: TOMBSTONE, row: tombstone(team, channel, ts, type) } : null;
  }
  // An edit's new text lives under `message`; the DM-ness is the outer event's (the nested message has no channel_type).
  const m = ev.subtype === "message_changed" ? rec(ev.message) : ev;
  if (!m || !str(m.ts)) return null;
  return messageWrite(team, channel, m, type, mayBeDirect);
}

/** Writes to one message run one at a time: a delayed write's tombstone check and its upsert must not interleave with the reconcile's
 * tombstone of that same message, or the edit would write its text back over the tombstone that blanked it. The queue is per message,
 * not one global chain, so a write that stalls on a connection that stopped answering holds only that message: every other live and
 * gap-sync write still runs. Every src_slack message write in this process goes through `writeMessage`. */
const messageWrites = new Map<string, Promise<unknown>>();
async function writeMessage(store: SourceStore, t: Table, row: Row, baseline: boolean, mayPrecedeDelete = false): Promise<"new" | "changed" | "same"> {
  const key = `${t.name}:${t.key.map((k) => String(row[k])).join("/")}`;
  const run = (messageWrites.get(key) ?? Promise.resolve()).then(() => writeRow(store, t, row, baseline, mayPrecedeDelete));
  const tail = run.then(() => undefined, () => undefined);
  messageWrites.set(key, tail);
  try {
    return await run;
  } finally {
    // The queue drained: forget the key so the map doesn't keep an entry for every message ever written.
    if (messageWrites.get(key) === tail) messageWrites.delete(key);
  }
}
/** Writes one message row; a tombstone also blanks the message's earlier revisions in the change log, so deleted content stays readable nowhere.
 * `mayPrecedeDelete` marks a write read or delayed before a delete the store may since have recorded: Slack never undeletes, so it never revives the row. */
async function writeRow(store: SourceStore, t: Table, row: Row, baseline: boolean, mayPrecedeDelete: boolean): Promise<"new" | "changed" | "same"> {
  // A history read or a live event that waited can be older than a delete already recorded (by the live feed or the gap sync's reconcile); the tombstone wins.
  if (mayPrecedeDelete && !row.deleted && (await store.pool.query(`SELECT 1 FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND ts = $3 AND deleted`, [row.team_id, row.channel_id, row.ts])).rowCount) return "same";
  const r = await store.upsert(t, row, { baseline });
  if (row.deleted)
    await store.pool.query(`UPDATE src_slack.change SET old_value = NULL, new_value = NULL WHERE entity = 'message' AND entity_id = $1 AND field = 'text' AND (old_value IS NOT NULL OR new_value IS NOT NULL)`, [`${row.team_id}/${row.channel_id}/${row.ts}`]);
  return r;
}

/** Whether src_slack is the store from before several workspaces (no team_id on `message`): then every row in it is one workspace's. */
async function legacyStore(store: SourceStore): Promise<boolean> {
  const r = await store.pool.query(`SELECT to_regclass('src_slack.message') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'src_slack' AND table_name = 'message' AND column_name = 'team_id') AS legacy`);
  return Boolean(r.rows[0]?.legacy);
}

/** The scope row keeping the legacy store's workspace, written when first verified, so a later primary never labels rows of a workspace since disconnected. */
const LEGACY_HOME = "legacy-team";
type LegacyHome = { team: string; domain?: string };
export async function rememberLegacy(store: SourceStore, home: LegacyHome | undefined): Promise<void> {
  if (!home) return;
  if (!(await store.scope(LEGACY_HOME)).cursor) await store.saveScope(LEGACY_HOME, JSON.stringify(home), true);
}
async function legacyHome(store: SourceStore, home: LegacyHome | undefined): Promise<LegacyHome | undefined> {
  const kept = (await store.scope(LEGACY_HOME)).cursor;
  if (kept) {
    try { return JSON.parse(kept) as LegacyHome; } catch { /* ignore: an unreadable marker names nothing */ }
  }
  return home;
}

/** Tables made before src_slack held several workspaces have no team_id; every row is the primary workspace's. Moves them over in one transaction (adds and fills team_id, keys every table by it, rewrites permalinks, team-qualifies scope rows and change-log entity ids, drops views for the DDL to recreate). Refuses until a workspace is verified (`kept`, else `home`), so nothing is written under a guessed workspace. A no-op once done. */
export async function migrateLegacy(store: SourceStore, home: LegacyHome | undefined, kept?: LegacyHome | undefined): Promise<void> {
  if (!(await legacyStore(store))) return;
  const p = kept ?? home;
  if (!p) throw new Error("src_slack predates workspaces and neither the bot nor slack-mcp names its workspace yet: nothing is written until one does");
  // A workspace disconnected before its address was read has none: its rows keep their links rather than a guessed domain (the purge still finds them by team id).
  const host = p.domain ? `https://${p.domain}.slack.com/archives/` : undefined;
  const c = await store.pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL statement_timeout = 0"); // every row is rewritten once: longer than a pass's statements
    for (const v of ["threads", "changes", "messages"]) await c.query(`DROP VIEW IF EXISTS src_slack.${v}`);
    for (const t of [MESSAGE, CHANNEL, USERS]) {
      await c.query(`ALTER TABLE src_slack.${t.name} ADD COLUMN team_id text`);
      await c.query(`UPDATE src_slack.${t.name} SET team_id = $1${t === MESSAGE && host ? ", permalink = replace(permalink, 'https://slack.com/archives/', $2)" : ""}`, t === MESSAGE && host ? [p.team, host] : [p.team]);
      await c.query(`ALTER TABLE src_slack.${t.name} ALTER COLUMN team_id SET NOT NULL, DROP CONSTRAINT ${t.name}_pkey, ADD PRIMARY KEY (${t.key.join(", ")})`);
    }
    await c.query(`UPDATE src_slack.scope SET scope = $1 || ':' || scope`, [p.team]);
    await c.query(`UPDATE src_slack.change SET entity_id = $1 || '/' || entity_id${host ? ", url = replace(url, 'https://slack.com/archives/', $2)" : ""}`, host ? [p.team, host] : [p.team]);
    await c.query("COMMIT");
  } catch (err) {
    // ignore: the rollback of a failed write; the write's own error is handled around it
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

const readied = new WeakSet<SourceStore>();
export async function ready(store: SourceStore, home: LegacyHome | undefined): Promise<void> {
  if (readied.has(store)) return;
  // A legacy store keeps its own workspace before the migration relabels its rows; a fresh store gets the schema first, then the same mark, which keeps its home stable across a later primary.
  const legacy = await legacyStore(store);
  if (legacy) {
    await rememberLegacy(store, home);
    await migrateLegacy(store, home, await legacyHome(store, home));
  }
  await store.migrate(DDL);
  if (!legacy) await rememberLegacy(store, home);
  readied.add(store);
}
function isReady(store: SourceStore): boolean {
  return readied.has(store);
}

export async function purge(store: SourceStore, team: string): Promise<void> {
  // A store still to migrate has no team_id: its rows are the legacy home's and only that home's purge may prepare it; a different team's rows can't be there, so this is a no-op, never a migration under a guessed workspace.
  if (!isReady(store) && (await legacyStore(store)) && (await legacyHome(store, undefined))?.team !== team) return;
  for (const t of ["message", "channel", "users"]) await store.pool.query(`DELETE FROM src_slack.${t} WHERE team_id = $1`, [team]);
  await store.pool.query(`DELETE FROM src_slack.change WHERE starts_with(entity_id, $1 || '/')`, [team]);
  await store.pool.query(`DELETE FROM src_slack.scope WHERE starts_with(scope, $1 || ':')`, [team]);
  await store.pool.query(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status) VALUES ('slack', 'gap-sync:' || $1, now(), 0, NULL, 'retired')`, [team]);
}

/** The connect-level failures the SDK's warehouse gate caches (kernel/sdk/src/source-store.ts `UNREACHABLE`): while one is open every
 * call is refused with the cached code until its next probe. The tee holds such an event through the backoff instead of dropping it,
 * because the gap sync only re-reads BASELINE_DAYS and never fills in an older delete. */
const CONNECT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);
function connectCode(err: unknown): string | undefined {
  // as: an error crossing the boundary from `pg`/Node has its code on it (or on its cause), which is all this reads.
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof e?.code === "string" ? e.code : typeof e?.cause?.code === "string" ? e.cause.code : undefined;
  return code && CONNECT_CODES.has(code) ? code : undefined;
}

/** The SDK's `UNREACHABLE_RETRY_MS`: a held event wakes for the gate's next probe this long after it was refused, so an idle
 * workspace recovers too; a new event nudges the same wait earlier. */
const PROBE_MS = 60_000;

/** The tee: writes each primary-workspace event in arrival order (an edit after its message), never blocking or failing the caller. Events of other workspaces, or before slack-mcp names the primary, are left to the gap sync. While the warehouse is unreachable at most MAX_PENDING writes wait; the rest are dropped (the gap sync fills them in). A write refused at connect level is held, not dropped: the chain retries it when the next event arrives or the gate's next probe is due, and it keeps counting as pending so a real backlog still drops at the limit. The one event whose arrival wakes a held write over a full backlog is kept (one over the bound), so a delete arriving as the store recovers is not dropped before the backlog drains. */
const MAX_PENDING = 5000;
export function slackTee(store: SourceStore, log: Logger, bot: () => Promise<Team | undefined>, legacy: () => Promise<Team | undefined> = bot): (body: unknown) => void {
  let chain = Promise.resolve();
  let pending = 0;
  let lastWarn = 0;
  /** Wakes the held write's wait: set while a connect-level backoff is waiting. */
  let wake: (() => void) | undefined;
  /** How many writes have entered a backoff since the queue last drained: an event enqueued while one was open waited too, and its
   * content may already be older than a tombstone the gap sync recorded. */
  let holds = 0;
  const warn = (msg: string, err?: unknown) => {
    if (Date.now() - lastWarn > 60_000) (lastWarn = Date.now()), log.warn({ err: String(err ?? "").slice(0, 300), pending }, msg);
  };
  /** Waits for the gate's next probe, or for the next event to nudge it, whichever comes first. */
  const backoff = () => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); wake = undefined; resolve(); };
    const timer = setTimeout(done, PROBE_MS);
    timer.unref?.();
    wake = done;
  });
  const write = async (body: unknown, delayed = false) => {
    const team = await bot();
    if (!team) return warn("src_slack: the bot's workspace isn't known yet; the gap sync fills it in");
    // The bot's workspace is what a live row needs; only a store still to migrate asks slack-mcp for the legacy home, so a ready store never waits on a relay round trip. A relay that can't answer leaves the home unnamed rather than the event unwritten.
    // ignore: a failed read reads as none
    if (!isReady(store)) await ready(store, await legacy().catch(() => undefined));
    if (rec(body)?.team_id !== team.team) return warn("src_slack: a live event not of the bot's workspace; the gap sync fills it in");
    const w = eventWrite(body, team);
    // An event that waited on the backoff may predate a tombstone the gap sync's reconcile wrote meanwhile: it must not revive the text.
    if (w) await writeMessage(store, w.table, w.row, false, delayed);
  };
  return (body) => {
    try {
      if (rec(rec(body)?.event)?.type !== "message") return;
      // An event nudges a held write: the backlog may have drained by now, and the wake is what makes the recovery event count below.
      const woke = wake !== undefined;
      wake?.();
      // A full backlog drops new events, but not the one whose arrival woke a held write: the store may be recovering, and a delete
      // arriving then must not be lost while the backlog drains. Exactly one is kept over the bound; the next event is dropped again.
      if (pending >= MAX_PENDING && !(woke && pending === MAX_PENDING)) return warn("src_slack backlog full; dropping events (the gap sync fills them in)");
      pending++;
      chain = chain
        .then(async () => {
          // An event that starts while a hold is open waited behind it (it was queued before that write finished), so it may predate a tombstone too.
          let delayed = holds > 0;
          for (;;) {
            try {
              return await write(body, delayed);
            } catch (err) {
              const code = connectCode(err);
              if (!code) return warn("src_slack write failed (the gap sync fills it in)", err);
              warn(`src_slack warehouse unreachable (${code}); holding the event for its next probe`, err);
              delayed = true;
              holds++;
              await backoff();
            }
          }
        })
        .finally(() => {
          pending--;
          // The queue is drained: the next events are fresh again and skip the tombstone check.
          if (!pending) holds = 0;
        });
    } catch (err) {
      warn("src_slack event not understood", err);
    }
  };
}

export type Api = (method: string, params: Record<string, string>) => Promise<Record<string, any>>;

/** Slack Web API GET as the owner through slack-mcp's relay (`base`, its key), in workspace `team` (the primary without one); waits out 429s (Retry-After). */
export function slackApi(base: string, key: string, team?: string, fetchFn: typeof fetch = fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Api {
  return async (method, params) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(`${base}/internal/slack/${method}?${new URLSearchParams({ ...params, ...(team ? { team } : {}) })}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 429 && attempt < 5) {
        await sleep((Number(res.headers.get("retry-after")) || 30) * 1000);
        continue;
      }
      const json = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!json.ok) throw new Error(`slack ${method}: ${json.error ?? res.status}`);
      return json;
    }
  };
}

/** Slack's pages, `limit` a page. `pageDone` runs after a page's items were consumed and before the next is asked for, so a reader
 * that saves per page keeps a page it finished even when the next one times out; it hears whether another page follows. */
async function* pages(api: Api, method: string, params: Record<string, string>, key: string, pageDone?: (more: boolean) => Promise<void>): AsyncGenerator<Record<string, any>> {
  let cursor = "";
  do {
    const r = await api(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) });
    for (const x of r[key] ?? []) yield x;
    cursor = r.response_metadata?.next_cursor ?? "";
    await pageDone?.(!!cursor);
  } while (cursor);
}

export const BASELINE_DAYS = 7;
const DAY = 86_400_000;
/** How long a search or list API may take to show an item: a sync re-reads this far behind its newest item (unchanged rows are no-ops). */
const LATE_WINDOW_MS = 2 * 3_600_000;
const tsAt = (ms: number) => (ms / 1000).toFixed(6);

const THREAD_WATCH = 2000;
const THREAD_SWEEP = 200;
// The channels each store's live workspace has checked since this process started.
const sweptLive = new WeakMap<SourceStore, Set<string>>();
const RESTART_GAP_MS = 30 * 60_000;
const PASS_BUDGET_MS = 10 * 60_000;
const PERMANENT = /channel_not_found|not_in_channel|missing_scope|is_archived|access_denied/;
// A thread Slack can't resolve doesn't make its channel unreadable: it is skipped, counted, and left out of the reconcile tombstones so its replies aren't taken for deleted.
const GONE_THREAD = /thread_not_found/;
// A read that ran out of time (the relay's own 30 s AbortSignal.timeout, or a fetch/undici timeout surfacing as its message): the channel
// stays due, its saved cursor is where the next pass resumes, and the pass records itself unfinished instead of failing whole.
function isTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown })?.name;
  if (name === "AbortError" || name === "TimeoutError" || name === "HeadersTimeoutError" || name === "BodyTimeoutError") return true;
  // AbortSignal.timeout's DOMException and undici's own timeout, also when a wrapper kept only the message.
  return /aborted due to timeout|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT/i.test(String((err as Error)?.message ?? err));
}

/** The reconcile cycle in `<team>:reconcile-cycle`'s cursor: its start and the conversations it has covered. A cycle saved before
 * the covered set existed carries its start alone, so it resumes with an empty set. */
function cycleState(cursor: string | null): { start: number; covered: string[] } | null {
  if (!cursor) return null;
  if (!cursor.startsWith("{")) return { start: Number(cursor), covered: [] };
  try {
    const v = JSON.parse(cursor) as { start?: unknown; covered?: unknown }; // as: the scope cursor is JSON this writer saved
    return typeof v.start === "number" && Array.isArray(v.covered) ? { start: v.start, covered: v.covered.filter((x): x is string => typeof x === "string") } : null;
  } catch {
    return null;
  }
}

/**
 * The outbox to the kernel's log, in slack-live's sqlite: every kept event, attested, oldest first, until the kernel has answered
 * for it (a refusal is set aside, never retried). `replay:<event id>` kv rows hold events not attested yet (a gap-pass message whose
 * attest failed): each `pass` attests them into the outbox first, never through `forward` again, so the seen mark and a bound
 * channel's admission they already passed don't drop them. `pass` is a drainLoop flush.
 */
export function kernelQueue(db: DatabaseSync, kv: Kv, attest: (e: SourceEvent) => Promise<SourceEvent>, now = () => Date.now()) {
  const box = outbox(db, "kernel", now);
  // One pending row per event id, as before: a Slack redelivery while the first is still queued adds nothing.
  const queued = db.prepare(`SELECT 1 FROM outbox WHERE target = 'kernel' AND dead = 0 AND json_extract(payload, '$.id') = ? LIMIT 1`);
  const push = (e: SourceEvent) => { if (!queued.get(e.id)) box.push(e); };
  const list = (prefix: string) => kv.list(prefix).map(([k, v]) => ({ k, ...(JSON.parse(v) as { e: SourceEvent; at?: number }) })).sort((x, y) => (x.at ?? 0) - (y.at ?? 0));
  // Releases before the SDK outbox kept attested events as `outbox:<event id>` kv rows: they move over once, in their order.
  tx(db, () => { for (const r of list("outbox:")) { push(r.e); kv.del(r.k); } });
  return {
    keep: push,
    keepUnverified: (e: SourceEvent): void => { if (!kv.get(`replay:${e.id}`)) kv.set(`replay:${e.id}`, JSON.stringify({ e, at: now() })); },
    pass: (post: EventPost, onRefused: (r: { id: string; why: string }) => void) => {
      const send = box.events(post, onRefused);
      return async () => {
        for (const r of list("replay:")) {
          // One whose attest fails again waits for the next pass.
          // ignore: a failed read reads as none
          const a = await attest(r.e).catch(() => undefined);
          if (a) tx(db, () => { push(a); kv.del(r.k); });
        }
        return send();
      };
    },
  };
}


/** The workspace with the live feed: the one slack-live's own bot token verified (`bot`), else what slack-mcp holds for it, else the primary. */
export const homeOf = (ws: Workspaces, bot?: string) => bot ?? ws.bot ?? ws.primary;
/** `w` as an extra workspace, or undefined for the bot's (the primary when there is no bot). Throws while slack-mcp doesn't know its domain (no link is guessed). */
const extraOf = (ws: Workspaces, w: Workspace, bot?: string): Extra | undefined => (homeOf(ws, bot) === w.team_id ? undefined : { ...teamOf(w), ...(w.name ? { name: w.name } : {}), ...(w.user_id ? { owner: w.user_id } : {}) });

/** A workspace without the live feed (the bot lives elsewhere): the gap pass is its only reader. Its events are namespaced by team (`<team>:<channel>`, `<team>:<channel>:<ts>`), so no id collides with another workspace's or the primary's, and only what needs the owner is posted (a DM, a group DM, a mention of them: `data.catch_up`), not every channel's chatter. `owner`: the owner's user id there, to see mentions. */
export type Extra = { team: string; domain: string; name?: string; owner?: string };

/** A message as an event: the primary's as the live feed makes it (same id, so a gap pass and a live copy are one); an extra workspace's namespaced, DM-or-mention only, never addressed to a bot, never top-level `from_owner` (summoning is the bot workspace's), the owner's own message marked `data.from_owner` so triage can see it answers an open task, the channel named by `name`. */
export function messageEvent(m: Record<string, any>, channel: string, type: string | undefined, name: string | undefined, o: { ownerId?: string; route?: Route; extra?: Extra }): SourceEvent | null {
  const x = o.extra;
  const e = toSourceEvent({ event: { ...m, type: "message", channel, channel_type: type }, authorizations: [{ is_bot: false }] }, x ? x.owner : o.ownerId, x ? undefined : o.route);
  if (!e || !x) return e;
  if (!e.data?.catch_up) return null;
  // The owner's authorship stays a signal for triage (data.from_owner, which its rules read), never the top-level flag the summon path claims.
  const { from_owner: owner, ...rest } = e;
  return { ...rest, id: `${x.team}:${e.id}`, resource: `${x.team}:${channel}`, url: permalink(channel, String(m.ts), x.domain), data: { catch_up: true, team: x.team, ...(owner ? { from_owner: true } : {}), ...(x.name ? { workspace: x.name } : {}), ...(name && (type === "public" || type === "private") ? { resource_name: `#${name.slice(0, 80)}` } : {}) } };
}

/** One time-boxed gap-sync pass over the conversations the owner is in in workspace `team`, oldest-synced first, stopping once `budgetMs` is spent (at least one conversation per pass). A channel's first pass is its baseline (last BASELINE_DAYS days); later passes read from its cursor (newest ts seen). A reconcile cycle (weekly, and once for the first baseline) re-reads the last week of each channel and its threads and tombstones messages Slack no longer returns; it spans passes and is recorded done only when every conversation was covered. People (users.list) refresh daily. Every scope it keeps is the workspace's (`<team>:channel:<id>`, `<team>:users`, ...). New messages go to `forward`, late, like live ones (from_owner only where `ownerId` is the author). Returns rows written with a difference; the caller makes the schema ready (gapPass). `pass`: the caller's ingest-run counters,
  set like a writer's (a pass that stopped on time or a timeout records its counters with `finished` false, and the scope gets a
  gap marker) so a 0-row pass after a gap is not read as a clean one. `gaps`: where the caller collects the reason a timeout left
  the pass unfinished, to file its marker after its ingest-run row (a marker before that row would be cleared by it); `passScope`
  is that row's scope, the one the marker must carry to be cleared by the next normal pass. */
export async function gapSync(store: SourceStore, api: Api, team: Team, now = Date.now(), log?: Pick<Logger, "warn" | "info">, budgetMs = PASS_BUDGET_MS, forward?: (e: SourceEvent) => Promise<void>, ownerId?: string, route?: Route, live = false, unverified?: (e: SourceEvent) => void, extra?: Extra, pass?: Pass, gaps?: string[], passScope = `${team.team}:gap-sync`): Promise<number> {
  const T = team.team;
  const started = Date.now();
  let written = 0;
  const skipped: string[] = [];
  const skippedThreads: string[] = [];
  // Channels a timeout stopped mid-read (or whose thread was left pending): each is a stretch the feed may have missed, and its
  // saved per-page cursor is where that scope's next pass recovers it.
  const unfinished = new Set<string>();
  const timedOut = new Set<string>(); // channels whose own read timed out: never added to the cycle's covered set
  const put = async (t: Table, row: Row, baseline: boolean) => void ((await store.upsert(t, row, { baseline })) !== "same" && written++);

  const people = await store.scope(`${T}:users`);
  if (!people.cursor || now - Number(people.cursor) > DAY) {
    for await (const u of pages(api, "users.list", {}, "members"))
      await put(USERS, { team_id: T, user_id: u.id, handle: u.name ?? null, display_name: u.profile?.display_name || u.real_name || null, email: u.profile?.email ?? null, is_bot: !!u.is_bot, tz: str(u.tz) ?? null, tz_offset: Number.isInteger(u.tz_offset) ? u.tz_offset : null, title: str(u.profile?.title) ?? null, deleted: !!u.deleted }, !people.baselined);
    await store.saveScope(`${T}:users`, String(now), true);
  }

  // The reconcile cycle in progress (its start and the conversations already covered), or a new one while the first
  // baseline is open or a week has passed. Older cycles held the start alone, so they resume with an empty covered set.
  const rec = await store.scope(`${T}:reconcile`);
  const cyc = cycleState((await store.scope(`${T}:reconcile-cycle`)).cursor);
  let cycleStart: number | null = cyc && cyc.start > Number(rec.cursor ?? 0) ? cyc.start : null;
  let coveredIds = new Set(cycleStart === null ? [] : cyc!.covered);
  if (cycleStart === null && (!rec.baselined || now - Number(rec.cursor) > 7 * DAY)) {
    cycleStart = now;
    coveredIds = new Set();
    await store.saveScope(`${T}:reconcile-cycle`, JSON.stringify({ start: now, covered: [] }), true);
  }
  // Coverage is saved as each conversation completes, not only when the pass ends: a pass that fails part way through
  // (a rate limit, the database, the network) keeps the conversations it did cover, so repeated failures don't restart the
  // cycle from an empty set.
  const saveCycle = async () => {
    if (cycleStart !== null) await store.saveScope(`${T}:reconcile-cycle`, JSON.stringify({ start: cycleStart, covered: [...coveredIds] }));
  };
  const reconcile = !!rec.baselined && cycleStart !== null;

  const convs: { id: string; type: ReturnType<typeof conversationType>; name?: string }[] = [];
  for await (const c of pages(api, "users.conversations", { types: "public_channel,private_channel,mpim,im", exclude_archived: "true" }, "channels")) {
    const type = conversationType(c);
    await put(CHANNEL, { team_id: T, channel_id: String(c.id), name: c.name ?? c.user ?? null, channel_type: type }, false);
    convs.push({ id: String(c.id), type, ...(c.name ? { name: String(c.name) } : {}) });
    if (type === "im" && c.user && !extra) route?.peers?.set(String(c.id), String(c.user));
  }
  // users.conversations lists only conversations the owner is in; messages also arrive (events) from public channels they
  // aren't in, which then have no channel row and so no name. Look those up (and backfill existing rows) by channel id.
  const orphans = await store.pool.query(`SELECT DISTINCT channel_id FROM src_slack.message m WHERE team_id = $1 AND NOT EXISTS (SELECT 1 FROM src_slack.channel c WHERE c.team_id = m.team_id AND c.channel_id = m.channel_id)`, [T]);
  const unnamed: string[] = [];
  for (const { channel_id: id } of orphans.rows as { channel_id: string }[]) {
    if (Date.now() - started >= budgetMs) break; // the rest next pass
    try {
      const c = (await api("conversations.info", { channel: id })).channel ?? {};
      await put(CHANNEL, { team_id: T, channel_id: id, name: c.name ?? c.user ?? null, channel_type: conversationType(c) }, false);
    } catch (err) {
      unnamed.push(`${id}: ${String((err as Error)?.message ?? err).slice(0, 80)}`);
      // A channel Slack won't describe gets a nameless row, so it isn't asked again every pass; transient errors retry.
      if (PERMANENT.test(String(err))) await put(CHANNEL, { team_id: T, channel_id: id, name: null, channel_type: null }, false);
    }
  }
  if (unnamed.length) log?.warn({ unnamed: unnamed.slice(0, 20), count: unnamed.length }, "src_slack couldn't name some channels");
  const chan = `${T}:channel:`;
  const synced = await store.scopesByPrefix(chan);
  const at = (id: string) => synced.get(`${chan}${id}`)?.syncedAt ?? -1; // never synced sorts first
  // A cycle's due set is the conversations it has not covered yet; a dormant pass (no cycle open) reads the incremental
  // list. A conversation read short of its week, or timed out, is never added to the covered set and so stays due.
  const todo = convs.filter((c) => cycleStart === null || !coveredIds.has(c.id)).sort((a, b) => at(a.id) - at(b.id));
  let handled = 0;

  // News goes to the event log like a live message, late: a row new to the store, past the channel's history line (never baseline). The event id is the message's, so the router drops one that also arrived live. Best effort: a failure is logged, never fails the pass.
  const forwardNews = async (id: string, type: string | undefined, m: Record<string, any>, r: string, baseline: boolean) => {
    if (!forward || baseline || r !== "new" || m.subtype === "tombstone") return;
    // A pairing code is a live credential: the warehouse row is blanked and the router mustn't see its raw text either; an unknown type may be a DM, so it is skipped too.
    if ((type === "im" || type === "mpim" || type === undefined) && carriesCode(m)) return;
    const e = messageEvent(m, id, type, names.get(id), { ownerId, route, extra });
    if (e) await forward(e).catch((err: unknown) => { unverified?.(e); log?.warn({ err: String(err) }, "gap-pass message couldn't be attested; kept for the next try"); });
  };

  const names = new Map(convs.flatMap((c) => (c.name ? [[c.id, c.name] as const] : [])));
  // `line`: the channel's history line (Slack seconds). A row at or before it is baseline; a row after it that is new to the store is news, wherever it was found (a late listing, a thread sweep, a retried thread).
  const readThread = async (id: string, type: string | undefined, ts: string, oldest: string | undefined, line: number, seen: Set<string>) => {
    for await (const m of pages(api, "conversations.replies", { channel: id, ts, ...(oldest ? { oldest } : {}) }, "messages")) {
      seen.add(m.ts);
      if (oldest && m.ts === ts && Number(ts) <= Number(oldest)) continue; // the parent comes back with every page
      const w = messageWrite(team, id, m, type);
      const baseline = Number(m.ts) <= line;
      const r = await writeMessage(store, w.table, w.row, baseline, true);
      if (r !== "same") written++;
      await forwardNews(id, type, m, r, baseline);
    }
  };

  // Threads an earlier pass couldn't read are retried every pass, whether or not their channel is due; a thread that still fails stays listed.
  // A channel's history line is saved as `<scope>:from` when a read starts with no cursor (its first, or after it was skipped):
  // what existed then is history, even when Slack lists it late. A channel read before lines existed gets its last read less the
  // overlap (not its cursor: a quiet channel's newest message can be weeks old, and the replies under it were never all stored).
  const lineOf = (scope: string) => { const st = synced.get(scope); return synced.get(`${scope}:from`)?.cursor ?? (st?.cursor ? tsAt(st.syncedAt - LATE_WINDOW_MS) : undefined); };
  const due = new Set(todo.map((c) => c.id));
  const typeById = new Map(convs.map((c) => [c.id, c.type]));
  let retriedChannels = 0;
  for (const [key, st] of synced) {
    if (!key.endsWith(":threads") || !st.cursor) continue;
    const id = key.slice(chan.length, -":threads".length);
    if (due.has(id)) continue; // its own pass retries them
    if (retriedChannels++ > 0 && Date.now() - started >= budgetMs) break;
    const left: string[] = [];
    for (const ts of st.cursor.split(",").filter(Boolean)) {
      try {
        await readThread(id, typeById.get(id), ts, undefined, Number(lineOf(`${chan}${id}`) ?? Infinity), new Set());
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        if (PERMANENT.test(msg)) { // the channel is unreadable for good (left, archived): its pending threads are dropped, not retried forever
          skipped.push(`${id}: ${msg.slice(0, 80)}`);
          left.length = 0;
          break;
        }
        if (!GONE_THREAD.test(msg) && !isTimeout(err)) throw err;
        left.push(ts);
        if (isTimeout(err)) unfinished.add(`${chan}${id}`);
        skippedThreads.push(`${id}/${ts}: ${msg.slice(0, 80)}`);
      }
    }
    await store.saveScope(key, left.join(","));
  }

  for (const { id, type } of todo) {
    if (handled > 0 && Date.now() - started >= budgetMs) break;
    handled++;
    try {
    const scope = `${chan}${id}`;
    const st = synced.get(scope) ?? { baselined: false, cursor: null };
    const weekAgo = tsAt(now - BASELINE_DAYS * DAY);
    // A message Slack lists late lands behind the cursor: each read starts LATE_WINDOW_MS before it (a row already written is "same", so only a late one is new and is posted). The weekly reconcile reads the week, or from the cursor when that is older (a long outage).
    // A history read reaches back from the newest page to `oldest`, and Slack only pages downward by cursor, so a pass that times out
    // mid-read keeps its lower bound and how far down it got (`<scope>:backfill`) and the next pass asks again with `latest` at that
    // point: saving the newest ts alone would put the pages below it out of every later read.
    const backKey = `${scope}:backfill`;
    const back = (() => { try { return JSON.parse((synced.get(backKey)?.cursor ?? "").trim() || "null") as { oldest: string; latest?: string; threads?: string[] } | null; } catch { return null; } })();
    // The restart thread sweep is decided before the read: the per-page cursor save below stamps the channel this cycle, so a
    // later pass can no longer tell the live feed was down and must keep the decision (`<scope>:sweep-pending`) until the sweep
    // finishes. It names the stored parents the sweep is to read, so a page-save interrupt doesn't lose them.
    const sweepKey = `${scope}:sweep-pending`;
    const pendingSweep = (synced.get(sweepKey)?.cursor ?? "").split(",").filter(Boolean);
    const resuming = pendingSweep.length > 0;
    // A resumed read saw only part of the reconcile's week: it may not tombstone, and the cycle is not closed by it.
    let compared = !resuming && !back;
    let complete = true; // this pass read the channel (history and threads) whole: a later page leaves it false
    const oldest = back?.oldest ?? (st.cursor ? tsAt(Math.min(Number(st.cursor) * 1000 - LATE_WINDOW_MS, reconcile ? Number(weekAgo) * 1000 : Infinity)) : weekAgo);
    let newest = st.cursor ?? oldest;
    const seen = new Set<string>();
    const threads = new Set<string>();
    for (const ts of back?.threads ?? []) threads.add(ts); // named by a page an earlier pass read
    const readFrom = tsAt(Date.now()); // messages newer than the reads began (live arrivals) aren't in `seen`, and aren't tombstoned
    const line = st.cursor ? lineOf(scope)! : tsAt(now);
    if (synced.get(`${scope}:from`)?.cursor !== line) await store.saveScope(`${scope}:from`, line);
    // History lists only what is newer than the cursor: a first reply to a parent older than the window would never name a thread.
    // Every stored root is a candidate, not only one with a reply already stored; newest first.
    const parentsOf = async (limit: number) => (await store.pool.query(`SELECT ts FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND (thread_ts IS NULL OR thread_ts = ts) AND NOT deleted ORDER BY ts DESC LIMIT $3`, [T, id, limit])).rows.map((r) => String(r.ts));
    // The live workspace's socket delivers replies, except while slack-live was down: the first pass after a start that finds the
    // channel unread for longer than a few passes checks its newest stored parents once. The decision is taken before the read and
    // kept (`<scope>:sweep-pending`) with the parents it names, because the per-page cursor save stamps the channel this cycle and a
    // resumed pass can no longer tell the feed was down.
    const swept = sweptLive.get(store) ?? new Set<string>();
    sweptLive.set(store, swept);
    if (!resuming && live && !!st.cursor && !swept.has(scope) && now - at(id) > RESTART_GAP_MS) {
      const parents = await parentsOf(THREAD_SWEEP);
      if (parents.length) await store.saveScope(sweepKey, parents.join(","));
    }
    // The channel cursor is saved as each history page ends, so a thread sweep (or a page) that times out loses at most the page
    // it was reading: the next pass resumes from there, not from `oldest`. 200 a page, so it is one short write per page.
    // Only a page that read a newer message moves the cursor here: the final save below still records `oldest` for a channel
    // with nothing new, so a later pass asks Slack from there, but a page of nothing never writes a cursor backwards.
    let advanced = false;
    let readDownTo: string | undefined;
    // The threads this read found are kept with its position too: a resumed read starts below the pages that named them.
    // After a page: the cursor is the newest ts so far (so the next pass's forward read starts there), and while pages remain
    // the backfill's `latest` is the lowest ts read, so the next pass continues downward from it rather than skipping the rest.
    let wroteBack = false;
    const savePage = async (more: boolean) => {
      // A read is complete once its last page is read; one that still has pages below it is not, however it started.
      complete = !more;
      if (more) {
        wroteBack = true;
        await store.saveScope(backKey, JSON.stringify({ oldest, ...(readDownTo ? { latest: readDownTo } : {}), ...(threads.size ? { threads: [...threads] } : {}) }));
      } else if (wroteBack || back) await store.saveScope(backKey, ""); // the read finished whole: nothing left below the cursor
      if (advanced) await store.saveScope(scope, newest, true);
    };
    for await (const m of pages(api, "conversations.history", { channel: id, oldest, ...(back?.latest ? { latest: back.latest } : {}) }, "messages", savePage)) {
      seen.add(m.ts);
      const w = messageWrite(team, id, m, type);
      const isBaseline = Number(m.ts) <= Number(line);
      const r = await writeMessage(store, w.table, w.row, isBaseline, true);
      if (r !== "same") written++;
      await forwardNews(id, type, m, r, isBaseline);
      if (Number(m.ts) > Number(newest)) (newest = m.ts), (advanced = true);
      if (!readDownTo || Number(m.ts) < Number(readDownTo)) readDownTo = m.ts;
      if (m.reply_count && Number(m.latest_reply) > Number(oldest)) threads.add(m.ts);
    }
    const active = await store.pool.query(`SELECT DISTINCT thread_ts FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND thread_ts IS NOT NULL AND source_ts > now() - $3::interval`, [T, id, reconcile ? "7 days" : "1 day"]);
    for (const r of active.rows) threads.add(r.thread_ts);
    const pendingKey = `${scope}:threads`;
    const pendingList = ((await store.scope(pendingKey)).cursor ?? "").split(",").filter(Boolean);
    const pending = new Set(pendingList);
    for (const ts of pending) threads.add(ts);
    // The live workspace's socket delivers replies, except while slack-live was down: the first pass after a start that finds the
    // channel unread for longer than a few passes checks its newest stored parents once, kept from before the read when a page
    // timed out.
    if (resuming) for (const ts of pendingSweep) threads.add(ts);
    else for (const ts of ((await store.scope(sweepKey)).cursor ?? "").split(",").filter(Boolean)) threads.add(ts);
    // A polled workspace has no socket: the weekly reconcile checks a bounded, rotating slice of its stored parents.
    if (reconcile && !live) {
      const parents = await parentsOf(THREAD_WATCH);
      if (parents.length) {
        const n = Math.min(THREAD_SWEEP, parents.length);
        const sliceKey = `${scope}:sweep`;
        const from = (Number((await store.scope(sliceKey)).cursor ?? 0) || 0) % parents.length;
        for (let i = 0; i < n; i++) threads.add(parents[(from + i) % parents.length]!);
        await store.saveScope(sliceKey, String((from + n) % parents.length));
      }
    }
    const gone = new Set<string>();
    const list = [...threads];
    for (let i = 0; i < list.length; i++) {
      const ts = list[i]!;
      try {
        // A thread a pass left pending is read whole: its replies may sit below a bound that has since moved on.
        await readThread(id, type, ts, pending.has(ts) ? undefined : oldest, Number(line), seen);
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        // A timed-out thread is not gone: it stays pending (retried next pass), like a thread Slack can't resolve. The pass
        // stops sweeping this channel on a timeout and keeps every thread it had not reached: passes are time-bounded.
        if (!GONE_THREAD.test(msg) && !isTimeout(err)) throw err;
        if (isTimeout(err)) {
          for (const rest of list.slice(i)) gone.add(rest);
          unfinished.add(scope);
          timedOut.add(id);
          skippedThreads.push(`${id}: stopped after ${i} of ${list.length} threads: ${msg.slice(0, 80)}`);
          break;
        }
        gone.add(ts);
        skippedThreads.push(`${id}/${ts}: ${msg.slice(0, 80)}`);
      }
    }
    if (gone.size || pendingList.length) await store.saveScope(pendingKey, [...gone].join(",")); // not done: retried next pass
    // The restart sweep read every parent it was given (a timeout above kept its list and ended the channel's sweep): done.
    if (!timedOut.has(id) && (await store.scope(sweepKey)).cursor) await store.saveScope(sweepKey, "");
    if (live) swept.add(scope); // only once its threads were read: a failed pass sweeps again
    // A read that resumed below an earlier pass's pages saw only part of the week (`seen` is this pass's pages): tombstoning
    // against it would delete rows that pass read. The whole week is compared only by a read that started at its top.
    if (reconcile && !back?.latest && !timedOut.has(id)) {
      const ours = await store.pool.query(`SELECT ts FROM src_slack.message WHERE team_id = $5 AND channel_id = $1 AND NOT deleted AND ts > $2 AND ts < $4 AND (thread_ts IS NULL OR thread_ts = ts OR thread_ts = ANY($3))`, [id, weekAgo, [...threads].filter((t) => !gone.has(t)), readFrom, T]);
      for (const r of ours.rows) if (!seen.has(r.ts) && (await writeMessage(store, TOMBSTONE, tombstone(team, id, r.ts, type), false)) !== "same") written++;
    }
    await store.saveScope(scope, newest, true);
    // A forward read's reconcile-week tombstones are not its work; a reconcile only covers the channel when its whole week was compared.
    if (!reconcile) compared = true;
    if (reconcile && !compared) complete = false;
    if (complete && !timedOut.has(id)) {
      coveredIds.add(id);
      await saveCycle();
    }
    } catch (err) {
      // Only errors that won't go away are skipped; anything else (rate limits, network, the database) fails the pass,
      // so it retries and a reconcile isn't recorded as done with channels missing. A timeout is the one that is not a
      // failure of the whole workspace: the channel's per-page cursor is saved, it stays due next pass, and the pass
      // continues to the other channels, recorded unfinished.
      const msg = String((err as Error)?.message ?? err);
      if (isTimeout(err)) {
        unfinished.add(`${chan}${id}`);
        timedOut.add(id);
        continue;
      }
      if (!PERMANENT.test(msg)) throw err;
      skipped.push(`${id}: ${msg.slice(0, 80)}`);
      await store.saveScope(`${chan}${id}`, null); // the channel is gone: covered this cycle and back of the line, never retried forever
      coveredIds.add(id);
      await saveCycle();
    }
  }
  if (skipped.length) log?.warn({ skipped: skipped.slice(0, 20), count: skipped.length }, "src_slack gap sync skipped conversations it couldn't read");
  if (skippedThreads.length) log?.warn({ skipped: skippedThreads.slice(0, 20), count: skippedThreads.length }, "src_slack gap sync skipped threads it couldn't read");
  // A timed-out channel, or one whose history or sweep was left unfinished, was not added to the covered set: the reconcile
  // waits for it, however many passes it takes.
  const left = todo.filter((c) => !coveredIds.has(c.id)).length;
  log?.info({ team: T, processed: handled, pending: todo.length, listed: convs.length, left }, `src_slack gap sync of ${T}: ${handled} of ${todo.length} pending conversations this pass (${convs.length} listed)`);
  if (cycleStart !== null) {
    await saveCycle();
    if (left === 0) await store.saveScope(`${T}:reconcile`, String(cycleStart), true);
    if (pass) {
      pass.total = todo.length;
      pass.fetched = handled;
      // `finished` is true only when the pass ran from its scope's start to its end: a budget stop leaves channels due.
      pass.finished = unfinished.size === 0 && left === 0;
    }
  }
  // One marker per unfinished catch-up, under the pass's own scope (`<team>:gap-sync`, the scope the caller's normal row
  // carries) so that row is its recovery (the SDK's gap row is best effort and never throws). The caller files it after its
  // own pass row, which would otherwise be read as the recovery.
  if (unfinished.size) {
    const why = `timed out; ${unfinished.size} channel(s) resume next pass: ${[...unfinished].slice(0, 5).map((x) => x.slice(chan.length)).join(", ")}`;
    if (gaps) gaps.push(why);
    else await store.gap("slack", passScope, why);
  }
  return written;
}

export type Replay = { bot?: string; forward?: (e: SourceEvent) => Promise<void>; ownerId?: string; route?: Route; unverified?: (e: SourceEvent) => void };

/** One gap pass over every connected workspace: first rows of workspaces slack-mcp lists as removed are deleted (and reported purged); then each workspace's gapSync, the primary first, each with its share of the time budget and its own src_meta.ingest_run record (scope gap-sync, or gap-sync:<team>), so one failing workspace never stops the others. New messages are replayed (`replay`). */
export async function gapPass(store: SourceStore, relay: (team: string) => Api, ws: Workspaces, log: Pick<Logger, "warn" | "info" | "error">, replay: Replay = {}, purged?: (team: string) => Promise<void>, now = Date.now(), budgetMs = PASS_BUDGET_MS): Promise<void> {
  // Rows from before several workspaces are the primary's; a store never migrated keeps that workspace as first named, so a later primary never relabels them.
  let home: LegacyHome | undefined;
  try {
    home = primaryTeam(ws);
  } catch {
    /* ignore: its domain isn't known yet: only a store still to migrate waits for it */
  }
  // A legacy store whose only known workspace was disconnected, with no connected one naming a home: its rows are that removed
  // workspace's, so its purge may still prepare and delete them (no address is known, so their links stay as written).
  if (!isReady(store) && (await legacyStore(store))) {
    const kept = await legacyHome(store, undefined);
    if (!kept && !home && ws.removed.length) home = { team: ws.removed[0]! };
  }
  for (const team of ws.removed) {
    try {
      await ready(store, home);
      await purge(store, team);
      await purged?.(team);
      log.info({ team }, "src_slack: a disconnected workspace's rows deleted");
    } catch (err) {
      log.error({ team, err: String(err).slice(0, 300) }, "src_slack couldn't delete a disconnected workspace's rows; retried next pass");
    }
  }
  // The bot's workspace has the live feed; every other connected workspace is read here only (extraOf). With no bot and no primary named, nothing is posted.
  const forward = homeOf(ws, replay.bot) ? replay.forward : undefined;
  const teams = [...ws.workspaces].sort((a, b) => Number(b.team_id === ws.primary) - Number(a.team_id === ws.primary));
  for (const w of teams) {
    const primary = w.team_id === ws.primary;
    try {
      const scope = primary ? "gap-sync" : `gap-sync:${w.team_id}`;
      const gaps: string[] = [];
      const rows = await store.run("slack", scope, async (pass) => {
        await ready(store, home);
        // Every connected workspace's new messages reach the log. Only the bot's workspace has a live feed (while the socket runs); the others are polled, so their quiet threads are swept on reconcile.
        return gapSync(store, relay(w.team_id), teamOf(w), now, log, budgetMs / teams.length, forward, replay.ownerId, replay.route, Boolean(forward) && (replay.bot ?? ws.bot) === w.team_id, replay.unverified, extraOf(ws, w, replay.bot), pass, gaps, scope);
      });
      // After the pass row, never before: a reader clears a gap on the scope's next normal row, and that row is this one.
      for (const g of gaps) await store.gap("slack", scope, g);
      log.info({ team: w.team_id, rows }, "src_slack gap sync done");
    } catch (err) {
      log.error({ team: w.team_id, err: String(err).slice(0, 300) }, "src_slack gap sync failed for this workspace");
    }
  }
}

/** Runs the gap pass every `everyMs` (15 minutes), one at a time, over the workspaces slack-mcp lists (`workspaces`), read as the owner through `relay`; with none connected only removed ones are cleaned up. */
export function startGapSync(store: SourceStore, relay: (team: string) => Api, workspaces: () => Promise<Workspaces>, log: Logger, replay: () => Replay, purged: (team: string) => Promise<void>, everyMs = 15 * 60_000): void {
  let warned = false;
  SourceStore.schedule("src_slack gap pass", async () => {
    const ws = await workspaces();
    if (!ws.workspaces.length && !warned) log.warn("Slack isn't connected; src_slack gets nothing until Connect");
    warned = !ws.workspaces.length;
    return gapPass(store, relay, ws, log, replay(), purged);
  }, { everyMs, firstMs: 30_000, log });
}
