import type { Cursor, FetchResult, Item, Json, SourceDecl, SourceEvent, StartResult, WebhookResult } from "@aidenhq/core-sdk";
import { APP_ENTRY, BOT_ENTRY, carriesCode, conversationType, eventWrite, guessType, isObj, jsonOf, mentionedUsers, messageEvent, messageWrite, objs, str, tombstone, toSourceEvent, tsAt, tsDate, type Extra, type Obj, type Route, type Team } from "./map.ts";

// The Slack source: gap sync (`fetch`, as the owner through the connection's credential) and the one mapping of Slack's
// pushed deliveries (`webhook`, shared by Socket Mode and the signed HTTP route). Mapping only: the kernel owns the
// store, the cursors, history, backoff and the events.

const DAY = 86_400_000;
const OVERLAP_MS = 2 * 3_600_000;
const WEEK_DAYS = 7;

// The page cursor that continues a page whose thread reads a rate limit cut short.
const THREADS = "threads";
// What a walk keeps in the scope's module state between pages, each under its walk's prefix.
const KEYS = ["newest", "readFrom", "seen", "threads", "pending", "after"];

const MESSAGE = {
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
  deleted: "deleted",
  edited: "edited_at",
  requiredBy: ["intake"],
};
const CHANNEL = { name: "channel", key: ["team_id", "channel_id"], cols: { team_id: "text", channel_id: "text", name: "text", channel_type: "text" }, tracked: [], scope: "channel_id", requiredBy: ["intake"] };
// The directory's scope is its team id, and `team_id` is its scope column, so retiring a workspace purges its people.
const USERS = {
  name: "users", key: ["team_id", "user_id"], tracked: ["tz", "title", "deleted"], scope: "team_id", requiredBy: ["intake"], open: true,
  cols: { team_id: "text", user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean", tz: "text", tz_offset: "integer", title: "text", deleted: "boolean" },
};

// The legacy views, unchanged: one view per shape, readable by every warehouse reader.
const VIEWS = [
  {
    name: "messages",
    select: `SELECT m.team_id, m.channel_id, c.name AS channel_name, COALESCE(m.channel_type, c.channel_type, 'unknown') AS channel_type, m.ts, m.thread_ts,
    m.user_id, m.bot_id, m.subtype, m.text, m.text_truncated, m.deleted, m.edited_at, m.source_ts, m.permalink,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_slack.message m LEFT JOIN src_slack.channel c USING (workspace_id, team_id, channel_id)`,
    comment: "Every Slack message the owner's sign-ins see, in every connected workspace (team_id): public and private channels, DMs, group DMs (channel_type). One row per (team_id, channel_id, ts), current text (bot and attachment text included); edits bump seq and log the old text in src_slack.changes; deleted = tombstone. baseline = from a channel's first backfill, not a recent message. text is capped at 4 KB (text_truncated; permalink, in the message's workspace, for the rest). tsv: full-text (simple config). (team_id, user_id) joins src_slack.users.",
  },
  {
    name: "threads",
    select: `SELECT team_id, channel_id, max(channel_name) AS channel_name, max(channel_type) AS channel_type, thread_ts,
    min(ts) AS first_ts, max(ts) AS last_ts, count(*) FILTER (WHERE ts <> thread_ts AND NOT deleted) AS reply_count,
    array_agg(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL) AS participants,
    (array_agg(text ORDER BY ts DESC) FILTER (WHERE NOT deleted))[1] AS last_text,
    max(source_ts) AS last_at, bool_and(baseline) AS baseline, max(ingested_at) AS ingested_at, max(seq) AS seq,
    regexp_replace(max(permalink), '/archives/.*$', '') || '/archives/' || channel_id || '/p' || replace(thread_ts, '.', '') AS permalink
  FROM src_slack.messages WHERE thread_ts IS NOT NULL GROUP BY team_id, channel_id, thread_ts`,
    comment: "One row per Slack thread (team_id, channel_id, thread_ts): first and last ts, reply count, participants (src_slack.users ids in its team_id), the last message text; seq is the newest message's, so a thread comes back in source_new when it gets activity.",
  },
  {
    name: "changes",
    select: "SELECT seq, entity, entity_id, split_part(entity_id, '/', 1) AS team_id, CASE WHEN entity = 'message' THEN scope END AS channel_id, field, old_value, new_value, url, observed_at, false AS baseline FROM src_slack.change",
    comment: "Changes with observed_at, by entity. entity = message: edits (field text: old_value is the previous revision) and deletes (field deleted), entity_id team_id/channel_id/ts. entity = users: a person's changed tz, title or deleted (deactivated), entity_id team_id/user_id, channel_id empty. Filter on entity before field.",
  },
];

// Named read-only SQL over src_slack, run by `sources.read` ($1 is the workspace).
const READS = {
  active_threads: "SELECT DISTINCT thread_ts FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND thread_ts IS NOT NULL AND source_ts > now() - $4::interval",
  week_messages: "SELECT ts, thread_ts FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND NOT deleted AND ts > $4 AND ts < $5",
  roots: "SELECT ts FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND NOT deleted AND (thread_ts IS NULL OR thread_ts = ts) AND source_ts > now() - $4::interval ORDER BY ts DESC LIMIT 100",
  stored: "SELECT channel_id, max(channel_type) AS channel_type, max(source_ts) AS last_at FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 GROUP BY channel_id ORDER BY last_at DESC NULLS LAST",
  bots: "SELECT user_id FROM src_slack.users WHERE workspace_id = $1 AND team_id = $2 AND user_id = ANY($3::text[]) AND is_bot",
  user_name: "SELECT COALESCE(NULLIF(display_name, ''), handle) AS name FROM src_slack.users WHERE workspace_id = $1 AND team_id = $2 AND user_id = $3",
  channel_name: "SELECT name FROM src_slack.channel WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3",
  message_text: "SELECT text FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND ts = $4 AND NOT deleted",
  orphans: "SELECT DISTINCT channel_id FROM src_slack.message m WHERE workspace_id = $1 AND team_id = $2 AND NOT EXISTS (SELECT 1 FROM src_slack.channel c WHERE c.workspace_id = m.workspace_id AND c.team_id = m.team_id AND c.channel_id = m.channel_id)",
};

export const decl: SourceDecl = { name: "slack", tables: [MESSAGE, CHANNEL, USERS], views: VIEWS, reads: READS, cursor: "time", overlapMs: OVERLAP_MS, historyDays: 7, everyMs: DAY };

export class SlackError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`slack ${method}: ${code}`);
    this.code = code;
  }
}
export class RateLimited extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super("slack rate limited");
    this.retryAfterMs = retryAfterMs;
  }
}

