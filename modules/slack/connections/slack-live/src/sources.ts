// src_slack writer (shared sources, docs/design/sources.md). Every row carries its Slack workspace (team_id). Every Socket Mode
// event of the bot's workspace (its own auth.test names it) is teed here before any of the Triage filters: bot posts kept, edits update the row
// (the old text goes to the change log as the revision), deletes become tombstones, thread replies kept. A gap sync per connected
// workspace, read as the owner through slack-mcp's sign-in for it (its relay, `?team=`), fills disconnects and is the only feed
// of the other workspaces: conversations.history per channel the owner is in, plus conversations.replies for recently active
// threads; once a week it re-reads the last week in full and tombstones what Slack no longer returns (Events have no replay).
// A workspace slack-mcp lists as removed (disconnected) has its rows deleted. No LLM.
import { toSourceEvent, type Route, type SourceEvent } from "./map.js";
import { carriesCode } from "./pair.js";
import type { Logger } from "pino";
import { capText, SourceStore, tableDdl, type Row, type Table } from "@aidenhq/sdk/source-store";
import { permalink } from "./map.js";
import type { Store } from "./store.js";

/** A connected Slack workspace as slack-mcp's relay lists it (GET /internal/workspaces). */
export type Workspace = { team_id: string; name?: string; domain: string; user_id?: string };
export type Workspaces = { primary: string | null; bot: string | null; workspaces: Workspace[]; removed: string[] };
/** The workspace a write belongs to: its team id and its <domain>.slack.com (permalinks open there). */
export type Team = { team: string; domain: string };

/** The primary workspace (the bot's, the live events'), when slack-mcp names one it holds. */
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
/** Slack people per workspace: one person in two workspaces (an Enterprise Grid user) is a row in each. */
export const USERS: Table = { name: "users", key: ["team_id", "user_id"], cols: { team_id: "text", user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean" }, tracked: [] };

// One view per shape, readable by every warehouse reader (DMs and private channels included: owner, 2026-11-11);
// channel_type is Slack's own (from the event or users.conversations), kept so a gate can be added later.
export const DDL = `${tableDdl("src_slack", MESSAGE)}
${tableDdl("src_slack", CHANNEL)}
${tableDdl("src_slack", USERS)}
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
COMMENT ON VIEW src_slack.changes IS 'Edits (field text: old_value is the previous revision) and deletes of Slack messages, with observed_at. entity_id is team_id/channel_id/ts.';
COMMENT ON TABLE src_slack.users IS 'Slack people per workspace, by (team_id, user_id): handle, display name, email (when the token may read it), bots.';
GRANT SELECT ON src_slack.messages, src_slack.threads, src_slack.changes, src_slack.users TO agents_open;`;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const rec = (v: unknown): Record<string, any> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined);
const tsDate = (ts: unknown): Date | null => (str(ts) && Number.isFinite(Number(ts)) ? new Date(Math.round(Number(ts) * 1000)) : null);

/** Slack's channel_type on events (channel, group, im, mpim) as ours; undefined when Slack didn't say. */
export function channelType(t: unknown): string | undefined {
  return ({ channel: "public", group: "private", im: "im", mpim: "mpim" } as Record<string, string>)[String(t)];
}
/** A conversation from users.conversations / conversations.info as our channel_type (fails closed to private). */
export const conversationType = (c: Record<string, any>): string => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private || c.is_group ? "private" : c.is_channel ? "public" : "private");

/** A message's text plus its attachments' (bots often post only attachments: deploy and release notices). */
export function fullText(m: Record<string, any>): string {
  const parts = [str(m.text)];
  // Link unfurls are Slack's previews of a URL in the text, added later by a message_changed: not the message's words.
  for (const a of Array.isArray(m.attachments) ? m.attachments : []) if (!a?.from_url && !a?.is_msg_unfurl) parts.push(str(a?.pretext), str(a?.title), str(a?.text) ?? str(a?.fallback));
  for (const f of Array.isArray(m.files) ? m.files : []) parts.push(str(f?.title));
  return parts.filter(Boolean).join("\n");
}

/** A Slack message object (from an event or conversations.history) as a message row. */
export function messageRow(team: Team, channel: string, m: Record<string, any>, type: string | undefined): Row {
  const t = capText(fullText(m));
  return {
    team_id: team.team, channel_id: channel, ts: m.ts, ...(type ? { channel_type: type } : {}), user_id: str(m.user) ?? null, bot_id: str(m.bot_id) ?? null, subtype: str(m.subtype) ?? null,
    text: t.text, text_truncated: t.truncated, thread_ts: str(m.thread_ts) ?? null, source_ts: tsDate(m.ts), edited_at: tsDate(m.edited?.ts), deleted: false, permalink: permalink(channel, m.ts, team.domain),
  };
}