// What the source needs of its host: the Web API as the owner, the source's own read SQL, the bot workspace and the
// owner's identity, and the clock. A scope is the team id (its people), `week:<conversation>` or the bare conversation id: the id is the
// value of `message.channel_id`, which the runner compares with the scope name when it purges a retired scope.
export type Env = {
  api(method: string, params?: Record<string, string>): Promise<Obj>;
  // The same with the bot's token.
  botApi(method: string, params?: Record<string, string>): Promise<Obj>;
  // The same with the bot token of the agent app an entry (`slack:app:<app id>`) names.
  entryApi(entry: string, method: string, params?: Record<string, string>): Promise<Obj>;
  read(name: string, params: unknown[]): Promise<Obj[]>;
  // The account's Slack team (vendor identity, the rows' `team_id`), its address and the signed-in user there. `refresh`
  // asks Slack again (a sign-in may have moved to another workspace) and records which account this team belongs to.
  identity(refresh?: boolean): Promise<{ team: string; domain: string; user: string }>;
  // The team the bot is installed in (the one with the live feed), if there is a bot.
  home(): Promise<string | undefined>;
  // The paired owner (the kernel's pairing), their command DM and the bot's own user id.
  owner(): Promise<Paired>;
  now(): number;
};

// The paired owner as the kernel attests them, where they pair, and the instance's bot.
export type Paired = { user?: string; channel?: string; bot?: string; apps?: { agent: string; app_id: string; bot_user: string }[]; peers?: Map<string, string> };

const RECEIVER = { to: "*", entry: BOT_ENTRY };
// What classification reads of the instance: the owner's DM, the bot messages may be addressed to, and the workspace's bots
// from the ingested directory. A message's mentions are looked up in the directory when `observe` sees its text (once per
// user), not the whole directory up front.
export function routeFor(read: Env["read"], team: string, o: Paired): Route {
  const bots = new Set<string>();
  const checked = new Set<string>();
  const observe = async (text: string) => {
    const ids = [...new Set(mentionedUsers(text))].filter((u) => u && !checked.has(u));
    if (!ids.length) return;
    for (const u of ids) checked.add(u);
    for (const r of await read("bots", [team, ids])) bots.add(String(r.user_id));
  };
  // Every bot of ours by user id: the instance's, and each agent's own app (its entry names the app).
  const own = Object.fromEntries((o.apps ?? []).map((a) => [a.bot_user, { to: a.agent, entry: `${APP_ENTRY}${a.app_id}` }]));
  const named = { ...(o.bot ? { [o.bot]: RECEIVER } : {}), ...own };
  return { receiver: RECEIVER, ...(Object.keys(named).length ? { bots: named } : {}), ...(o.peers ? { peers: o.peers } : {}), isBot: (u) => (bots.has(u) ? true : undefined), observe, ...(o.channel ? { ownerChannel: o.channel } : {}) };
}

// A conversation the owner is in that Intake needs to see (a DM or group DM) stays on with bulk ingest off.
const needs = (type: string): string[] | undefined => (type === "im" || type === "mpim" ? ["intake"] : undefined);

// A conversation as Slack describes it: how a scope learns a group DM from a channel, once, then keeps it in its state.
async function conversation(env: Env, channel: string): Promise<Obj> {
  const c = (await env.api("conversations.info", { channel })).channel;
  return isObj(c) ? c : {};
}

async function* pages(env: Env, method: string, params: Record<string, string>, key: string): AsyncGenerator<Obj> {
  let cursor = "";
  do {
    const r = await env.api(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) });
    for (const x of objs(r[key])) yield x;
    cursor = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined) ?? "";
  } while (cursor);
}

// How often each conversation is polled. Live messages come from the Events API (Socket Mode or the signed HTTP route); the
// poll is the backstop for what the live feed missed and the only feed of a workspace without the bot. Slack allows an
// internal app's conversations.history and conversations.replies Tier 3, 50+ calls a minute per method, workspace and app
// (https://docs.slack.dev/apis/web-api/rate-limits, https://docs.slack.dev/reference/methods/conversations.history). An
// account's steady polls stay under a fifth of that, leaving the rest to agents' reads and history imports: the HOT most
// recently active conversations hourly, the rest daily, and the weekly re-reads weekly, each spread wider as the list grows.
const HOUR = 3_600_000;
const HOT = 50;
// Passes an hour the rest of the conversations and the weekly re-reads may take, each.
const REST_PER_HOUR = 250;
const WEEK_PER_HOUR = 100;
const spread = (n: number, floorMs: number, perHour: number) => Math.max(floorMs, Math.ceil((n * HOUR) / perHour));

export async function scopes(env: Env) {
  // The sign-in's team is learned here, as soon as the account connects, so its live events find their account.
  const { team } = await env.identity(true);
  const listed: { id: string; requiredBy: string[] | undefined }[] = [];
  for await (const c of pages(env, "users.conversations", { types: "public_channel,private_channel,mpim,im", exclude_archived: "true" }, "channels")) listed.push({ id: String(c.id), requiredBy: needs(conversationType(c)) });
  const stored = await env.read("stored", [team]);
  const lastAt = new Map(stored.map((r) => [String(r.channel_id), Date.parse(String(r.last_at)) || 0]));
  // The most recently active first: the live feed keeps the store's activity current, and the hourly reconcile re-ranks.
  listed.sort((a, b) => (lastAt.get(b.id) ?? 0) - (lastAt.get(a.id) ?? 0));
  // Conversations the live feed stored that the owner is not in (a coworker's DM to the bot) are scopes too, so a disconnect
  // purges them with the rest. The live feed is their feed; they are re-read as rarely as the weekly passes.
  const known = new Set(listed.map((l) => l.id));
  const others = stored.filter((r) => !known.has(String(r.channel_id)));
  const restMs = spread(listed.length - HOT, DAY, REST_PER_HOUR);
  const weekMs = spread(listed.length + others.length, WEEK_DAYS * DAY, WEEK_PER_HOUR);
  const out: { scope: string; retire: "purge"; historyDays?: number; everyMs?: number; requiredBy?: string[] }[] = [{ scope: team, retire: "purge", historyDays: 0, everyMs: DAY, requiredBy: ["intake"] }];
  const req = (requiredBy: string[] | undefined) => (requiredBy ? { requiredBy } : {});
  listed.forEach(({ id, requiredBy }, rank) => {
    out.push({ scope: id, retire: "purge", everyMs: rank < HOT ? HOUR : restMs, ...req(requiredBy) }, { scope: `week:${id}`, retire: "purge", historyDays: 0, everyMs: weekMs, ...req(requiredBy) });
  });
  for (const row of others) out.push({ scope: String(row.channel_id), retire: "purge", historyDays: 0, everyMs: weekMs, ...req(needs(String(row.channel_type))) });
  return out;
}