const tombstone = (team: Team, channel: string, ts: string, type?: string): Row => ({ team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), text: null, text_truncated: false, deleted: true, permalink: permalink(channel, ts, team.domain) });

/**
 * A Slack message object as its write: a message row, or a tombstone for a deleted thread parent (Slack keeps it as
 * subtype "tombstone", "This message was deleted.", while the thread has replies).
 */
/** May this conversation be a DM (or a group DM)? Only `im`/`mpim` and an unknown type (Slack didn't say) are: a public or
 * private channel never is, and a code-shaped message there is ordinary text that must be kept. */
const mayBeDm = (type: string | undefined): boolean => type === "im" || type === "mpim" || type === undefined;

export function messageWrite(team: Team, channel: string, m: Record<string, any>, type: string | undefined, mayBeDirect = mayBeDm(type)): { table: Table; row: Row } {
  if (m.subtype === "tombstone") return { table: TOMBSTONE, row: tombstone(team, channel, m.ts, type) };
  // A pairing code is a live credential: a history read (the gap sync) can see it through the owner's own sign-in, and it must
  // never land in src_slack, which agents read. Its metadata is kept, its text blanked. An edit's code sits under `message.text`,
  // and an edit can arrive with no outer channel_type, so an unknown type counts as possibly a DM and the text is blanked anyway.
  // A channel (public or private) is never a DM: the same shape there is ordinary text and is kept.
  if (mayBeDirect && carriesCode(m)) return { table: MESSAGE, row: { ...messageRow(team, channel, { ...m, text: "" }, type), text: null } };
  return { table: MESSAGE, row: messageRow(team, channel, m, type) };
}