export const start = (since: Date | "now", now: number): StartResult => ({ kind: "time", high: new Date(since === "now" ? now : since.getTime()).toISOString() });

// A time source is only ever given time windows (the host's `From` time forms).
export type From = { since: string; until?: string | undefined; page?: string | undefined };
const iso = (ms: number) => new Date(ms).toISOString();
const PERMANENT = /^(channel_not_found|not_in_channel|is_archived)$/;
// A thread Slack can't resolve doesn't make its channel unreadable.
const GONE_THREAD = /thread_not_found/;

type State = Record<string, unknown>;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function who(env: Env): Promise<{ team: Team; extra: Extra | undefined; owner: string | undefined; route: Route | undefined }> {
  const [me, home, paired] = await Promise.all([env.identity(), env.home(), env.owner()]);
  const team = { team: me.team, domain: me.domain };
  // A workspace without the bot is polled only: namespaced events, DMs and mentions, classified by the signed-in user.
  if (home !== me.team) return { team, extra: { team: me.team, domain: me.domain, owner: me.user }, owner: me.user, route: undefined };
  // The bot's workspace is the live feed's: its owner is the paired one, as the webhook attests them.
  return { team, extra: undefined, owner: paired.user, route: routeFor(env.read, me.team, paired) };
}

// One page of a conversation's history and the replies of the threads it names. The weekly scope reads the last week
// whole and tombstones what Slack no longer returns; its pages carry what they have seen in the scope's module state.
async function channelPage(env: Env, channel: string, from: From, state: State, week: boolean) {
  const { team, extra, owner, route } = await who(env);
  const type = strings(state.type)[0] ?? guessType(channel) ?? conversationType(await conversation(env, channel));
  const first = from.page === undefined;
  // The live and history walks of a scope share its module state across passes (a pass reads the live walk first, then resumes a
  // paused history walk), so each walk keeps its own keys: a live page must never overwrite what a paused history walk is waiting on.
  // `type` is the scope's, not a walk's. A walk paused before this split holds its keys unprefixed: the page that resumes it
  // reads them, and ends by deleting them.
  const walk = from.until === undefined ? "live" : "history";
  const key = (k: string) => `${walk}.${k}`;
  // The unprefixed keys of a walk paused before the split are cleared by the history walk's end alone: a live walk may read them to
  // resume but never deletes them, so it can't take away what a paused history walk is waiting on.
  const legacy = walk === "history";
  const held = (k: string) => strings(state[key(k)] ?? (first ? undefined : state[k]));
  const now = env.now();
  const since = Date.parse(from.since);
  const oldest = tsAt(week ? now - WEEK_DAYS * DAY : since);
  const latest = from.until === undefined ? undefined : tsAt(Date.parse(from.until));
  // After a rate limit mid-page the next fetch (`threads`) skips the history read: the threads not yet read, and where the
  // history continues, are in the scope's state.
  const resume = from.page === THREADS;
  const r: Obj = resume ? { response_metadata: { next_cursor: held("after")[0] ?? "" } } : await env.api("conversations.history", { channel, oldest, limit: "200", ...(latest ? { latest } : {}), ...(from.page ? { cursor: from.page } : {}) });

  const items: Item[] = [];
  const seen = new Set(first ? [] : held("seen"));
  const threads = new Set(first ? [] : held("threads"));
  let newest = first ? 0 : Number(held("newest")[0] ?? 0);
  const readFrom = first ? tsAt(now) : (held("readFrom")[0] ?? tsAt(now));
  const context = memoized(env.read);
  const add = async (m: Obj) => {
    const w = messageWrite(team, channel, m, type);
    const ts = String(m.ts);
    seen.add(ts);
    newest = Math.max(newest, Number(ts));
    // A pairing code in a possible DM is never an event.
    const keep = !w.tombstone && !(type !== "public" && type !== "private" && carriesCode(m));
    if (keep) await route?.observe?.(str(m.text) ?? "");
    const e = keep ? await withContext(context, team.team, messageEvent(m, channel, type, undefined, { ownerId: owner, route, extra }), channel, ts) : null;
    items.push({ at: tsDate(ts) ?? iso(now), table: "message", row: w.row, ...(w.tombstone ? { tombstone: true as const } : {}), ...(e ? { events: [e] } : {}) });
  };
  const readThread = async (ts: string) => {
    try {
      for await (const m of pages(env, "conversations.replies", { channel, ts, ...(week ? {} : { oldest }), ...(latest ? { latest } : {}) }, "messages")) {
        if (m.ts === ts) continue; // the parent comes back with every page
        await add(m);
      }
      threads.add(ts);
    } catch (err) {
      if (!(err instanceof SlackError && GONE_THREAD.test(err.code))) throw err;
    }
  };

  // One directory read for the page's mentions; thread replies are looked up as their pages come.
  await route?.observe?.(objs(r.messages).map((m) => str(m.text) ?? "").join(" "));
  const named = new Set<string>(resume ? held("pending") : []);
  for (const m of objs(r.messages)) {
    await add(m);
    if (Number(m.reply_count) > 0 && Number(m.latest_reply) > Number(oldest)) named.add(String(m.ts));
  }
  // A first reply to a parent older than the window never names a thread in the history: threads we hold with recent
  // activity are read too.
  // A live poll reaches back a day before the previous poll, so a thread active a day before it is read on whatever cadence.
  const lastPoll = walk === "live" ? Number(strings(state.polled)[0] ?? 0) * 1000 : 0;
  const lookback = week ? "7 days" : `${Math.round(Math.min(WEEK_DAYS * DAY, DAY + (lastPoll ? Math.max(0, now - lastPoll) : 0)) / 1000)} seconds`;
  if (first) for (const row of await env.read("active_threads", [team.team, channel, lookback])) if (typeof row.thread_ts === "string") named.add(row.thread_ts);
  // The weekly pass also reads the stored roots Slack's history no longer lists: a reply to an old message names no thread
  // anywhere else (bounded: the newest stored roots of the last month).
  if (first && week) for (const row of await env.read("roots", [team.team, channel, "30 days"])) if (typeof row.ts === "string") named.add(row.ts);
  const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
  const out: Record<string, Json> = { type: [type], [key("newest")]: [String(newest)], [key("readFrom")]: [readFrom], [key("pending")]: [], [key("after")]: [] };
  // What the page has seen so far, read after its threads (they add to it): the weekly pass tombstones the rest.
  const progress = (): Record<string, Json> => (week ? { [key("seen")]: [...seen], [key("threads")]: [...threads] } : {});
  const todo = [...named];
  for (let i = 0; i < todo.length; i++) {
    try {
      await readThread(todo[i] ?? "");
    } catch (err) {
      if (!(err instanceof RateLimited)) throw err;
      // What was read is committed; the rest of the threads wait for the retry.
      return { items, done: false as const, cursor: THREADS, retryAfterMs: err.retryAfterMs, state: { set: { ...out, ...progress(), [key("pending")]: todo.slice(i), [key("after")]: [more ?? ""] } }, newest };
    }
  }

  if (more) return { items, done: false as const, cursor: more, state: { set: { ...out, ...progress() } }, newest, retryAfterMs: undefined };
  // Only a live weekly pass sweeps: a recovery walk's read is bounded by its window and never saw what came after it.
  if (week && walk === "live") {
    const stored = await env.read("week_messages", [team.team, channel, tsAt(now - WEEK_DAYS * DAY), readFrom]);
    for (const row of stored) {
      const ts = String(row.ts);
      const parent = typeof row.thread_ts === "string" ? row.thread_ts : undefined;
      if (seen.has(ts) || (parent !== undefined && parent !== ts && !threads.has(parent))) continue;
      items.push({ at: tsDate(ts) ?? iso(now), table: "message", row: tombstone(team, channel, ts, type), tombstone: true });
    }
  }
  const del = KEYS.flatMap((k) => (legacy ? [key(k), k] : [key(k)]));
  // When this live poll began (`polled` is the scope's, never a walk's, so it is never deleted).
  return { items, done: true as const, cursor: undefined, state: { del, ...(walk === "live" && !week ? { set: { polled: [readFrom] } } : {}) }, newest, retryAfterMs: undefined };
}

// The workspace's people, then its conversations (names and types), then the names of channels we hold messages of but
// the owner is not in.
async function directoryPage(env: Env, from: From) {
  const items: Item[] = [];
  const { team } = await env.identity();
  const at = iso(env.now());
  const page = from.page ?? "u:";
  const cursor = page.slice(2);
  if (page.startsWith("u:")) {
    const r = await env.api("users.list", { limit: "200", ...(cursor ? { cursor } : {}) });
    for (const u of objs(r.members)) {
      const p = isObj(u.profile) ? u.profile : {};
      items.push({ at, table: "users", row: { team_id: team, user_id: String(u.id), handle: str(u.name) ?? null, display_name: str(p.display_name) || str(u.real_name) || null, email: str(p.email) ?? null, is_bot: Boolean(u.is_bot), tz: str(u.tz) ?? null, tz_offset: Number.isInteger(u.tz_offset) ? Number(u.tz_offset) : null, title: str(p.title) ?? null, deleted: Boolean(u.deleted) } });
    }
    const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
    return { items, next: more ? `u:${more}` : "c:" };
  }
  const r = await env.api("users.conversations", { types: "public_channel,private_channel,mpim,im", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) });
  for (const c of objs(r.channels)) items.push({ at, table: "channel", row: { team_id: team, channel_id: String(c.id), name: str(c.name) ?? str(c.user) ?? null, channel_type: conversationType(c) } });
  const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
  if (more) return { items, next: `c:${more}` };
  for (const o of await env.read("orphans", [team])) {
    const id = String(o.channel_id);
    try {
      const info = await conversation(env, id);
      items.push({ at, table: "channel", row: { team_id: team, channel_id: id, name: str(info.name) ?? str(info.user) ?? null, channel_type: conversationType(info) } });
    } catch (err) {
      // A channel Slack won't describe gets a nameless row, so it isn't asked again; a transient error retries.
      if (err instanceof SlackError && PERMANENT.test(err.code)) items.push({ at, table: "channel", row: { team_id: team, channel_id: id, name: null, channel_type: null } });
      else throw err;
    }
  }
  return { items, next: undefined };
}