/** A Socket Mode events_api body of workspace `team` as the write it means: a message row, or a tombstone. Null for everything else. */
export function eventWrite(body: unknown, team: Team): { table: Table; row: Row } | null {
  const ev = rec(rec(body)?.event);
  const channel = str(ev?.channel);
  if (!ev || ev.type !== "message" || !channel) return null;
  const type = channelType(ev.channel_type);
  // Slack may omit channel_type on an edit; unknown counts as possibly a DM, so a code is still blanked. A public or private
  // channel is not, and keeps the text.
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

/**
 * Writes one message row; a tombstone also blanks the message's earlier revisions in the change log, so deleted content
 * stays readable nowhere.
 */
export async function writeMessage(store: SourceStore, t: Table, row: Row, baseline: boolean, history = false): Promise<"new" | "changed" | "same"> {
  // A history read can be older than a delete the live feed already recorded; Slack never undeletes, so it never revives the row.
  if (history && !row.deleted && (await store.pool.query(`SELECT 1 FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND ts = $3 AND deleted`, [row.team_id, row.channel_id, row.ts])).rowCount) return "same";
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

/** The scope row that keeps the legacy store's own workspace: written the first time one is verified, so a later primary never
 * labels rows that belong to a workspace since disconnected (a purge that couldn't migrate first, then a new primary). */
const LEGACY_HOME = "legacy-team";
/** The legacy store's workspace: its id always, and its address once one is known (a workspace disconnected before it was read has
 * no address here, and its rows keep the links they were written with). */
export type LegacyHome = { team: string; domain?: string };
export async function rememberLegacy(store: SourceStore, home: LegacyHome | undefined): Promise<void> {
  if (!home) return;
  if (!(await store.scope(LEGACY_HOME)).cursor) await store.saveScope(LEGACY_HOME, JSON.stringify(home), true);
}
/** The workspace the legacy rows belong to: the one first verified, or `home` while none is kept. */
async function legacyHome(store: SourceStore, home: LegacyHome | undefined): Promise<LegacyHome | undefined> {
  const kept = (await store.scope(LEGACY_HOME)).cursor;
  if (kept) {
    try { return JSON.parse(kept) as LegacyHome; } catch { /* an unreadable marker names nothing */ }
  }
  return home;
}

/**
 * Tables made before src_slack held several workspaces have no team_id: every row in them is the primary workspace's. This
 * moves them over in one transaction (adds and fills team_id, keys every table by it, rewrites permalinks to the workspace's
 * domain, team-qualifies the scope rows and the change log's entity ids, drops the views for the DDL to recreate). Until a
 * workspace is verified (`kept`, the one first seen, else `home`) it refuses, so nothing is written under a guessed workspace.
 * A no-op once done.
 */
export async function migrateLegacy(store: SourceStore, home: LegacyHome | undefined, kept?: LegacyHome | undefined): Promise<void> {
  if (!(await legacyStore(store))) return;
  const p = kept ?? home;
  if (!p) throw new Error("src_slack predates workspaces and neither the bot nor slack-mcp names its workspace yet: nothing is written until one does");
  // A workspace disconnected before its address was read has none: its rows keep the links they were written with rather than a
  // guessed domain (the purge still finds them by team id).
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
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

const readied = new WeakSet<SourceStore>();
/** The schema made ready once per process: a legacy one migrated (to the workspace first verified, else `home`), then the DDL. */
export async function ready(store: SourceStore, home: LegacyHome | undefined): Promise<void> {
  if (readied.has(store)) return;
  // A legacy store keeps its own workspace (its scope table is already there) before the migration relabels its rows with it. A fresh
  // store gets the schema first, then the same mark, which is what keeps its home stable across a later primary.
  const legacy = await legacyStore(store);
  if (legacy) {
    await rememberLegacy(store, home);
    await migrateLegacy(store, home, await legacyHome(store, home));
  }
  await store.migrate(DDL);
  if (!legacy) await rememberLegacy(store, home);
  readied.add(store);
}
/** Whether this store's schema is already migrated (the tee then writes live rows without a Slack round trip). */
export function isReady(store: SourceStore): boolean {
  return readied.has(store);
}

/** Deletes every src_slack row of a workspace that was disconnected (slack-mcp's `removed`): its messages, channels, people, changes and sync state. */
export async function purge(store: SourceStore, team: string): Promise<void> {
  // A store still to migrate has no team_id: its rows are the legacy home's, and only that home's purge may prepare it. A
  // different team's rows can't be there, so this is a no-op, never a migration under a guessed workspace.
  if (!isReady(store) && (await legacyStore(store)) && (await legacyHome(store, undefined))?.team !== team) return;
  for (const t of ["message", "channel", "users"]) await store.pool.query(`DELETE FROM src_slack.${t} WHERE team_id = $1`, [team]);
  await store.pool.query(`DELETE FROM src_slack.change WHERE starts_with(entity_id, $1 || '/')`, [team]);
  await store.pool.query(`DELETE FROM src_slack.scope WHERE starts_with(scope, $1 || ':')`, [team]);
  // Its pass record is retired, so a workspace that failed before it was disconnected isn't reported failing.
  await store.pool.query(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status) VALUES ('slack', 'gap-sync:' || $1, now(), 0, NULL, 'retired')`, [team]);
}

/**
 * The tee: writes each event of the primary workspace in arrival order (an edit after its message), never blocking or failing
 * the caller. An event of another workspace, or one before slack-mcp names the primary, is left to the gap sync. While the
 * warehouse is unreachable at most MAX_PENDING writes wait; the rest are dropped (the gap sync fills them in).
 */
const MAX_PENDING = 5000;
export function slackTee(store: SourceStore, log: Logger, bot: () => Promise<Team | undefined>, legacy: () => Promise<Team | undefined> = bot): (body: unknown) => void {
  let chain = Promise.resolve();
  let pending = 0;
  let lastWarn = 0;
  const warn = (msg: string, err?: unknown) => {
    if (Date.now() - lastWarn > 60_000) (lastWarn = Date.now()), log.warn({ err: String(err ?? "").slice(0, 300), pending }, msg);
  };
  return (body) => {
    try {
      if (rec(rec(body)?.event)?.type !== "message") return;
      if (pending >= MAX_PENDING) return warn("src_slack backlog full; dropping events (the gap sync fills them in)");
      pending++;
      chain = chain
        .then(async () => {
          // The bot's own workspace (its auth.test): live rows never wait on a Slack sign-in.
          const team = await bot();
          if (!team) return warn("src_slack: the bot's workspace isn't known yet; the gap sync fills it in");
          // The bot's workspace is what a live row needs; only a store still to migrate asks slack-mcp for the legacy home, so a
          // ready store never waits on a relay round trip for each event. A relay that can't answer leaves the home unnamed rather
          // than the event unwritten: a store that needs it says so (a migration), and one already migrated writes at once.
          if (!isReady(store)) await ready(store, await legacy().catch(() => undefined));
          if (rec(body)?.team_id !== team.team) return warn("src_slack: a live event not of the bot's workspace; the gap sync fills it in");
          const w = eventWrite(body, team);
          if (w) await writeMessage(store, w.table, w.row, false);
        })
        .catch((err) => warn("src_slack write failed (the gap sync fills it in)", err))
        .finally(() => void pending--);
    } catch (err) {
      warn("src_slack event not understood", err);
    }
  };
}

export type Api = (method: string, params: Record<string, string>) => Promise<Record<string, any>>;

/**
 * Slack Web API GET as the owner, through slack-mcp's relay (`base`, its key), in workspace `team` (the primary without one);
 * waits out 429s (Retry-After) and retries.
 */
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

async function* pages(api: Api, method: string, params: Record<string, string>, key: string): AsyncGenerator<Record<string, any>> {
  let cursor = "";
  do {
    const r = await api(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) });
    for (const x of r[key] ?? []) yield x;
    cursor = r.response_metadata?.next_cursor ?? "";
  } while (cursor);
}

export const BASELINE_DAYS = 7;
const DAY = 86_400_000;
const tsAt = (ms: number) => (ms / 1000).toFixed(6);

/** A polled workspace's thread sweep on a reconcile: the newest parents it may check, and how many a pass (a rotation through them). */
const THREAD_WATCH = 2000;
const THREAD_SWEEP = 200;
/** A pass stops starting new conversations after this long; the rest are the oldest-synced, so the next pass takes them. */
export const PASS_BUDGET_MS = 10 * 60_000;
const PERMANENT = /channel_not_found|not_in_channel|missing_scope|is_archived|access_denied/;
// A thread Slack can't resolve doesn't make its channel unreadable: it is skipped, counted, and left out of the
// reconcile tombstones so its replies aren't taken for deleted.
const GONE_THREAD = /thread_not_found/;

/**
 * The outbox to the kernel's log: every kept event, attested, in the order it was kept, until the kernel has answered for it
 * (main.ts drains it). `unverified` holds events not yet attested (a gap replay whose attest failed, or what an older release
 * queued): they go through `forward` again, never straight to the kernel.
 */
export type ReplayQueue = {
  keep: (e: SourceEvent) => void; pending: () => SourceEvent[]; done: (id: string) => void;
  keepUnverified: (e: SourceEvent) => void; unverified: () => SourceEvent[]; doneUnverified: (id: string) => void;
};
/** A message older than this (by its own Slack timestamp) is not replayed by a gap pass: a message from yesterday must not become a task today. */
export const REPLAY_KEEP_MS = 6 * 3_600_000;
/** The queues in slack-live's own sqlite kv (store.ts): `outbox:<event id>` attested, `replay:<event id>` not yet; an event already there is not kept twice. */
export function replayQueue(kv: Pick<Store, "getKv" | "setKv" | "delKv" | "listKv">, now = () => Date.now()): ReplayQueue {
  const list = (prefix: string) => kv.listKv(prefix).map(({ v }) => JSON.parse(v) as { e: SourceEvent; at?: number }).sort((x, y) => (x.at ?? 0) - (y.at ?? 0)).map((x) => x.e);
  return {
    keep: (e) => { if (!kv.getKv(`outbox:${e.id}`)) kv.setKv(`outbox:${e.id}`, JSON.stringify({ e, at: now() })); },
    pending: () => list("outbox:"),
    done: (id) => kv.delKv(`outbox:${id}`),
    keepUnverified: (e) => { if (!kv.getKv(`replay:${e.id}`)) kv.setKv(`replay:${e.id}`, JSON.stringify({ e, at: now() })); },
    unverified: () => list("replay:"),
    doneUnverified: (id) => kv.delKv(`replay:${id}`),
  };
}

/**
 * One time-boxed gap-sync pass over the conversations the owner is in in workspace `team` (`api` reads there), oldest-synced first (never-synced, then by when
 * each was last saved), stopping once `budgetMs` is spent (at least one conversation per pass); the rest wait for the
 * next pass. A channel's first pass is its baseline (the last BASELINE_DAYS days, baseline = true); later passes read
 * from its cursor (the newest ts seen). A reconcile cycle (weekly, and once for the first full baseline) re-reads the
 * last week of each channel and its threads and tombstones messages Slack no longer returns; it spans passes and is
 * recorded done only when every conversation was covered since the cycle began. People (users.list) are refreshed
 * daily. Every scope it keeps is the workspace's (`<team>:channel:<id>`, `<team>:users`, ...). Every workspace's pass is
 * given `forward`: its new messages are replayed to the event log, late, like live ones (from_owner only where `ownerId` is the author).
 * Returns rows written with a difference. The schema is made ready by the caller (gapPass).
 */
export async function gapSync(store: SourceStore, api: Api, team: Team, now = Date.now(), log?: Pick<Logger, "warn" | "info">, budgetMs = PASS_BUDGET_MS, forward?: (e: SourceEvent) => Promise<void>, ownerId?: string, route?: Route, live = false, unverified?: (e: SourceEvent) => void): Promise<number> {
  const T = team.team;
  const started = Date.now();
  let written = 0;
  const skipped: string[] = [];
  const skippedThreads: string[] = [];
  const put = async (t: Table, row: Row, baseline: boolean) => void ((await store.upsert(t, row, { baseline })) !== "same" && written++);

  const people = await store.scope(`${T}:users`);
  if (!people.cursor || now - Number(people.cursor) > DAY) {
    for await (const u of pages(api, "users.list", {}, "members"))
      await put(USERS, { team_id: T, user_id: u.id, handle: u.name ?? null, display_name: u.profile?.display_name || u.real_name || null, email: u.profile?.email ?? null, is_bot: !!u.is_bot }, !people.baselined);
    await store.saveScope(`${T}:users`, String(now), true);
  }

  // The reconcile cycle in progress (started after the last completed one), or a new one while the first baseline is
  // still open or once a week has passed.
  const rec = await store.scope(`${T}:reconcile`);
  const cyc = await store.scope(`${T}:reconcile-cycle`);
  let cycleStart: number | null = cyc.cursor && Number(cyc.cursor) > Number(rec.cursor ?? 0) ? Number(cyc.cursor) : null;
  if (cycleStart === null && (!rec.baselined || now - Number(rec.cursor) > 7 * DAY)) {
    cycleStart = now;
    await store.saveScope(`${T}:reconcile-cycle`, String(now), true);
  }
  const reconcile = !!rec.baselined && cycleStart !== null;

  const convs: { id: string; type: ReturnType<typeof conversationType> }[] = [];
  for await (const c of pages(api, "users.conversations", { types: "public_channel,private_channel,mpim,im", exclude_archived: "true" }, "channels")) {
    const type = conversationType(c);
    await put(CHANNEL, { team_id: T, channel_id: String(c.id), name: c.name ?? c.user ?? null, channel_type: type }, false);
    convs.push({ id: String(c.id), type });
    // Who an owner DM is with, so a replayed message to an agent's own app is addressed to it (map.ts Route.peers).
    if (type === "im" && c.user) route?.peers?.set(String(c.id), String(c.user));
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
  const todo = convs.filter((c) => cycleStart === null || at(c.id) < cycleStart).sort((a, b) => at(a.id) - at(b.id));
  let handled = 0;

  // A message this pass newly inserted (not the baseline, not a reconcile's re-read of older ones) goes to the event log like a live one, only late;
  // the event id is the message's, so the router drops one that also arrived live. Best effort: a failure is logged, never fails the pass.
  const replay = async (id: string, type: string | undefined, m: Record<string, any>, r: string, baseline: boolean, fresh: boolean) => {
    if (!forward || baseline || !fresh || r !== "new" || m.subtype === "tombstone") return;
    if (now - Number(m.ts) * 1000 > REPLAY_KEEP_MS) return; // too old to become a task now
    // A pairing code is a live credential: the warehouse row is blanked, and the router must not see its raw text either. An
    // unknown type may be a DM, so it is skipped too; a public or private channel keeps and replays its ordinary text.
    if ((type === "im" || type === "mpim" || type === undefined) && carriesCode(m)) return;
    const e = toSourceEvent({ event: { ...m, type: "message", channel: id, channel_type: type }, authorizations: [{ is_bot: false }] }, ownerId, route);
    // Its attest failed (a transient lookup): kept unverified, and forwarded again on the next drain.
    if (e) await forward(e).catch((err: unknown) => { unverified?.(e); log?.warn({ err: String(err) }, "gap replay couldn't be attested; kept for the next try"); });
  };

  const readThread = async (id: string, type: string | undefined, ts: string, oldest: string | undefined, baseline: boolean, seen: Set<string>) => {
    for await (const m of pages(api, "conversations.replies", { channel: id, ts, ...(oldest ? { oldest } : {}) }, "messages")) {
      seen.add(m.ts);
      if (oldest && m.ts === ts && Number(ts) <= Number(oldest)) continue; // the parent comes back with every page
      const w = messageWrite(team, id, m, type);
      const r = await writeMessage(store, w.table, w.row, baseline, true);
      if (r !== "same") written++;
      await replay(id, type, m, r, baseline, !reconcile);
    }
  };

  // Threads an earlier pass couldn't read are retried on every pass, whether or not their channel is due: a channel is
  // covered for the messages it listed, never for a thread that was never read. A thread that still fails stays listed.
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
        await readThread(id, typeById.get(id), ts, undefined, false, new Set());
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        if (PERMANENT.test(msg)) { // the channel is unreadable for good (left, archived): its pending threads are dropped, not retried forever
          skipped.push(`${id}: ${msg.slice(0, 80)}`);
          left.length = 0;
          break;
        }
        if (!GONE_THREAD.test(msg)) throw err;
        left.push(ts);
        skippedThreads.push(`${id}/${ts}: ${msg.slice(0, 80)}`);
      }
    }
    await store.saveScope(key, left.join(","));
  }

  for (const { id, type } of todo) {
    if (handled > 0 && Date.now() - started >= budgetMs) break;
    handled++;
    // One conversation Slack can't read (channel_not_found, not_in_channel, ...) is skipped; the pass goes on.
    try {
    const scope = `${chan}${id}`;
    const st = synced.get(scope) ?? { baselined: false, cursor: null };
    const baseline = !st.baselined;
    const weekAgo = tsAt(now - BASELINE_DAYS * DAY);
    const oldest = st.cursor && !reconcile ? st.cursor : weekAgo;
    let newest = st.cursor ?? oldest;
    const seen = new Set<string>();
    const threads = new Set<string>();
    const readFrom = tsAt(Date.now()); // messages newer than the reads began (live arrivals) aren't in `seen`, and aren't tombstoned
    for await (const m of pages(api, "conversations.history", { channel: id, oldest }, "messages")) {
      seen.add(m.ts);
      const w = messageWrite(team, id, m, type);
      const r = await writeMessage(store, w.table, w.row, baseline, true);
      if (r !== "same") written++;
      await replay(id, type, m, r, baseline, !reconcile || Number(m.ts) > Number(st.cursor ?? 0));
      if (Number(m.ts) > Number(newest)) newest = m.ts;
      if (m.reply_count && Number(m.latest_reply) > Number(oldest)) threads.add(m.ts);
    }
    // Threads under older parents that were active lately (seen live or by an earlier pass); the whole last week on a reconcile.
    const active = await store.pool.query(`SELECT DISTINCT thread_ts FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND thread_ts IS NOT NULL AND source_ts > now() - $3::interval`, [T, id, reconcile ? "7 days" : "1 day"]);
    for (const r of active.rows) threads.add(r.thread_ts);
    // Threads an earlier pass couldn't read are retried here until they resolve; a dead one stays listed and warned about.
    const pendingKey = `${scope}:threads`;
    const pending = ((await store.scope(pendingKey)).cursor ?? "").split(",").filter(Boolean);
    for (const ts of pending) threads.add(ts);
    // A polled workspace has no live feed, and history only lists what is newer than the cursor: a first reply to a parent older than
    // the window would never name a thread. On the weekly reconcile a bounded, rotating slice of the channel's stored parents is
    // checked too, so such a reply lands within a cycle or two (each read names the week as its `oldest`, so it stays small).
    if (reconcile && !live) {
      // Every stored root is checked, not only one with a reply already stored: the first reply to a parent that was quiet when it was
      // read is exactly what history's cursor never names. From the newest back, so a busy channel's recent parents are covered first.
      const parents = (await store.pool.query(`SELECT ts FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND (thread_ts IS NULL OR thread_ts = ts) AND NOT deleted ORDER BY ts DESC LIMIT $3`, [T, id, THREAD_WATCH])).rows.map((r) => String(r.ts));
      if (parents.length) {
        const sweepKey = `${scope}:sweep`;
        const n = Math.min(THREAD_SWEEP, parents.length);
        const from = (Number((await store.scope(sweepKey)).cursor ?? 0) || 0) % parents.length;
        for (let i = 0; i < n; i++) threads.add(parents[(from + i) % parents.length]!);
        await store.saveScope(sweepKey, String((from + n) % parents.length));
      }
    }
    const gone = new Set<string>();
    for (const ts of threads) {
      try {
        await readThread(id, type, ts, oldest, baseline, seen);
      } catch (err) {
        // One thread that no longer resolves is skipped; rate limits, network and the database still fail the pass.
        const msg = String((err as Error)?.message ?? err);
        if (!GONE_THREAD.test(msg)) throw err;
        gone.add(ts);
        skippedThreads.push(`${id}/${ts}: ${msg.slice(0, 80)}`);
      }
    }
    if (gone.size || pending.length) await store.saveScope(pendingKey, [...gone].join(",")); // not done: retried next pass
    if (reconcile) {
      // Messages of the last week that Slack no longer returns were deleted while we weren't listening.
      const ours = await store.pool.query(`SELECT ts FROM src_slack.message WHERE team_id = $5 AND channel_id = $1 AND NOT deleted AND ts > $2 AND ts < $4 AND (thread_ts IS NULL OR thread_ts = ts OR thread_ts = ANY($3))`, [id, weekAgo, [...threads].filter((t) => !gone.has(t)), readFrom, T]);
      for (const r of ours.rows) if (!seen.has(r.ts) && (await writeMessage(store, TOMBSTONE, tombstone(team, id, r.ts, type), false)) !== "same") written++;
    }
    await store.saveScope(scope, newest, true);
    } catch (err) {
      // Only errors that won't go away are skipped; anything else (rate limits, network, the database) fails the pass,
      // so it retries and a reconcile isn't recorded as done with channels missing.
      const msg = String((err as Error)?.message ?? err);
      if (!PERMANENT.test(msg)) throw err;
      skipped.push(`${id}: ${msg.slice(0, 80)}`);
      await store.saveScope(`${chan}${id}`, null); // counts as covered this cycle and goes to the back of the line
    }
  }
  if (skipped.length) log?.warn({ skipped: skipped.slice(0, 20), count: skipped.length }, "src_slack gap sync skipped conversations it couldn't read");
  if (skippedThreads.length) log?.warn({ skipped: skippedThreads.slice(0, 20), count: skippedThreads.length }, "src_slack gap sync skipped threads it couldn't read");
  const left = todo.length - handled;
  log?.info({ team: T, processed: handled, pending: todo.length, listed: convs.length, left }, `src_slack gap sync of ${T}: ${handled} of ${todo.length} pending conversations this pass (${convs.length} listed)`);
  if (cycleStart !== null && left === 0) await store.saveScope(`${T}:reconcile`, String(cycleStart), true);
  return written;
}

/** What a workspace's pass hands on: its new messages to the event log (main.ts stores them in the outbox). */
export type Replay = { forward?: (e: SourceEvent) => Promise<void>; ownerId?: string; route?: Route; unverified?: (e: SourceEvent) => void };

/**
 * One gap pass over every connected workspace: first the rows of each workspace slack-mcp lists as removed are deleted (and
 * reported purged); then each workspace's own gapSync, the primary first, each with its share of the time budget and its own
 * src_meta.ingest_run record (scope gap-sync for the primary, gap-sync:<team> for another), so one workspace that fails never
 * stops or fails the others. Each pass replays its new messages (`replay`).
 */
export async function gapPass(store: SourceStore, relay: (team: string) => Api, ws: Workspaces, log: Pick<Logger, "warn" | "info" | "error">, replay: Replay = {}, purged?: (team: string) => Promise<void>, now = Date.now(), budgetMs = PASS_BUDGET_MS): Promise<void> {
  // Rows from before several workspaces are the primary's (the workspace the old sign-in read); a store that has never migrated
  // keeps that workspace as it is first named, so a later primary never relabels those rows.
  let home: LegacyHome | undefined;
  try {
    home = primaryTeam(ws);
  } catch {
    /* its domain isn't known yet: only a store still to migrate waits for it */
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
  const teams = [...ws.workspaces].sort((a, b) => Number(b.team_id === ws.primary) - Number(a.team_id === ws.primary));
  for (const w of teams) {
    const primary = w.team_id === ws.primary;
    try {
      const rows = await store.run("slack", primary ? "gap-sync" : `gap-sync:${w.team_id}`, async () => {
        await ready(store, home);
        // Every connected workspace's new messages reach the log, whichever workspace the sign-in or the bot is in.
        // Only the bot's workspace has a live feed, and only while the socket runs (`forward` is wired with it); every other
        // workspace is polled, so its quiet threads are swept on reconcile.
        return gapSync(store, relay(w.team_id), teamOf(w), now, log, budgetMs / teams.length, replay.forward, replay.ownerId, replay.route, Boolean(replay.forward) && ws.bot === w.team_id, replay.unverified);
      });
      log.info({ team: w.team_id, rows }, "src_slack gap sync done");
    } catch (err) {
      log.error({ team: w.team_id, err: String(err).slice(0, 300) }, "src_slack gap sync failed for this workspace");
    }
  }
}

/**
 * One reconcile (the kernel's gap replay, `POST /reconcile { since, run }`): the same read the gap pass makes, from `since` (ms) instead of
 * from each channel's cursor, over every connected workspace, and every message it finds is forwarded as an event of the run `run` (its
 * original id, so a consumer settles each message once). It reads only: no warehouse row, cursor, tombstone or cycle is touched, so it
 * runs beside the 15-minute pass. A message addressed to one of our bots is not replayed (a replay never summons), and neither is a
 * pairing code. `complete` is false when the time budget ran out or a workspace or conversation could not be read for a reason that
 * may pass; a conversation Slack will never let us read (left, archived) is skipped as the gap pass skips it.
 */
export async function reconcileSince(relay: (team: string) => Api, ws: Workspaces, since: number, run: string, forward: (e: SourceEvent) => Promise<void>, o: { ownerId?: string; route?: Route; budgetMs?: number; log?: Pick<Logger, "warn">; active?: (team: string, channel: string, since: number) => Promise<string[]> } = {}): Promise<{ posted: number; complete: boolean }> {
  // Without the warehouse (`active`), a reply under a parent older than the window can't be found: the replay says so.
  let complete = Boolean(o.active);
  const started = Date.now(), budgetMs = o.budgetMs ?? PASS_BUDGET_MS;
  let posted = 0;
  const oldest = tsAt(since);
  for (const w of ws.workspaces) {
    const api = relay(w.team_id);
    const send = async (id: string, type: string | undefined, m: Record<string, any>) => {
      if ((type === "im" || type === "mpim" || type === undefined) && carriesCode(m)) return;
      const e = toSourceEvent({ event: { ...m, type: "message", channel: id, channel_type: type }, authorizations: [{ is_bot: false }] }, o.ownerId, o.route);
      if (!e || e.to_agent) return;
      await forward({ ...e, replay: run });
      posted++;
    };
    try {
      for await (const c of pages(api, "users.conversations", { types: "public_channel,private_channel,mpim,im", exclude_archived: "true" }, "channels")) {
        const type = conversationType(c), id = String(c.id);
        if (type === "im" && c.user) o.route?.peers?.set(id, String(c.user));
        if (Date.now() - started >= budgetMs) { complete = false; break; }
        try {
          const threads = new Set<string>();
          // The budget holds inside a conversation too: a page past it stops the replay, which then says it is incomplete.
          const over = () => { if (Date.now() - started < budgetMs) return false; complete = false; return true; };
          for await (const m of pages(api, "conversations.history", { channel: id, oldest }, "messages")) {
            if (over()) break;
            await send(id, type, m);
            if (m.reply_count && Number(m.latest_reply) > Number(oldest)) threads.add(m.ts);
          }
          // Threads under older parents with replies in the window (the warehouse saw them, live or by a gap pass).
          for (const ts of (await o.active?.(w.team_id, id, since)) ?? []) threads.add(ts);
          for (const ts of threads) {
            try {
              if (over()) break;
              for await (const m of pages(api, "conversations.replies", { channel: id, ts, oldest }, "messages")) { if (over()) break; if (m.ts !== ts) await send(id, type, m); }
            } catch (err) {
              if (!GONE_THREAD.test(String((err as Error)?.message ?? err))) throw err;
            }
          }
        } catch (err) {
          const msg = String((err as Error)?.message ?? err);
          if (!PERMANENT.test(msg)) throw err;
        }
      }
    } catch (err) {
      complete = false;
      o.log?.warn({ team: w.team_id, err: String((err as Error)?.message ?? err).slice(0, 200) }, "slack reconcile could not read a workspace");
    }
  }
  return { posted, complete };
}

/**
 * Runs the gap pass every `everyMs` (15 minutes), one at a time, over the workspaces slack-mcp lists (`workspaces`), read as the
 * owner through its relay (`relay`). While no workspace is connected only removed ones are cleaned up.
 */
export function startGapSync(store: SourceStore, relay: (team: string) => Api, workspaces: () => Promise<Workspaces>, log: Logger, replay: () => Replay, purged: (team: string) => Promise<void>, everyMs = 15 * 60_000): void {
  let warned = false;
  const tick = async () => {
    try {
      const ws = await workspaces();
      if (!ws.workspaces.length && !warned) log.warn("Slack isn't connected; src_slack gets nothing until Connect");
      warned = !ws.workspaces.length;
      await gapPass(store, relay, ws, log, replay(), purged);
    } catch (err) {
      log.warn({ err: String(err).slice(0, 300) }, "src_slack gap sync failed");
    }
    setTimeout(tick, everyMs).unref();
  };
  setTimeout(tick, 30_000).unref();
}