const liveCursor = (high: string): Cursor => ({ kind: "time", high });

export async function fetchScope(env: Env, scope: string, from: From, state: State): Promise<FetchResult> {
  const nowIso = iso(env.now());
  const held: Cursor = { kind: "time", high: iso(Date.parse(from.since) + OVERLAP_MS) };
  try {
    if (scope === (await env.identity()).team) {
      const d = await directoryPage(env, from);
      return { page: { items: d.items, done: d.next === undefined, next: d.next === undefined ? { kind: "time", high: nowIso } : { ...held, page: d.next } } };
    }
    const week = scope.startsWith("week:");
    const channel = week ? scope.slice("week:".length) : scope;
    if (!channel) throw new Error(`slack has no scope ${scope}`);
    const p = await channelPage(env, channel, from, state, week);
    if (!p.done) return { page: { items: p.items, done: false, next: { ...held, page: p.cursor }, state: p.state, ...(p.retryAfterMs === undefined ? {} : { retryAfterMs: p.retryAfterMs }) } };
    const high = week ? nowIso : iso(Math.max(Date.parse(held.high), p.newest * 1000));
    return { page: { items: p.items, done: true, ...(from.until !== undefined ? {} : { next: liveCursor(high) }), state: p.state } };
  } catch (err) {
    if (err instanceof RateLimited) return { rateLimited: { retryAfterMs: err.retryAfterMs } };
    if (err instanceof SlackError && err.code === "invalid_cursor") return { cursorInvalid: true };
    // A conversation that is gone for good is an empty page: it leaves the scope list at the next reconcile.
    if (err instanceof SlackError && PERMANENT.test(err.code)) return { page: { items: [], done: true } };
    throw err;
  }
}

// --- Pushed deliveries: Socket Mode's frames and the signed HTTP route's bodies, one mapping ---

export type Push = {
  // The team the bot is installed in; a payload for any other is not this instance's.
  home(): Promise<string | undefined>;
  // The source account whose sign-in belongs to a Slack team, if one is signed in.
  account(team: string): Promise<string | undefined>;
  // The paired owner's user id and command DM, when paired, and the bot's own user id.
  owner(): Promise<Paired>;
  // The source's own read SQL (the workspace's known bots).
  read: Env["read"];
  // The verified own app of an agent: its app, its bot and its workspace.
  appOf(agent: string): Promise<{ agent: string; app_id: string; bot_user: string } | undefined>;
  // A pairing code the user sent the bot in a DM, kept until the delivery's event is committed (the kernel has accepted the
  // account): its subscriber redeems it then. Never in the event log.
  hold(p: { key: string; code: string; user: string; channel: string }): Promise<void>;
  // A command's or button's response_url, kept out of the event log.
  saveResponse(trigger: string, url: string): Promise<void>;
  now(): number;
};

const fail = (why: string): never => {
  throw new Error(why);
};
const teamOf = (type: string, p: Obj): string | undefined => (type === "interactive" ? str(isObj(p.team) ? p.team.id : undefined) : str(p.team_id));

// What an agent app's socket pushes: the Events API body its bot received, with the agent whose app it is. Only the Socket Mode
// listen makes this type (the signed HTTP route never does), after it proved the app.
export const APP_EVENTS = "app_events_api";

async function appWebhook(push: Push, payload: unknown): Promise<WebhookResult> {
  const p = isObj(payload) ? payload : {};
  const body = isObj(p.body) ? p.body : {};
  const [team, home] = [str(body.team_id), await push.home()];
  if (!team || team !== home) return { reject: "foreign_installation" };
  const app = await push.appOf(str(p.agent) ?? "");
  if (!app) return fail(`slack: no proven app of agent ${str(p.agent) ?? "?"} takes this delivery`);
  const account = (await push.account(team)) ?? fail(`slack: team ${team} has no signed-in account to take its events`);
  const owner = await push.owner();
  const nothing = { account, scope: "-", items: [] };
  const ev = isObj(body.event) ? body.event : {};
  // Only what this app's bot was sent: a user-token envelope of the same app is the instance's stream, never this agent's. And
  // never a pairing code, which is a credential.
  if (!objs(body.authorizations).some((a) => a.is_bot === true && a.user_id === app.bot_user) || carriesCode(ev)) return nothing;
  const entry = `${APP_ENTRY}${app.app_id}`;
  const receiver = { to: app.agent, entry };
  const bots = { ...Object.fromEntries((owner.apps ?? []).map((a) => [a.bot_user, { to: a.agent, entry: `${APP_ENTRY}${a.app_id}` }])), [app.bot_user]: receiver };
  const e = toSourceEvent(body, owner.user, { receiver, bots });
  if (!e?.to_agent || e.entry !== entry) return nothing;
  return { account, scope: str(ev.channel) ?? "-", items: [{ at: tsDate(ev.ts) ?? iso(push.now()), events: [e] }] };
}

const ROOT_CHARS = 500;
// A page's reads of the warehouse, each asked once: the same author, channel or thread root comes up for many messages.
const memoized = (read: Env["read"]): Env["read"] => {
  const known = new Map<string, Promise<Obj[]>>();
  return (name, params) => {
    const key = JSON.stringify([name, params]);
    const hit = known.get(key);
    if (hit) return hit;
    const got = read(name, params);
    known.set(key, got);
    return got;
  };
};

// A message's reader needs who wrote it, where, and what the thread it answers began with: the names the warehouse already
// holds, so no reader looks them up one call at a time. What the directory does not hold yet is left out.
async function withContext(read: Env["read"], team: string, e: SourceEvent | null, channel: string | undefined, ts: string | undefined): Promise<SourceEvent | null> {
  if (!e || !e.author || e.kind.startsWith("reaction_") || !e.text || !channel) return e;
  const first = async (name: string, params: unknown[], column: string): Promise<string | undefined> => str((await read(name, [team, ...params]))[0]?.[column]) || undefined;
  const author = e.author_name ?? (await first("user_name", [e.author], "name"));
  const place = await first("channel_name", [channel], "name");
  const root = e.thread && e.thread !== ts ? await first("message_text", [channel, e.thread], "text") : undefined;
  const data: Record<string, Json> = { ...e.data, ...(place ? { resource_name: `#${place.slice(0, 80)}` } : {}), ...(root ? { thread_root: root.slice(0, ROOT_CHARS) } : {}) };
  return { ...e, ...(author ? { author_name: author.slice(0, 200) } : {}), ...(Object.keys(data).length ? { data } : {}) };
}

export async function webhook(push: Push, envelope: { type: string; payload: unknown }): Promise<WebhookResult> {
  if (envelope.type === APP_EVENTS) return appWebhook(push, envelope.payload);
  const p = isObj(envelope.payload) ? envelope.payload : {};
  const [team, home] = [teamOf(envelope.type, p), await push.home()];
  if (!team || team !== home) return { reject: "foreign_installation" };
  // The runner binds a delivery to a source account (the sign-in's name); the team is Slack's identity for it.
  const account = (await push.account(team)) ?? fail(`slack: team ${team} has no signed-in account to take its events`);
  const owner = await push.owner();
  const at = iso(push.now());
  const mine = (user: string | undefined) => user !== undefined && user === owner.user;
  const nothing = { account, scope: "-", items: [] };

  if (envelope.type === "events_api") {
    const ev = isObj(p.event) ? p.event : {};
    const channel = str(ev.channel) ?? str(isObj(ev.item) ? ev.item.channel : undefined) ?? "-";
    // A message shaped like a pairing code is a credential: never stored or forwarded. A person's new DM to the bot
    // carrying one pairs them as the owner.
    if (ev.channel_type !== "channel" && ev.channel_type !== "group" && carriesCode(ev)) {
      const user = str(ev.user);
      if (ev.type === "message" && ev.channel_type === "im" && !str(ev.subtype) && !str(ev.bot_id) && user && str(ev.ts)) {
        const key = `${channel}:${String(ev.ts)}`;
        await push.hold({ key, code: String(ev.text).trim(), user, channel });
        // Only the event's commit (after the kernel's live-account check) lets the subscriber redeem the held code.
        return { account, scope: channel, items: [{ at, events: [{ connection: "slack", resource: channel, id: `pair:${key}`, kind: "slack.pair", author: user, data: { key } }] }] };
      }
      return { ...nothing, scope: channel };
    }
    const route = routeFor(push.read, team, owner);
    await route.observe?.(str(ev.text) ?? "");
    const e = await withContext(push.read, team, toSourceEvent(p, owner.user, route), str(ev.channel), str(ev.ts));
    const w = eventWrite(p, { team, domain: "" });
    if (!w) return { account, scope: channel, items: e ? [{ at: reactionAt(ev) ?? at, events: [e] }] : [] };
    // Without the workspace address the permalink is Slack's bare form, which resolves for the signed-in owner. A live
    // edit or deletion is news at its own time, not at the edited or deleted message's original timestamp.
    const when = w.tombstone ? at : (str(w.row.edited_at) ?? tsDate(String(w.row.ts)) ?? at);
    return { account, scope: channel, items: [{ at: when, table: "message", row: w.row, ...(w.tombstone ? { tombstone: true as const } : {}), ...(e && !w.tombstone ? { events: [e] } : {}) }] };
  }

  const trigger = str(p.trigger_id);
  const url = str(p.response_url);
  if (envelope.type === "slash_commands") {
    const user = str(p.user_id);
    const channel = str(p.channel_id) ?? "-";
    if (!trigger) return nothing;
    if (url) await push.saveResponse(trigger, url);
    const e: SourceEvent = {
      connection: "slack", resource: channel, id: `command:${trigger}`, kind: "slack.command", ...(user ? { author: user } : {}), text: str(p.text) ?? "", from_owner: mine(user),
      data: { command: str(p.command) ?? "", channel, trigger },
    };
    return { account, scope: channel, items: [{ at, events: [e] }] };
  }

  if (envelope.type === "interactive" && p.type === "block_actions") {
    const action = objs(p.actions)[0];
    const container = isObj(p.container) ? p.container : {};
    const user = str(isObj(p.user) ? p.user.id : undefined);
    const channel = str(container.channel_id) ?? "-";
    if (!trigger || !action) return nothing;
    if (url) await push.saveResponse(trigger, url);
    const message = isObj(p.message) ? { text: jsonOf(p.message.text) ?? null, blocks: jsonOf(p.message.blocks) ?? null } : undefined;
    const data: Record<string, Json> = {
      action: str(action.action_id) ?? "", ...(str(action.value) === undefined ? {} : { value: str(action.value) ?? "" }), channel, message_ts: str(container.message_ts) ?? "", trigger,
      ...(message ? { message } : {}),
    };
    const e: SourceEvent = { connection: "slack", resource: channel, id: `action:${trigger}`, kind: "slack.action", ...(user ? { author: user } : {}), from_owner: mine(user), data };
    return { account, scope: channel, items: [{ at, events: [e] }] };
  }
  return nothing;
}

const reactionAt = (ev: Obj): string | undefined => (str(ev.type)?.startsWith("reaction_") ? (tsDate(ev.event_ts) ?? undefined) : undefined);

// Routing's settle run asks whether the summoned conversation is one that can be read: the conversation key is
// `slack|<account>|<resource>|<thread>[|<entry>]`. A conversation that came to the instance's bot is checked with the bot's
// token, the identity that received it; any other with the owner's sign-in. It is excluded when Slack won't describe it.
export async function summonCheck(env: Env, conversation: string): Promise<"ok" | "excluded"> {
  const [, , resource = conversation, , entry] = conversation.split("|");
  const channel = resource.slice(resource.lastIndexOf(":") + 1);
  try {
    await (entry === BOT_ENTRY ? env.botApi("conversations.info", { channel }) : entry?.startsWith(APP_ENTRY) ? env.entryApi(entry, "conversations.info", { channel }) : env.api("conversations.info", { channel }));
    return "ok";
  } catch (err) {
    if (err instanceof SlackError && /channel_not_found|not_in_channel|access_denied/.test(err.code)) return "excluded";
    throw err;
  }
}
