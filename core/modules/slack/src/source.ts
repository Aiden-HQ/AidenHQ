import { recall, remember } from "./cache.ts";
import { PaceYield } from "./pace.ts";
import type { Cursor, FetchResult, Item, Json, SourceDecl, SourceEvent, StartResult, WebhookResult } from "@aidenhq/core-sdk";
import { APP_ENTRY, BOT_ENTRY, bodyText, carriesCode, conversationKind, conversationType, eventOf, eventWrite, guessType, isObj, jsonOf, list, mentionText, mentionedUsers, messageEvent, messageWrite, objs, pinEvent, str, TASK_EMOJI, tombstone, tsAt, tsDate, type Mapped, type Obj, type Route, type StagedFiles, type Target, type Team } from "./map.ts";

// The Slack source: gap sync (`fetch`, through the reader that can see each conversation) and the one mapping of Slack's pushed
// deliveries (`webhook`, shared by Socket Mode and the signed HTTP route). Mapping only: the kernel owns the store, the cursors, history,
// backoff, recovery of gaps and the events. Every copy of a message (live, polled, any account or reader) maps to the same event.

const DAY = 86_400_000;
const OVERLAP_MS = 2 * 3_600_000;
const WEEK_DAYS = 7;

// The page cursor that continues a page whose thread reads a rate limit cut short.
const THREADS = "threads";
// Reply pages yield after this many items, so one fetch's result stays bounded however many short threads a page names.
const READ_ITEMS = 200;
// The file keys a scope remembers staging (the overlap re-reads recent messages): the most recent this many.
const FILES_KEPT = 500;
// Why a served conversation no reader of ours can see is recorded as one accessibility loss.
const NO_READER = "no sign-in, bot or agent app of this instance can read the conversation";
// What a walk keeps in the scope's module state between pages, each under its walk's prefix.
const KEYS = ["newest", "readFrom", "seen", "threads", "pending", "after", "reply", "cold", "owned"];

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

// Who the owner is in each workspace (the sign-in's own user), so a view can tell the owner's messages from everyone else's.
const OWNER = { name: "owner", key: ["team_id"], tracked: [], scope: "team_id", requiredBy: ["intake"], cols: { team_id: "text", user_id: "text" } };
const ownerRow = (at: string, me: { team: string; user: string }): Item => ({ at, table: "owner", row: { team_id: me.team, user_id: me.user } });
// The DMs a bot of ours is in: the owner's chat with it, and other people's, which the owner is not part of.
const BOT_DM = { name: "bot_dm", key: ["team_id", "channel_id"], tracked: [], scope: "channel_id", requiredBy: ["intake"], cols: { team_id: "text", channel_id: "text" } };
const botDmRow = (at: string, team: string, channel: string): Item => ({ at, table: "bot_dm", row: { team_id: team, channel_id: channel } });

// One view per shape, readable by every warehouse reader.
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
    // The shared chat shape `apps.waiting_replies` reads (docs/design/sources.md).
    name: "chat_messages",
    select: `SELECT m.channel_id AS conversation, m.ts AS id, NULLIF(m.thread_ts, m.ts) AS thread,
    CASE COALESCE(m.channel_type, c.channel_type)
      WHEN 'im' THEN COALESCE(NULLIF(p.display_name, ''), p.handle, 'Direct message')
      WHEN 'mpim' THEN replace(regexp_replace(COALESCE(c.name, 'Group message'), '^mpdm-|-[0-9]+$', '', 'g'), '--', ', ')
      ELSE '#' || COALESCE(c.name, m.channel_id) END AS name,
    CASE WHEN COALESCE(m.channel_type, c.channel_type) IN ('im', 'mpim') THEN 'direct' ELSE 'group' END AS kind,
    m.source_ts AS sent_at, COALESCE(m.user_id = o.user_id, false) AS from_owner, COALESCE(NULLIF(u.display_name, ''), u.handle, m.user_id) AS sender, m.text,
    m.permalink || CASE WHEN m.thread_ts <> m.ts THEN '?thread_ts=' || m.thread_ts || '&cid=' || m.channel_id ELSE '' END AS url,
    COALESCE(m.text ~ ('<@' || o.user_id || '[>|]'), false) AS to_owner, false AS owner_reacted,
    (m.bot_id IS NOT NULL OR m.user_id IS NULL OR m.user_id = 'USLACKBOT' OR COALESCE(u.is_bot, false)
      OR EXISTS (SELECT 1 FROM src_slack.bot_dm d WHERE d.workspace_id = m.workspace_id AND d.team_id = m.team_id AND d.channel_id = m.channel_id)) AS ignore
  FROM src_slack.message m
  JOIN src_slack.owner o ON o.workspace_id = m.workspace_id AND o.team_id = m.team_id
  LEFT JOIN src_slack.channel c ON c.workspace_id = m.workspace_id AND c.team_id = m.team_id AND c.channel_id = m.channel_id
  LEFT JOIN src_slack.users u ON u.workspace_id = m.workspace_id AND u.team_id = m.team_id AND u.user_id = m.user_id
  LEFT JOIN src_slack.users p ON p.workspace_id = m.workspace_id AND p.team_id = m.team_id AND p.user_id = c.name
  WHERE NOT m.deleted AND COALESCE(m.subtype, '') IN ('', 'thread_broadcast', 'file_share', 'me_message', 'bot_message')`,
    comment: "Slack messages in the shared chat shape: conversation, thread, who sent it, whether it is the owner's or names them.",
  },
  {
    name: "changes",
    select: "SELECT seq, entity, entity_id, split_part(entity_id, '/', 1) AS team_id, CASE WHEN entity = 'message' THEN scope END AS channel_id, field, old_value, new_value, url, observed_at, false AS baseline FROM src_slack.change",
    comment: "Changes with observed_at, by entity. entity = message: edits (field text: old_value is the previous revision) and deletes (field deleted), entity_id team_id/channel_id/ts. entity = users: a person's changed tz, title or deleted (deactivated), entity_id team_id/user_id, channel_id empty. Filter on entity before field.",
  },
];

// A stored message the owner is in: a DM, one of the owner's, one naming the owner or one of our bots ($5 the owner, $6 our bots).
const IN_IT = "workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND NOT deleted AND (channel_type IN ('im', 'mpim') OR user_id = $5 OR strpos(text, '<@' || $5) > 0 OR EXISTS (SELECT 1 FROM unnest($6::text[]) b WHERE strpos(text, '<@' || b) > 0))";

// Named read-only SQL over src_slack, run by `sources.read` ($1 is the workspace).
const READS = {
  // The threads of a conversation the owner is in, by what is stored (a stored root with no reply yet counts, flagged so); `$4` is the keyset after
  // which the next 5,000 are read, and `thread_known` asks about one thread.
  known_threads: `SELECT COALESCE(thread_ts, ts) AS thread_ts, max(ts) AS last_ts, bool_or(thread_ts IS NOT NULL) AS replied FROM src_slack.message WHERE ${IN_IT} AND COALESCE(thread_ts, ts) > $4 GROUP BY 1 ORDER BY 1 LIMIT 5000`,
  thread_known: `SELECT 1 AS known FROM src_slack.message WHERE ${IN_IT} AND COALESCE(thread_ts, ts) = $4 LIMIT 1`,
  thread_of: "SELECT thread_ts FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND ts = $4 AND NOT deleted LIMIT 1",
  week_messages: "SELECT ts, thread_ts FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND NOT deleted AND ts > $4 AND ts < $5",
  // Whether a conversation was served at all: any stored message (a live push included) is evidence it was readable.
  stored_message: "SELECT 1 AS served FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 LIMIT 1",
  stored: "SELECT channel_id, max(channel_type) AS channel_type, max(source_ts) AS last_at FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 GROUP BY channel_id ORDER BY last_at DESC NULLS LAST",
  bots: "SELECT user_id FROM src_slack.users WHERE workspace_id = $1 AND team_id = $2 AND user_id = ANY($3::text[]) AND is_bot",
  user_name: "SELECT COALESCE(NULLIF(display_name, ''), handle) AS name FROM src_slack.users WHERE workspace_id = $1 AND team_id = $2 AND user_id = $3",
  channel_name: "SELECT name FROM src_slack.channel WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3",
  message_text: "SELECT text FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND ts = $4 AND NOT deleted",
  // The owner's own earlier message in a thread ($4 the root, $5 the owner, $6 the message), and in the conversation in the
  // 24 hours before a message ($4 the owner, $5 the message): the addressing facts a message's reader is given.
  owner_in_thread: "SELECT 1 AS hit FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND COALESCE(thread_ts, ts) = $4 AND user_id = $5 AND bot_id IS NULL AND NOT deleted AND ts < $6 LIMIT 1",
  owner_recent: "SELECT 1 AS hit FROM src_slack.message WHERE workspace_id = $1 AND team_id = $2 AND channel_id = $3 AND user_id = $4 AND bot_id IS NULL AND NOT deleted AND ts < $5 AND source_ts >= to_timestamp($5::double precision) - interval '24 hours' LIMIT 1",
  orphans: "SELECT DISTINCT channel_id FROM src_slack.message m WHERE workspace_id = $1 AND team_id = $2 AND NOT EXISTS (SELECT 1 FROM src_slack.channel c WHERE c.workspace_id = m.workspace_id AND c.team_id = m.team_id AND c.channel_id = m.channel_id)",
};

export const decl: SourceDecl = { name: "slack", tables: [MESSAGE, CHANNEL, USERS, OWNER, BOT_DM], views: VIEWS, reads: READS, cursor: "time", overlapMs: OVERLAP_MS, historyDays: 7, everyMs: DAY, namespace: "event" };

export class SlackError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`slack ${method}: ${code}`);
    this.code = code;
  }
}
export class RateLimited extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, method?: string) {
    super(method ? `slack rate limited ${method}` : "slack rate limited");
    this.retryAfterMs = retryAfterMs;
  }
}

// What the source needs of its host: the Web API as the owner, as the instance's bot and as an agent's app, the source's own read SQL,
// the bot workspace and the owner's identity, and the clock. A scope is the team id (its people), `reactions:<team>`,
// `week:<conversation>` or the bare conversation id: the id is the value of `message.channel_id`, which the runner compares with the
// scope name when it purges a retired scope.
export type Env = {
  api(method: string, params?: Record<string, string>): Promise<Obj>;
  // The same with the bot's token.
  botApi(method: string, params?: Record<string, string>): Promise<Obj>;
  // The same with the bot token of the agent app an entry (`slack:app:<app id>`) names.
  entryApi(entry: string, method: string, params?: Record<string, string>): Promise<Obj>;
  read(name: string, params: unknown[]): Promise<Obj[]>;
  // Stage one message's files with the bound sign-in (the history poll is bound); keys whose revision was already staged are skipped.
  stage(m: Obj, channel: string, ts: string, o: { skip: (key: string) => boolean; revision: string }): Promise<StagedFiles | undefined>;
  // Whether the kernel holds an ask still waiting for its reply in a thread of this team's channel.
  openAsk(team: string, channel: string, thread: string): Promise<boolean>;
  // The account's Slack team (vendor identity, the rows' `team_id`), its address and the signed-in user there. `refresh`
  // asks Slack again (a sign-in may have moved to another workspace) and records which account this team belongs to.
  identity(refresh?: boolean): Promise<{ team: string; domain: string; user: string }>;
  // The team the bot is installed in (the one with the live feed), if there is a bot.
  home(): Promise<string | undefined>;
  // The paired owner (the kernel's pairing), their command DM, the bot's own user id and the agents' apps.
  owner(): Promise<Paired>;
  now(): number;
};

// The paired owner as the kernel attests them, where they pair, and the instance's bots.
export type Paired = { user?: string; channel?: string; bot?: string; apps?: { agent: string; app_id: string; bot_user: string }[] };

// Who reads a conversation: the owner's sign-in, the instance's bot, or an agent's app (its entry).
export type Reader = string;
const USER = "user";
const BOT = "bot";
type Call = (method: string, params?: Record<string, string>) => Promise<Obj>;
const callAs = (env: Pick<Env, "api" | "botApi" | "entryApi">, reader: Reader): Call => (method, params = {}) => (reader === USER ? env.api(method, params) : reader === BOT ? env.botApi(method, params) : env.entryApi(reader, method, params));
const lazy = <T>(f: () => Promise<T>): (() => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
};

const RECEIVER: Target = { to: "*", entry: BOT_ENTRY };
// Every bot of ours by user id: the instance's, and each agent's own app (its entry names the app).
function botsOf(o: Paired): Record<string, Target> {
  const own = Object.fromEntries((o.apps ?? []).map((a) => [a.bot_user, { to: a.agent, entry: `${APP_ENTRY}${a.app_id}` }]));
  return { ...(o.bot ? { [o.bot]: RECEIVER } : {}), ...own };
}

// What classification reads of the instance: the bots messages may be addressed to, what the one DM being mapped is with, and the
// workspace's bots from the ingested directory. A message's mentions are looked up in the directory when `observe` sees its text
// (once per user), not the whole directory up front. `dm`: what the one DM being mapped is with (`conversationOf`).
export function routeFor(read: Env["read"], team: string, o: Paired, dm?: Dm): Route {
  const bots = new Set<string>();
  const checked = new Set<string>();
  const observe = async (text: string) => {
    const ids = [...new Set(mentionedUsers(text))].filter((u) => u && !checked.has(u));
    if (!ids.length) return;
    for (const u of ids) checked.add(u);
    for (const r of await read("bots", [team, ids])) bots.add(String(r.user_id));
  };
  const named = botsOf(o);
  return { team, ...(Object.keys(named).length ? { bots: named } : {}), ...(dm?.target ? { dm: dm.target } : {}), ...(dm?.members ? { members: dm.members } : {}), ...(dm?.size ? { size: dm.size } : {}), isBot: (u) => (bots.has(u) ? true : undefined), observe };
}

// The one rule for who is the owner on a copy of a message, live or polled: the sign-in's own user where the workspace has no
// bot of ours to pair with, and in the bot's workspace the paired owner only when the sign-in is that same person. A bot with no
// pairing yet, or two people, attests nobody, so no copy claims what another cannot.
function verifiedOwner(o: { team: string; home: string | undefined; paired: string | undefined; signedIn: string | undefined }): string | undefined {
  if (o.home !== o.team) return o.signedIn || undefined;
  return o.paired !== undefined && o.paired === o.signedIn ? o.paired : undefined;
}

// Where a message shaped like a pairing code is never text: a group DM, the instance's own bot's DM, and a one-to-one DM nobody could say
// who is in. Only a conversation positively known to be someone else's (a channel, a DM between two people) keeps it as a message.
const guarded = (type: string | undefined, dm: Dm | undefined): boolean => type === "mpim" || type === undefined || (type === "im" && (dm?.target?.entry === BOT_ENTRY || dm?.members === undefined));

type Dm = { target?: Target | undefined; members?: string[] | undefined; size?: number | undefined };
type Asker = (reader: Reader, method: string, params: Record<string, string>) => Promise<Obj>;
// `no_credential`: a delivery runs bound to no sign-in, so the owner's own reads are not there to ask: what is learned without them is not final.
const FOREIGN = /^(channel_not_found|not_in_channel|access_denied|no_credential)$/;

// The instance's bot and each agent's own app, each with the user id it is in a conversation as.
const botReaders = (o: Paired): { reader: Reader; self: string }[] => [...(o.bot ? [{ reader: BOT, self: o.bot }] : []), ...(o.apps ?? []).map((a) => ({ reader: `${APP_ENTRY}${a.app_id}`, self: a.bot_user }))];

// Who may read a conversation, in the order they are tried: the one last used (`hint`: how a conversation only a bot is in keeps being read as
// that bot), the owner's sign-in, then (`ours`: in the bot's workspace) the instance's bot and each agent's own app.
function readersFor(o: Paired, opts: { hint?: string | undefined; ours?: boolean } = {}): { reader: Reader; self?: string }[] {
  const all: { reader: Reader; self?: string }[] = [{ reader: USER }, ...(opts.ours === false ? [] : botReaders(o))];
  const { hint } = opts;
  return hint ? [all.find((r) => r.reader === hint) ?? { reader: hint }, ...all.filter((r) => r.reader !== hint)] : all;
}

// A DM is with the bot of ours that is in it, whoever reads it: the other person of the owner's own DM is asked of Slack
// (`conversations.info`), then the bot and each agent's app each as the reader that can see it. A group DM's members are Slack's
// (`conversations.members`), by the first reader of ours that sees it. Learned once per conversation.
export async function conversationOf(kind: "im" | "mpim", ask: Asker, o: Paired, channel: string, now: number): Promise<Dm> {
  const bots = botsOf(o);
  // What was learned of a DM holds for the bots of that moment: an agent app added or removed asks again.
  const roster = kind === "im" ? JSON.stringify(Object.entries(bots).map(([u, t]) => [u, t.entry]).sort()) : "";
  const hit = recall<{ dm: Dm; roster: string }>(`dm:${channel}`, now);
  if (hit && hit.roster === roster) return hit.dm;
  let partial = false;
  for (const { reader, self } of readersFor(o)) {
    try {
      let dm: Dm;
      if (kind === "im") {
        const info = (await ask(reader, "conversations.info", { channel })).channel;
        const peer = isObj(info) ? str(info.user) : undefined;
        // Who is in it: the other person Slack names, and whoever reads (the owner as paired, the bot, the app).
        dm = { target: (peer ? bots[peer] : undefined) ?? (self ? bots[self] : undefined), members: [peer, self ?? o.user].filter((u): u is string => u !== undefined) };
      } else {
        const members: string[] = [];
        for await (const m of pages((method, params) => ask(reader, method, params ?? {}), "conversations.members", { channel }, "members")) if (typeof m === "string") members.push(m);
        dm = { members };
      }
      return remember(`dm:${channel}`, { dm, roster }, Number.POSITIVE_INFINITY).dm;
    } catch (err) {
      if (err instanceof SlackError && FOREIGN.test(err.code)) {
        partial ||= err.code === "no_credential";
        continue;
      }
      throw err;
    }
  }
  // No reader of ours sees it (yet): asked again soon, and at once by a reader that can ask as the owner.
  remember(`dm:${channel}`, { dm: {}, roster }, now + (partial ? 60_000 : 10 * 60_000));
  return {};
}

// A channel's member count, as Slack states it (`conversations.info` with `include_num_members`, by the first reader of ours that sees
// it): one call per channel a day, never per message. A failed read leaves the size unknown and is asked again soon.
const SIZE_READS = new Map<string, Promise<Dm>>();
const SIZE_TTL = 24 * 60 * 60_000;
export function channelSizeOf(ask: Asker, o: Paired, channel: string, now: number): Promise<Dm> {
  const hit = recall<{ size: number | undefined }>(`size:${channel}`, now);
  if (hit) return Promise.resolve({ size: hit.size });
  // Deliveries arriving together for one channel share a single read.
  const pending = SIZE_READS.get(channel);
  if (pending) return pending;
  const read = readChannelSize(ask, o, channel, now).finally(() => SIZE_READS.delete(channel));
  SIZE_READS.set(channel, read);
  return read;
}
async function readChannelSize(ask: Asker, o: Paired, channel: string, now: number): Promise<Dm> {
  let partial = false;
  for (const { reader } of readersFor(o)) {
    try {
      const c = (await ask(reader, "conversations.info", { channel, include_num_members: "true" })).channel;
      const n = isObj(c) ? c.num_members : undefined;
      const size = typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
      remember(`size:${channel}`, { size }, now + (size === undefined ? 10 * 60_000 : SIZE_TTL));
      return { size };
    } catch (err) {
      if (err instanceof SlackError && FOREIGN.test(err.code)) {
        partial ||= err.code === "no_credential";
        continue;
      }
      break;
    }
  }
  remember(`size:${channel}`, { size: undefined }, now + (partial ? 60_000 : 10 * 60_000));
  return {};
}

// A conversation as Slack describes it: how a scope learns a group DM from a channel, once, then keeps it in its state.
async function conversation(env: Env, channel: string, reader: Reader = USER): Promise<Obj> {
  const c = (await callAs(env, reader)("conversations.info", { channel })).channel;
  return isObj(c) ? c : {};
}

async function* pages(call: Call, method: string, params: Record<string, string>, key: string): AsyncGenerator<unknown> {
  let cursor = "";
  do {
    const r = await call(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) });
    cursor = nextOf(r, method, key);
    for (const x of list(r[key])) yield x;
  } while (cursor);
}
// A page is complete only if what it lists is there and, when Slack says more remains, it names where; a limited history is no history.
function nextOf(r: Obj, method: string, key: string): string {
  const next = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined) ?? "";
  if (!Array.isArray(r[key])) throw new SlackError(method, `no_${key}`);
  if (r.has_more === true && !next) throw new SlackError(method, "has_more_without_cursor");
  if (r.is_limited === true) throw new SlackError(method, "history_limited");
  return next;
}

// How often each conversation is polled. Live messages come from the Events API (Socket Mode or the signed HTTP route); the
// poll is the backstop for what the live feed missed and the only feed of a workspace without the bot. Slack allows an
// internal app's conversations.history and conversations.replies Tier 3, 50+ calls a minute per method, workspace and app
// (https://docs.slack.dev/apis/web-api/rate-limits, https://docs.slack.dev/reference/methods/conversations.history); the 1 a minute
// tier applies only to commercially distributed non-Marketplace apps, and every install creates its own internal app
// (https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps). An account's steady polls stay under a
// fifth of that, leaving the rest to agents' reads and recoveries: the HOT most recently active conversations hourly, the rest
// daily, and the weekly re-reads weekly, each spread wider as the list grows.
const HOUR = 3_600_000;
const HOT = 50;
// Passes an hour the rest of the conversations and the weekly re-reads may take, each.
const REST_PER_HOUR = 250;
const WEEK_PER_HOUR = 100;
const spread = (n: number, floorMs: number, perHour: number) => Math.max(floorMs, Math.ceil((n * HOUR) / perHour));

const createdOf = (c: Obj): string | undefined => (typeof c.created === "number" && c.created > 0 ? new Date(c.created * 1000).toISOString() : undefined);

// What the owner's conversations are listed by, for the scopes and for the directory's names.
const CONVERSATIONS = { types: "public_channel,private_channel,mpim,im", exclude_archived: "true" };

export async function scopes(env: Env) {
  // The sign-in's team is learned here, as soon as the account connects, so its live events find their account.
  const { team } = await env.identity(true);
  const [paired, home] = await Promise.all([env.owner(), env.home()]);
  const listed = new Map<string, { id: string; created?: string | undefined }>();
  const add = (c: Obj) => {
    const id = String(c.id);
    if (!listed.has(id)) listed.set(id, { id, created: createdOf(c) });
  };
  const list = async (call: Call) => {
    for await (const c of pages(call, "users.conversations", CONVERSATIONS, "channels")) if (isObj(c)) add(c);
  };
  await list((m, p) => env.api(m, p));
  const stored = await env.read("stored", [team]);
  // The instance's bot and each agent's app belong to the bot's workspace: what they are in and the owner is not (a coworker's DM to
  // the bot) is read as them. Each listing fails alone and never blocks the owner's: a failed one keeps what was stored of its
  // conversations (a scope left out of a listing is purged).
  if (home === team) {
    let kept = false;
    for (const { reader } of botReaders(paired)) {
      try {
        await list(callAs(env, reader));
      } catch (err) {
        kept = true;
        console.error(`slack: the conversations of ${reader} could not be listed, so those already known are kept`, err instanceof Error ? err.message : String(err));
      }
    }
    if (kept) for (const r of stored) add({ id: String(r.channel_id) });
  }
  const lastAt = new Map(stored.map((r) => [String(r.channel_id), Date.parse(String(r.last_at)) || 0]));
  // The most recently active first: the live feed keeps the store's activity current, and the hourly reconcile re-ranks.
  const ranked = [...listed.values()].sort((a, b) => (lastAt.get(b.id) ?? 0) - (lastAt.get(a.id) ?? 0));
  const restMs = spread(ranked.length - HOT, DAY, REST_PER_HOUR);
  const weekMs = spread(ranked.length, WEEK_DAYS * DAY, WEEK_PER_HOUR);
  // Every conversation is a scope for Intake: what it needs of each is decided per message (src/map.ts), so with bulk ingest off only
  // those messages are stored.
  const needed = ["intake"];
  const out: { scope: string; retire: "purge"; historyDays?: number; everyMs?: number; requiredBy: string[]; created?: string }[] = [
    { scope: team, retire: "purge", historyDays: 0, everyMs: DAY, requiredBy: needed },
    { scope: pinsScope(team), retire: "purge", historyDays: 0, everyMs: DAY, requiredBy: needed },
  ];
  ranked.forEach(({ id, created }, rank) => {
    out.push({ scope: id, retire: "purge", everyMs: rank < HOT ? HOUR : restMs, requiredBy: needed, ...(created ? { created } : {}) }, { scope: `week:${id}`, retire: "purge", historyDays: 0, everyMs: weekMs, requiredBy: needed });
  });
  return out;
}

// What a gap in the live feed (a reconnect, a delivery that was not stored) owes: the pins listing and the conversations active in
// the last week, by a stored message or a live delivery (an agent's DM, or a message bulk ingest left unstored, is only the latter).
// A quieter conversation's own poll reads the gap from its cursor, which only a poll moves; the directory and the weekly re-reads have
// nothing a live event carries, and owing them would only run them early.
export const FEED_ACTIVE_MS = WEEK_DAYS * DAY;
export function feedGapScopes(team: string, stored: Obj[], seen: string[], now: number): string[] {
  const active = stored.filter((r) => Date.parse(String(r.last_at)) >= now - FEED_ACTIVE_MS).map((r) => String(r.channel_id));
  return [...new Set([pinsScope(team), ...active, ...seen])];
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
// The file keys a scope staged, each with the edit revision it was staged for ("" when unedited).
const fileRevisions = (v: unknown): Map<string, string> => {
  const out = new Map<string, string>();
  if (isObj(v)) for (const [k, rev] of Object.entries(v)) if (typeof rev === "string") out.set(k, rev);
  return out;
};

export const pinsScope = (team: string): string => `reactions:${team}`;
const PIN = "pin:";

type Me = { team: string; domain: string; user: string };
async function who(env: Env, me: Me): Promise<{ team: Team; owner: string | undefined; paired: Paired; ours: boolean }> {
  const [home, paired] = await Promise.all([env.home(), env.owner()]);
  return { team: { team: me.team, domain: me.domain }, owner: verifiedOwner({ team: me.team, home, paired: paired.user, signedIn: me.user }), paired, ours: home === me.team };
}

// The reader of a conversation, as `readersFor` orders them. A conversation only a bot or an app is in is still read; one none of them sees
// answers `undefined`.
async function firstReader<T>(env: Env, paired: Paired, ours: boolean, hint: string | undefined, run: (reader: Reader, call: Call) => Promise<T>): Promise<{ reader: Reader; got: T } | undefined> {
  for (const { reader } of readersFor(paired, { hint, ours })) {
    try {
      return { reader, got: await run(reader, callAs(env, reader)) };
    } catch (err) {
      if (err instanceof SlackError && PERMANENT.test(err.code)) continue;
      throw err;
    }
  }
  return undefined;
}

// The threads of a conversation the owner is in that the warehouse holds (thread, newest stored message), in pages of the read's size.
async function knownThreads(env: Env, team: string, channel: string, owner: string | undefined, paired: Paired): Promise<Map<string, { last: string; replied: boolean }>> {
  const out = new Map<string, { last: string; replied: boolean }>();
  const bots = Object.keys(botsOf(paired));
  for (let after = ""; ; ) {
    const rows = await env.read("known_threads", [team, channel, after, owner ?? "-", bots]);
    for (const r of rows) out.set(String(r.thread_ts), { last: String(r.last_ts), replied: r.replied === true });
    if (rows.length < 5000) return out;
    after = String(rows[rows.length - 1]?.thread_ts);
  }
}

// One page of a conversation's history and the replies of the threads it names. The weekly scope reads the last week whole and
// emits only the tombstones of what Slack no longer returns (deletion evidence, never an announcement: what a poll missed is the
// ordinary walk's); its pages carry what they have seen in the scope's module state.
async function channelPage(env: Env, me: Me, channel: string, from: From, state: State, week: boolean) {
  const { team, owner, paired, ours } = await who(env, me);
  const hint = strings(state.reader)[0];
  const first = from.page === undefined;
  // The live and history walks of a scope share its module state across passes (a pass reads the live walk first, then resumes a
  // paused history walk), so each walk keeps its own keys: a live page must never overwrite what a paused history walk is waiting on.
  // `type` and `reader` are the scope's, not a walk's.
  const walk = from.until === undefined ? "live" : "history";
  const key = (k: string) => `${walk}.${k}`;
  const held = (k: string) => strings(state[key(k)]);
  const now = env.now();
  const since = Date.parse(from.since);
  const oldest = tsAt(week ? now - WEEK_DAYS * DAY : since);
  // A recovery walk reads the history back at least a week: a thread whose parent is older than the walked range is named only
  // by that parent (its `latest_reply`), and may hold a first mention of the owner that no other read returns. Counted from the walk's
  // frozen end, so every page asks for the same range.
  const historyOldest = from.until === undefined ? oldest : tsAt(Math.min(since, Date.parse(from.until) - FEED_ACTIVE_MS));
  const latest = from.until === undefined ? undefined : tsAt(Date.parse(from.until));
  // After a rate limit mid-page the next fetch (`threads`) skips the history read: the threads not yet read, and where the history
  // continues, are in the scope's state.
  const resume = from.page === THREADS;
  const historyParams = { channel, oldest: historyOldest, limit: "200", ...(latest ? { latest } : {}), ...(from.page && !resume ? { cursor: from.page } : {}) };
  let reader: Reader;
  let r: Obj;
  if (resume) {
    reader = hint ?? USER;
    r = { response_metadata: { next_cursor: held("after")[0] ?? "" } };
  } else {
    const got = await firstReader(env, paired, ours, hint, async (_rd, c) => {
      const out = await c("conversations.history", historyParams);
      nextOf(out, "conversations.history", "messages");
      return out;
    });
    if (!got) {
      // An earlier pass or push (or a stored message) proves the conversation was served; one never served was never readable.
      const served = state.served !== undefined || strings(state.type).length > 0 || strings(state.polled).length > 0 || state["live.newest"] !== undefined || state["history.newest"] !== undefined;
      if (!served && (await env.read("stored_message", [team.team, channel])).length === 0) return { unreadable: true as const };
      // A served conversation no reader can see now is one open accessibility gap: record the walked range once and read
      // nothing until a reader can, keeping the cursor where it was. A live walk reaches again, so once the gap is marked it
      // records nothing new. A history walk ends unread here, so its walked range is still recorded as lost (the live read
      // may have marked the gap from a later cursor, and Resync has to be able to recover the older range too).
      const to = from.until === undefined ? now : Date.parse(from.until);
      const lost = { from: iso(since), to: iso(to), why: NO_READER };
      if (state.inaccessible !== undefined) return from.until === undefined ? { unreadable: true as const } : { lost };
      return { lost, state: { set: { inaccessible: [iso(now)] } } };
    }
    reader = got.reader;
    r = got.got;
  }
  const call = callAs(env, reader);
  const type = strings(state.type)[0] ?? guessType(channel) ?? conversationType(await conversation(env, channel, reader));
  // A DM's bot is learned for every copy of its messages: a pairing code is only one sent to the instance's own bot.
  const askAs = (rd: Reader, m: string, p: Record<string, string>) => callAs(env, rd)(m, p);
  const dm = type === "im" || type === "mpim" ? await conversationOf(type, askAs, paired, channel, now) : undefined;
  const route = routeFor(env.read, team.team, paired, dm);
  const direct = guarded(type, dm);
  // An agent app's own DMs stay out of the warehouse, whichever credential reads them.
  const eventOnly = reader.startsWith(APP_ENTRY) || dm?.target?.entry.startsWith(APP_ENTRY) === true;

  const items: Item[] = [];
  const seen = new Set(first ? [] : held("seen"));
  const threads = new Set(first ? [] : held("threads"));
  // Threads an older parent showed the owner in: it is not stored, and a resumed walk reads no history again.
  const owned = new Set(first ? [] : held("owned"));
  const stagedFiles = fileRevisions(state[key("files")]);
  const rememberFile = (file: string, revision: string) => {
    stagedFiles.delete(file);
    stagedFiles.set(file, revision);
    while (stagedFiles.size > FILES_KEPT) {
      const oldest = stagedFiles.keys().next().value;
      if (oldest === undefined) break;
      stagedFiles.delete(oldest);
    }
  };
  const filesState = (): Record<string, Json> => {
    if (!stagedFiles.size) return {};
    const files: Record<string, Json> = {};
    for (const [file, revision] of stagedFiles) files[file] = revision;
    return { [key("files")]: files };
  };
  let newest = first ? 0 : Number(held("newest")[0] ?? 0);
  const readFrom = first ? tsAt(now) : (held("readFrom")[0] ?? tsAt(now));
  const context = memoized(env.read);
  const known = lazy(() => knownThreads(env, team.team, channel, owner, paired));
  // `ownerBefore`: the thread's own read shows the owner wrote in it before this message (that reply may still be in this
  // uncommitted page, so the warehouse would not know it yet).
  const add = async (m: Obj, inThread: boolean, ownerBefore = false) => {
    const w = messageWrite(team, channel, m, type, direct);
    const ts = String(m.ts);
    seen.add(ts);
    // A resumed page read no history: a reply's time is no proof that the top-level posts before it were read.
    if (!resume) newest = Math.max(newest, Number(ts));
    if (week) return;
    // A pairing code in the instance's own DM is never an event.
    const keep = !w.tombstone && !(direct && carriesCode(m));
    if (keep) await route.observe?.(mentionText(m));
    // A file shared in a message is downloaded and staged here, while the read is bound to the sign-in (the live feed does the
    // same in its listen); one that cannot be staged is named as omitted and never fails the message. Each key remembers the
    // edit revision it was staged for: a new revision stages again, and a re-read of the same revision skips.
    const revision = isObj(m.edited) ? (str(m.edited.ts) ?? "") : "";
    // A channel's size is asked once a message needs it, so a quiet poll costs no call.
    if (keep && conversationKind(type) === "channel" && route.size === undefined) route.size = (await channelSizeOf(askAs, paired, channel, now)).size;
    const staged = keep && objs(m.files).length ? await env.stage(m, channel, ts, { skip: (file) => stagedFiles.get(file) === revision, revision }) : undefined;
    for (const f of staged ? [...staged.staged, ...staged.omitted] : []) rememberFile(f.key, revision);
    const read = keep ? await withContext(context, team.team, messageEvent(m, channel, type, undefined, { ownerId: owner, route, team, known: inThread, ...(staged ? { media: staged } : {}) }), channel, ts, owner) : null;
    const facts = read?.event.addressing;
    const mapped = read && facts && ownerBefore && facts.owner_in_thread === false ? { ...read, event: { ...read.event, addressing: { ...facts, owner_in_thread: true } } } : read;
    // An edited message is news at its edit's time, not at the original post's (a poll past `live_since` must announce the edit).
    const edited = isObj(m.edited) ? tsDate(m.edited.ts) : null;
    const needed = mapped?.needed ?? (type === "im" || type === "mpim" || (owner !== undefined && m.user === owner));
    const e = mapped?.event;
    if (eventOnly && !e) return;
    items.push({
      at: (e && edited) || tsDate(ts) || iso(now),
      ...(eventOnly ? {} : { table: "message", row: w.row, ...(w.tombstone ? { tombstone: true as const } : {}) }),
      ...(e ? { events: [e] } : {}),
      requiredBy: needed ? ["intake"] : [],
    });
  };
  // A thread's participation: the owner started it, answered in it, or the warehouse already knows it holds them.
  // A complete reply_users list without the owner rules out their replies; a missing or truncated list leaves it unknown.
  const participation = async (root: Obj | undefined, ts: string): Promise<boolean | undefined> => {
    if (owner === undefined || week) return false;
    if (owned.has(ts) || root?.user === owner || strings(root?.reply_users).includes(owner)) return true;
    if ((await known()).has(ts) || (await env.openAsk(team.team, channel, ts))) return true;
    const users = strings(root?.reply_users);
    const count = typeof root?.reply_users_count === "number" ? root.reply_users_count : undefined;
    return root?.reply_users !== undefined && count !== undefined && count <= users.length ? false : undefined;
  };
  // Bounded progress for a thread paused between pages: no message bodies are kept. A thread whose participation is
  // unknown is scanned page by page until it is known (`scan`), then read again page by page to emit its replies (`emit`).
  type ThreadProgress = { ts: string; fromTs: string; phase: "scan" | "emit"; cursor: string; mine: boolean; ownerFirst: number | null; offset: number };
  const readThread = async (ts: string, fromTs: string, prior: ThreadProgress | undefined): Promise<{ progress: ThreadProgress; retryAfterMs?: number; yieldMs?: number } | undefined> => {
    const replies = async (cursor: string) => {
      const page = await call("conversations.replies", { channel, ts, ...(week ? {} : { oldest: fromTs }), ...(latest ? { latest } : {}), limit: "200", ...(cursor ? { cursor } : {}) });
      const next = nextOf(page, "conversations.replies", "messages");
      return { messages: objs(page.messages), next: next || undefined };
    };
    const ownerFirstIn = (messages: Obj[], ownerFirst: number | null) => {
      let first = ownerFirst;
      for (const m of messages) if (owner !== undefined && m.user === owner && !m.bot_id) first = first === null || Number(m.ts) < first ? Number(m.ts) : first;
      return first;
    };
    const emit = async (messages: Obj[], mine: boolean, ownerFirst: number | null, from: number): Promise<{ ok: true } | { ok: false; offset: number; err: unknown }> => {
      for (let i = from; i < messages.length; i++) {
        const m = messages[i]!;
        if (m.ts === ts) continue;
        try {
          await add(m, mine, ownerFirst !== null && Number(m.ts) > ownerFirst);
        } catch (err) {
          return { ok: false, offset: i, err };
        }
      }
      return { ok: true };
    };
    const stop = (progress: ThreadProgress, err: unknown): { progress: ThreadProgress; retryAfterMs?: number; yieldMs?: number } | undefined => {
      if (err instanceof RateLimited) return { progress, retryAfterMs: err.retryAfterMs };
      if (err instanceof PaceYield) return { progress, yieldMs: Math.max(1, err.waitMs) };
      if (err instanceof SlackError && GONE_THREAD.test(err.code)) return undefined;
      throw err;
    };
    try {
      if (!prior) {
        let page: { messages: Obj[]; next: string | undefined };
        try {
          page = await replies("");
        } catch (err) {
          return stop({ ts, fromTs, phase: "scan", cursor: "", mine: false, ownerFirst: null, offset: 0 }, err);
        }
        const root = page.messages.find((m) => m.ts === ts);
        let mine = await participation(root, ts);
        const ownerFirst = ownerFirstIn(page.messages, null);
        if (mine === undefined && ownerFirst !== null) mine = true;
        if (mine === undefined && !page.next) mine = false;
        if (mine !== undefined) {
          const sent = await emit(page.messages, mine, ownerFirst, 0);
          if (!sent.ok) return stop({ ts, fromTs, phase: "emit", cursor: "", mine, ownerFirst, offset: sent.offset }, sent.err);
          if (!page.next) {
            threads.add(ts);
            return undefined;
          }
          return { progress: { ts, fromTs, phase: "emit", cursor: page.next, mine, ownerFirst, offset: 0 } };
        }
        return { progress: { ts, fromTs, phase: "scan", cursor: page.next ?? "", mine: false, ownerFirst, offset: 0 } };
      }
      let page: { messages: Obj[]; next: string | undefined };
      try {
        page = await replies(prior.cursor);
      } catch (err) {
        return stop(prior, err);
      }
      const ownerFirst = ownerFirstIn(page.messages, prior.ownerFirst);
      if (prior.phase === "scan") {
        let mine = ownerFirst !== null ? true : undefined;
        if (mine === undefined && prior.cursor === "") mine = await participation(page.messages.find((m) => m.ts === ts), ts);
        if (mine === undefined && !page.next) mine = false;
        if (mine !== undefined && prior.cursor === "") {
          // This is the thread's first page, so it can be emitted now instead of read again.
          const sent = await emit(page.messages, mine, ownerFirst, 0);
          if (!sent.ok) return stop({ ...prior, phase: "emit", cursor: "", mine, ownerFirst, offset: sent.offset }, sent.err);
          if (!page.next) {
            threads.add(ts);
            return undefined;
          }
          return { progress: { ...prior, phase: "emit", cursor: page.next, mine, ownerFirst, offset: 0 } };
        }
        if (mine !== undefined) return { progress: { ...prior, phase: "emit", cursor: "", mine, ownerFirst, offset: 0 } };
        return { progress: { ...prior, cursor: page.next ?? prior.cursor, ownerFirst, offset: 0 } };
      }
      const sent = await emit(page.messages, prior.mine, ownerFirst, prior.offset);
      if (!sent.ok) return stop({ ...prior, ownerFirst, offset: sent.offset }, sent.err);
      if (!page.next) {
        threads.add(ts);
        return undefined;
      }
      return { progress: { ...prior, cursor: page.next, ownerFirst, offset: 0 } };
    } catch (err) {
      return stop(prior ?? { ts, fromTs, phase: "scan", cursor: "", mine: false, ownerFirst: null, offset: 0 }, err);
    }
  };

  // One directory read for the page's mentions; thread replies are looked up as their pages come.
  await route.observe?.(objs(r.messages).map(mentionText).join(" "));
  // The threads to read, each from where its replies have not been read: a paused read's are kept in the state as `thread@from`.
  const named = new Map<string, string>(resume ? held("pending").map((p) => (p.includes("@") ? ([p.slice(0, p.indexOf("@")), p.slice(p.indexOf("@") + 1)] as const) : ([p, oldest] as const))) : []);
  try {
    for (const m of objs(r.messages)) {
      const ts = String(m.ts);
      const replied = Number(m.reply_count) > 0;
      // An older parent is read only to name its thread and the owner's part in it: it is not of the walked range.
      if (walk === "history" && Number(ts) <= Number(oldest)) {
        if (owner !== undefined && (m.user === owner || strings(m.reply_users).includes(owner))) owned.add(ts);
      } else await add(m, !week && owner !== undefined && replied && (strings(m.reply_users).includes(owner) || (await known()).has(ts)));
      if (replied && Number(m.latest_reply) > Number(oldest)) named.set(ts, oldest);
    }
  } catch (err) {
    if (!(err instanceof PaceYield)) throw err;
    // What was read is kept; the same history page is read again when the next Slack slot is free.
    return { items, done: false as const, cursor: from.page, yieldMs: Math.max(1, err.waitMs), state: { set: { type: [type], reader: [reader] } } };
  }
  // A first reply to a parent older than the page's window never names a thread in the history: the warehouse's threads the owner
  // is in are read too. A live poll reads a thread active in the last week every time, and the rest (a DM's possible roots
  // included) on the weekly pass, which is where a first reply to a stored root that had none yet is found. A history walk and
  // the weekly sweep read only stored threads whose root is older than their window: a page already returns in-window roots, and
  // a top-level message in a DM is not a thread. They read the whole eligible set, most recently active first, across bounded
  // `threads` pages so the walk converges without dropping a thread.
  const coldAt = Number(strings(state.cold)[0] ?? 0);
  const coldDue = now - coldAt >= WEEK_DAYS * DAY;
  if (first) {
    const cold = coldAt ? tsAt(coldAt - OVERLAP_MS) : tsAt(now - WEEK_DAYS * DAY);
    const stored = await known();
    if (walk === "history" || week) {
      const older = [...stored].filter(([ts, t]) => t.replied && Number(ts) < Number(historyOldest) && !named.has(ts));
      older.sort((a, b) => Number(b[1].last) - Number(a[1].last));
      for (const [ts] of older) named.set(ts, oldest);
    } else {
      // A thread that has replies and moved this week is read every poll; one with none yet or gone quiet, on the weekly pass: the
      // live feed and a history root's own reply count find a first reply sooner.
      for (const [ts, { last, replied }] of stored) {
        if (named.has(ts)) continue;
        if (replied && Number(last) * 1000 > now - WEEK_DAYS * DAY) named.set(ts, oldest);
        else if (coldDue) named.set(ts, cold);
      }
    }
  }
  const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
  const out: Record<string, Json> = { type: [type], reader: [reader], [key("newest")]: [String(newest)], [key("readFrom")]: [readFrom], [key("owned")]: [...owned], ...filesState(), [key("pending")]: [], [key("after")]: [], [key("reply")]: [] };
  // What the page has seen so far, read after its threads (they add to it): the weekly pass tombstones the rest.
  const progress = (): Record<string, Json> => ({ ...filesState(), ...(week ? { [key("seen")]: [...seen], [key("threads")]: [...threads] } : {}) });
  const todo = [...named];
  // A paused thread resumes only on the `threads` page; a restarted outer page starts its threads fresh, never reusing a
  // reply cursor the vendor may have refused.
  const reply = resume ? state[key("reply")] : undefined;
  const replyPhase = isObj(reply) ? str(reply.phase) : undefined;
  const priorReply: ThreadProgress | undefined = isObj(reply) && typeof reply.ts === "string" && typeof reply.fromTs === "string" && (replyPhase === "scan" || replyPhase === "emit")
    ? { ts: reply.ts, fromTs: reply.fromTs, phase: replyPhase, cursor: str(reply.cursor) ?? "", mine: reply.mine === true, ownerFirst: typeof reply.ownerFirst === "number" ? reply.ownerFirst : null, offset: typeof reply.offset === "number" ? reply.offset : 0 }
    : undefined;
  let checked = 0;
  for (let i = 0; i < todo.length; i++) {
    const [ts, fromTs] = todo[i] ?? ["", oldest];
    const stop = await readThread(ts, fromTs, priorReply?.ts === ts && priorReply.fromTs === fromTs ? priorReply : undefined);
    checked++;
    if (!stop) {
      // A thread checked costs the page as much as one it emitted: even a page of zero-row checks yields the rest.
      if (items.length + checked >= READ_ITEMS && i + 1 < todo.length) {
        return { items, done: false as const, cursor: THREADS, state: { set: { ...out, ...progress(), [key("pending")]: todo.slice(i + 1).map(([t, f]) => `${t}@${f}`), [key("after")]: [more ?? ""] } }, newest };
      }
      continue;
    }
    // What was read is committed; this thread's progress and the rest of the threads wait for the next page.
    const p = stop.progress;
    return {
      items, done: false as const, cursor: THREADS,
      ...(stop.retryAfterMs === undefined ? {} : { retryAfterMs: stop.retryAfterMs }), ...(stop.yieldMs === undefined ? {} : { yieldMs: Math.max(1, stop.yieldMs) }),
      state: { set: { ...out, ...progress(), [key("pending")]: todo.slice(i).map(([t, f]) => `${t}@${f}`), [key("after")]: [more ?? ""], [key("reply")]: { ts: p.ts, fromTs: p.fromTs, phase: p.phase, cursor: p.cursor, mine: p.mine, ownerFirst: p.ownerFirst, offset: p.offset } } }, newest,
    };
  }

  if (more) return { items, done: false as const, cursor: more, state: { set: { ...out, ...progress() } }, newest, retryAfterMs: undefined };
  // Only a live weekly pass sweeps: a recovery walk's read is bounded by its window and never saw what came after it.
  if (week && walk === "live" && !eventOnly) {
    const stored = await env.read("week_messages", [team.team, channel, tsAt(now - WEEK_DAYS * DAY), readFrom]);
    for (const row of stored) {
      const ts = String(row.ts);
      const parent = typeof row.thread_ts === "string" ? row.thread_ts : undefined;
      if (seen.has(ts) || (parent !== undefined && parent !== ts && !threads.has(parent))) continue;
      const gone = eventOf({ event: { type: "message", subtype: "message_deleted", channel, deleted_ts: ts }, team_id: team.team }, owner, undefined)?.event;
      // The deletion is news when it is seen, whatever the message's own time (a baseline message deleted unseen still tells its work).
      items.push({ at: iso(now), table: "message", row: tombstone(team, channel, ts, type), tombstone: true, ...(gone ? { events: [gone] } : {}), requiredBy: ["intake"] });
    }
  }
  // Kept by the live walks too, not only the daily directory, so an existing install learns it within the hour.
  if (walk === "live" && !week) items.push(ownerRow(iso(now), me));
  if (!week && dm?.target && !eventOnly) items.push(botDmRow(iso(now), team.team, channel));
  // A readable pass ends the accessibility gap, so a later one records a new range.
  const del = [...KEYS.map((k) => key(k)), "inaccessible"];
  // When this live poll began (`polled` is the scope's, never a walk's, so it is never deleted); the weekly read of the older threads.
  const set: Record<string, Json> = { type: [type], reader: [reader], ...filesState(), ...(walk === "live" && !week ? { polled: [readFrom], ...(coldDue ? { cold: [String(now)] } : {}) } : {}) };
  return { items, done: true as const, cursor: undefined, state: { del, set }, newest, retryAfterMs: undefined };
}

const PIN_PAGE_SIZE = 200;
// Slack's numbered paging: the page a listing is on, how many pages it has when Slack reported them (null when Slack sent
// only a cursor), and the page size.
type Paging = { page: number; pages: number | null; count: number };
function pagingOf(v: unknown): Paging | undefined {
  if (!isObj(v)) return undefined;
  const page = Number(v.page);
  if (!Number.isFinite(page)) return undefined;
  const pages = v.pages === undefined || v.pages === null ? null : Number(v.pages);
  if (pages !== null && !Number.isFinite(pages)) return undefined;
  const count = Number(v.count ?? v.per_page);
  return { page, pages, count: Number.isFinite(count) && count > 0 ? count : PIN_PAGE_SIZE };
}

// The owner's pins as the vendor lists them now (`reactions.list`, the sign-in's own), diffed against the pins held in the scope's
// state: each observed transition is one event keyed by itself, so an add and a removal inside one read net to nothing. The first
// listing announces only pins on messages newer than the account's activation (the kernel's news rule on the message's time), later
// ones everything new. The live feed updates the same state, so a pin seen live is not announced again by the next listing.
async function pinsPage(env: Env, me: Me, from: From, state: State) {
  const team = me.team;
  const now = env.now();
  const { owner } = await who(env, me);
  // A live listing and a recovery walk of this scope each keep their own progress.
  const walk = from.until === undefined ? "live" : "history";
  const key = (k: string) => `${walk}.${k}`;
  // Slack pages this listing by cursor or by number; the page token says which (`c:<cursor>`, `p:<number>`).
  const at = from.page?.slice(2) ?? "";
  // A listing with no page token starts a fresh observation set: a kernel restart clears a refused page to re-read from page
  // 1, and the abandoned listing's pins, read time and paging belong to it, not to the replacement.
  const resumed = from.page !== undefined;
  const saved = resumed ? pagingOf(state[key("paging")]) : undefined;
  const list = (cursor?: string, page?: { page: number; count: number }) =>
    env.api("reactions.list", { full: "true", ...(cursor !== undefined ? { limit: String(PIN_PAGE_SIZE), cursor } : page ? { count: String(page.count), page: String(page.page) } : { limit: String(PIN_PAGE_SIZE) }) });
  // The numbered page this request represents, when the listing is known to page by number.
  let requestedPage: number | undefined;
  let r: Obj;
  if (from.page?.startsWith("c:")) {
    try {
      r = await list(at);
    } catch (err) {
      // A refused cursor page continues the same listing by number: every listing starts at a numbered page 1, so the next
      // numbered page is known even when Slack answered only a cursor (no paging block).
      if (!(err instanceof SlackError && err.code === "invalid_cursor" && saved)) throw err;
      requestedPage = saved.page + 1;
      r = await list(undefined, { page: requestedPage, count: saved.count });
    }
  } else if (from.page?.startsWith("p:")) {
    requestedPage = Number(at);
    r = await list(undefined, { page: requestedPage, count: saved?.count ?? PIN_PAGE_SIZE });
  } else {
    // Start every listing by number, so Slack reports numbered paging and a refused cursor can fall back to the next page.
    requestedPage = 1;
    r = await list(undefined, { page: 1, count: PIN_PAGE_SIZE });
  }
  // A listing that is not whole proves nothing: a pin missing from it is not a pin removed.
  if (!Array.isArray(r.items)) throw new SlackError("reactions.list", "no_items");
  // Continuing a listing keeps what its earlier pages found; a fresh listing starts empty (see `del` on completion).
  const found = new Set(resumed ? strings(state[key("found")]) : []);
  for (const x of objs(r.items)) {
    const m = isObj(x.message) ? x.message : {};
    const mine = objs(m.reactions).some((e) => e.name === TASK_EMOJI && strings(e.users).includes(me.user));
    if (x.type === "message" && mine && str(x.channel) && str(m.ts)) found.add(`${String(x.channel)}:${String(m.ts)}`);
  }
  const next = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
  const slackPaging = pagingOf(r.paging);
  // The numbered page this answer represents, kept so a later refused cursor may continue by number.
  const paging = slackPaging ?? (requestedPage !== undefined
    ? { page: requestedPage, pages: saved?.pages ?? null, count: saved?.count ?? PIN_PAGE_SIZE }
    : saved ? { ...saved, page: saved.page + 1 } : undefined);
  const numberedFromSlack = slackPaging !== undefined && slackPaging.pages !== null && slackPaging.page < slackPaging.pages ? `p:${slackPaging.page + 1}` : undefined;
  const numberedFromSaved = requestedPage !== undefined && saved?.pages != null && requestedPage < saved.pages ? `p:${requestedPage + 1}` : undefined;
  const numbered = slackPaging !== undefined && slackPaging.pages !== null ? numberedFromSlack : numberedFromSaved;
  // Numbered paging wins when Slack sent one; the cursor continues only when there is no paging block.
  const more = slackPaging !== undefined && slackPaging.pages !== null ? numbered : numbered ?? (next ? `c:${next}` : undefined);
  const readAt = resumed ? Number(strings(state[key("readAt")])[0] ?? now) : now;
  if (more) return { items: [], done: false as const, cursor: more, state: { set: { [key("found")]: [...found], [key("readAt")]: [String(readAt)], ...(paging ? { [key("paging")]: paging } : {}) } } };
  const held = new Set(Object.keys(state).filter((k) => k.startsWith(PIN)).map((k) => k.slice(PIN.length)));
  const initial = state.pinsRead === undefined;
  const items: Item[] = [];
  const set: Record<string, Json> = { pinsRead: [String(readAt)] };
  const del: string[] = [key("found"), key("readAt"), key("paging")];
  // Without a verified owner nothing is announced as theirs, and nothing is recorded as seen: the next listing sees it all again.
  if (!owner) return { items, done: true as const, cursor: undefined, state: { del } };
  for (const k of found) {
    if (held.has(k)) continue;
    const [channel = "", ts = ""] = k.split(/:(.+)/);
    items.push({ at: initial ? (tsDate(ts) ?? iso(readAt)) : iso(readAt), events: [pinEvent({ channel, ts }, "reaction_added", tsAt(readAt), owner, team, "seen", await rootOf(env.read, team, channel, ts))], requiredBy: ["intake"] });
    set[PIN + k] = true;
  }
  for (const k of held) {
    if (found.has(k)) continue;
    const [channel = "", ts = ""] = k.split(/:(.+)/);
    items.push({ at: iso(readAt), events: [pinEvent({ channel, ts }, "reaction_removed", tsAt(readAt), owner, team, "seen", await rootOf(env.read, team, channel, ts))], requiredBy: ["intake"] });
    del.push(PIN + k);
  }
  return { items, done: true as const, cursor: undefined, state: { set, del } };
}

/** The thread a pinned message is in, when the warehouse holds it as a reply: a pin on a reply belongs to its thread's conversation. */
async function rootOf(read: Env["read"], team: string, channel: string, ts: string): Promise<string | undefined> {
  const root = str((await read("thread_of", [team, channel, ts]))[0]?.thread_ts);
  return root && root !== ts ? root : undefined;
}

// The workspace's people, then its conversations (names and types), then the names of channels we hold messages of but
// the owner is not in.
async function directoryPage(env: Env, me: Me, from: From): Promise<{ items: Item[]; next: string | undefined; yieldMs?: number }> {
  const items: Item[] = [];
  const { team } = me;
  const { paired, ours } = await who(env, me);
  const at = iso(env.now());
  const page = from.page ?? "u:";
  const cursor = page.slice(2);
  if (page === "u:") items.push(ownerRow(at, me));
  if (page.startsWith("u:")) {
    const r = await env.api("users.list", { limit: "200", ...(cursor ? { cursor } : {}) });
    for (const u of objs(r.members)) {
      const p = isObj(u.profile) ? u.profile : {};
      items.push({ at, table: "users", row: { team_id: team, user_id: String(u.id), handle: str(u.name) ?? null, display_name: str(p.display_name) || str(u.real_name) || null, email: str(p.email) ?? null, is_bot: Boolean(u.is_bot), tz: str(u.tz) ?? null, tz_offset: Number.isInteger(u.tz_offset) ? Number(u.tz_offset) : null, title: str(p.title) ?? null, deleted: Boolean(u.deleted) } });
    }
    const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
    return { items, next: more ? `u:${more}` : "c:" };
  }
  if (!page.startsWith("o:")) {
    const r = await env.api("users.conversations", { ...CONVERSATIONS, limit: "200", ...(cursor ? { cursor } : {}) });
    for (const c of objs(r.channels)) items.push({ at, table: "channel", row: { team_id: team, channel_id: String(c.id), name: str(c.name) ?? str(c.user) ?? null, channel_type: conversationType(c) } });
    const more = str(isObj(r.response_metadata) ? r.response_metadata.next_cursor : undefined);
    if (more) return { items, next: `c:${more}` };
  }
  const orphans = (await env.read("orphans", [team])).map((o) => String(o.channel_id)).sort();
  const after = page.startsWith("o:") ? page.slice(2) : "";
  let previous = after;
  for (const id of orphans) {
    if (id <= after) continue;
    try {
      const got = await firstReader(env, paired, ours, undefined, (rd) => conversation(env, id, rd));
      // A channel no reader of ours can describe gets a nameless row, so it isn't asked again; a transient error retries.
      const info = got?.got ?? {};
      items.push({ at, table: "channel", row: { team_id: team, channel_id: id, name: str(info.name) ?? str(info.user) ?? null, channel_type: got ? conversationType(info) : null } });
      previous = id;
    } catch (err) {
      if (err instanceof PaceYield) return { items, next: `o:${previous}`, yieldMs: Math.max(1, err.waitMs) };
      throw err;
    }
  }
  return { items, next: undefined };
}

const liveCursor = (high: string): Cursor => ({ kind: "time", high });

export async function fetchScope(env: Env, scope: string, from: From, state: State): Promise<FetchResult> {
  const nowIso = iso(env.now());
  const held: Cursor = { kind: "time", high: iso(Date.parse(from.since) + OVERLAP_MS) };
  try {
    const me = await env.identity();
    if (scope === me.team) {
      // The directory is a snapshot: a recovery walk has nothing to read back.
      if (from.until !== undefined) return { page: { items: [], done: true } };
      const d = await directoryPage(env, me, from);
      return { page: { items: d.items, done: d.next === undefined, next: d.next === undefined ? { kind: "time", high: nowIso } : { ...held, page: d.next }, ...(d.yieldMs === undefined ? {} : { yieldMs: d.yieldMs }) } };
    }
    if (scope === pinsScope(me.team)) {
      const p = await pinsPage(env, me, from, state);
      return { page: { items: p.items, done: p.done, state: p.state, next: p.done ? liveCursor(nowIso) : { ...held, page: p.cursor } } };
    }
    const week = scope.startsWith("week:");
    const channel = week ? scope.slice("week:".length) : scope;
    if (!channel) throw new Error(`slack has no scope ${scope}`);
    // The weekly sweep proves deletions against the last week's live read: a recovery walk of its range has nothing to add,
    // unless it is reading an accessibility gap that is still open, which must end unread rather than resolve it.
    if (week && from.until !== undefined) {
      if (state.inaccessible !== undefined) {
        return { page: { items: [], done: true, unread: true as const, lost: [{ from: iso(Date.parse(from.since)), to: iso(Date.parse(from.until)), why: NO_READER }] } };
      }
      return { page: { items: [], done: true } };
    }
    const p = await channelPage(env, me, channel, from, state, week);
    // Nothing was read: keep the live cursor and coverage where they were, so a conversation that becomes readable is backfilled from before the skip.
    if ("unreadable" in p) return { page: { items: [], done: true, unread: true as const } };
    // A lost range keeps the cursor and coverage too: the skipped window is read when a reader can serve it again.
    if ("lost" in p) return { page: { items: [], done: true, lost: [p.lost], unread: true as const, ...(p.state === undefined ? {} : { state: p.state }) } };
    if (!p.done) return {
      page: {
        items: p.items, done: false, next: { ...held, ...(p.cursor === undefined ? {} : { page: p.cursor }) }, state: p.state,
        ...(p.retryAfterMs === undefined ? {} : { retryAfterMs: p.retryAfterMs }), ...(p.yieldMs === undefined ? {} : { yieldMs: p.yieldMs }),
      },
    };
    const high = week ? nowIso : iso(Math.max(Date.parse(held.high), p.newest * 1000));
    return { page: { items: p.items, done: true, ...(from.until !== undefined ? {} : { next: liveCursor(high) }), state: p.state } };
  } catch (err) {
    if (err instanceof RateLimited) return { rateLimited: { retryAfterMs: err.retryAfterMs, why: err.message } };
    if (err instanceof PaceYield) return { page: { items: [], done: false, next: { ...held, ...(from.page === undefined ? {} : { page: from.page }) }, yieldMs: Math.max(1, err.waitMs), unread: true } };
    if (err instanceof SlackError && err.code === "invalid_cursor") return { cursorInvalid: true };
    throw err;
  }
}

// --- Pushed deliveries: Socket Mode's frames and the signed HTTP route's bodies, one mapping ---

export type Push = {
  // The team the bot is installed in; a payload for any other is not this instance's.
  home(): Promise<string | undefined>;
  // The source account whose sign-in belongs to a Slack team, if one is signed in.
  account(team: string): Promise<string | undefined>;
  // The Slack user the account is signed in as (the one it verified with Slack), if it is.
  signedIn(account: string): Promise<string | undefined>;
  // The paired owner's user id and command DM, when paired, the bot's own user id and the agents' apps.
  owner(): Promise<Paired>;
  // The Web API as a reader of ours (the account's sign-in, the bot, an agent's app): how a DM's bot is learned.
  ask(account: string): (reader: Reader, method: string, params: Record<string, string>) => Promise<Obj>;
  // The source's own read SQL (the workspace's known bots).
  read: Env["read"];
  openAsk: Env["openAsk"];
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
  const paired = await push.owner();
  const owner = verifiedOwner({ team, home, paired: paired.user, signedIn: await push.signedIn(account) });
  const nothing = { account, scope: "-", items: [] };
  const ev = isObj(body.event) ? body.event : {};
  // Only what this app's bot was sent: a user-token envelope of the same app is the instance's stream, never this agent's. And
  // never a pairing code, which is a credential.
  if (!objs(body.authorizations).some((a) => a.is_bot === true && a.user_id === app.bot_user) || carriesCode(ev)) return nothing;
  const entry = `${APP_ENTRY}${app.app_id}`;
  const receiver = { to: app.agent, entry };
  const proven = { ...paired, apps: [...(paired.apps ?? []).filter((a) => a.agent !== app.agent), { agent: app.agent, app_id: app.app_id, bot_user: app.bot_user }] };
  const channel = str(ev.channel);
  // The DM's members as every other copy of it says them (the DM is the app's bot's, whoever reads it).
    const dm = ev.channel_type === "im" && channel
      ? { ...(await conversationOf("im", push.ask(account), proven, channel, push.now())), target: receiver }
      : ev.channel_type === "mpim" && channel ? await conversationOf("mpim", push.ask(account), proven, channel, push.now()) : undefined;
  const route = routeFor(push.read, team, proven, dm);
  await route.observe?.(mentionText(ev));
  const e = eventOf(body, owner, route)?.event;
  // A colleague's unaddressed reply under an open ask is kept too: the usefulness gate re-reads the thread for it.
  const thread = str(ev.thread_ts);
  if (e && !e.to_agent && channel && thread && thread !== str(ev.ts) && (await push.openAsk(team, channel, thread))) return { account, scope: channel, items: [{ at: tsDate(ev.ts) ?? iso(push.now()), events: [e], requiredBy: ["intake"] }] };
  if (!e?.to_agent || e.entry !== entry) return nothing;
  // An app's DM is event-only (no warehouse row), so its scope state is the durable proof that the conversation was served.
  return { account, scope: str(ev.channel) ?? "-", items: [{ at: tsDate(ev.ts) ?? iso(push.now()), events: [e], requiredBy: ["intake"] }], state: { set: { served: true } } };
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
// holds, so no reader looks them up one call at a time. What the directory does not hold yet is left out. The addressing
// facts the mapping could not decide alone (the owner earlier in the thread, the owner active in the conversation) are read here.
async function withContext(read: Env["read"], team: string, m: Mapped | null, channel: string | undefined, ts: string | undefined, owner: string | undefined): Promise<Mapped | null> {
  const e = m?.event;
  if (!m || !e || !e.author || e.kind.startsWith("reaction_") || !e.text || !channel) return m;
  const first = async (name: string, params: unknown[], column: string): Promise<string | undefined> => str((await read(name, [team, ...params]))[0]?.[column]) || undefined;
  const hit = async (name: string, params: unknown[]): Promise<boolean> => (await read(name, [team, ...params])).length > 0;
  const author = e.author_name ?? (await first("user_name", [e.author], "name"));
  const place = await first("channel_name", [channel], "name");
  const root = e.thread && e.thread !== ts ? await first("message_text", [channel, e.thread], "text") : undefined;
  const data: Record<string, Json> = { ...e.data, ...(place ? { resource_name: `#${place.slice(0, 80)}` } : {}), ...(root ? { thread_root: root.slice(0, ROOT_CHARS) } : {}) };
  const a = e.addressing;
  const facts = a && owner && ts && e.author !== owner
    ? {
        ...a,
        // Only a thread whose first message the warehouse holds is known from its start: elsewhere a miss stays unknown.
        ...(a.owner_in_thread === null && e.thread && e.thread !== ts && root !== undefined ? { owner_in_thread: await hit("owner_in_thread", [channel, e.thread, owner, ts]) } : {}),
        owner_active_recent: await hit("owner_recent", [channel, owner, ts]),
      }
    : a;
  return { ...m, event: { ...e, ...(author ? { author_name: author.slice(0, 200) } : {}), ...(Object.keys(data).length ? { data } : {}), ...(facts ? { addressing: facts } : {}) } };
}

export async function webhook(push: Push, envelope: { type: string; payload: unknown }): Promise<WebhookResult> {
  if (envelope.type === APP_EVENTS) return appWebhook(push, envelope.payload);
  const p = isObj(envelope.payload) ? envelope.payload : {};
  const [team, home] = [teamOf(envelope.type, p), await push.home()];
  if (!team || team !== home) return { reject: "foreign_installation" };
  // The runner binds a delivery to a source account (the sign-in's name); the team is Slack's identity for it.
  const account = (await push.account(team)) ?? fail(`slack: team ${team} has no signed-in account to take its events`);
  const paired = await push.owner();
  const owner = verifiedOwner({ team, home, paired: paired.user, signedIn: await push.signedIn(account) });
  const at = iso(push.now());
  const mine = (user: string | undefined) => user !== undefined && user === paired.user;
  const nothing = { account, scope: "-", items: [] };

  if (envelope.type === "events_api") {
    const ev = isObj(p.event) ? p.event : {};
    const channel = str(ev.channel) ?? str(isObj(ev.item) ? ev.item.channel : undefined) ?? "-";
    const type = str(ev.channel_type);
    // What a DM is with, learned for every copy of its messages (only a one-to-one DM can be with a bot).
    const dm = channel === "-" ? undefined : type === "im" || type === "mpim" ? await conversationOf(type, push.ask(account), paired, channel, push.now()) : conversationKind(type) === "channel" ? await channelSizeOf(push.ask(account), paired, channel, push.now()) : undefined;
    // A message shaped like a pairing code is a credential: never stored or forwarded. A person's new DM to the instance's bot
    // carrying one pairs them as the owner; anywhere else it is an ordinary message.
    if (carriesCode(ev) && type !== "channel" && type !== "group" && guarded(type, dm)) {
      const user = str(ev.user);
      if (ev.type === "message" && type === "im" && dm?.target?.entry === BOT_ENTRY && !str(ev.subtype) && !str(ev.bot_id) && user && str(ev.ts)) {
        const key = `${channel}:${String(ev.ts)}`;
        await push.hold({ key, code: bodyText(ev).trim(), user, channel });
        // Only the event's commit (after the kernel's live-account check) lets the subscriber redeem the held code.
        return { account, scope: channel, items: [{ at, events: [{ connection: "slack", ns: team, resource: channel, id: `pair:${key}`, kind: "slack.pair", author: user, data: { key } }] }] };
      }
      return { ...nothing, scope: channel };
    }
    // A signed HTTP delivery is not bound to the owner's sign-in, so it cannot download Slack's private files. Defer the
    // message to the history poll, which is bound, instead of recording an omission the poll could not replace.
    const fileMsg = ev.subtype === "message_changed" && isObj(ev.message) ? ev.message : ev;
    if (channel !== "-" && objs(fileMsg.files).length && !isObj(p.media)) {
      return { account, scope: channel, items: [], defer: { scopes: [channel], from: tsDate(str(fileMsg.ts)) ?? at } };
    }
    const route = routeFor(push.read, team, paired, dm);
    await route.observe?.(mentionText(ev));
    let mapped = await withContext(push.read, team, eventOf(p, owner, route), str(ev.channel), str(ev.ts), owner);
    // A reply in a thread the warehouse knows the owner is in is needed too, whoever it names, and so is one under an ask the kernel
    // still holds open: the usefulness gate re-reads the thread for someone else's answer before an agent's reply goes out.
    const thread = str(ev.thread_ts);
    if (mapped && !mapped.needed && thread && thread !== str(ev.ts) && channel !== "-") {
      const rows = await push.read("thread_known", [team, channel, thread, owner ?? "-", Object.keys(botsOf(paired))]);
      if (rows.length || (await push.openAsk(team, channel, thread))) mapped = { ...mapped, needed: true };
    }
    // A pin is state as well as an event: the scope's held pins follow it, so the daily listing announces nothing already seen.
    if (mapped?.event.kind === "reaction_added" || mapped?.event.kind === "reaction_removed" || mapped?.event.kind === "reaction") {
      const target = isObj(mapped.event.data?.target) ? mapped.event.data.target : {};
      const root = await rootOf(push.read, team, String(target.channel), String(target.ts));
      if (root) mapped = { ...mapped, event: { ...mapped.event, thread: root } };
      const k = `${PIN}${String(target.channel)}:${String(target.ts)}`;
      return { account, scope: pinsScope(team), items: [{ at: reactionAt(ev) ?? at, events: [mapped.event], requiredBy: ["intake"] }], ...(mapped.event.kind === "reaction" ? {} : { state: mapped.event.kind === "reaction_added" ? { set: { [k]: true } } : { del: [k] } }) };
    }
    const w = eventWrite(p, { team, domain: "" }, guarded(type, dm));
    const e = mapped?.event;
    const needed = mapped?.needed ?? (type === "im" || type === "mpim");
    const requiredBy = needed ? ["intake"] : [];
    // An agent app's own DMs stay out of the warehouse, whichever credential brought them.
    const eventOnly = dm?.target?.entry.startsWith(APP_ENTRY) === true;
    if (!w || eventOnly) return { account, scope: channel, items: e ? [{ at: reactionAt(ev) ?? at, events: [e], requiredBy }] : [], ...(eventOnly && e ? { state: { set: { served: true } } } : {}) };
    // Without the workspace address the permalink is Slack's bare form, which resolves for the signed-in owner. A live
    // edit or deletion is news at its own time, not at the edited or deleted message's original timestamp.
    const when = w.tombstone ? at : (str(w.row.edited_at) ?? tsDate(String(w.row.ts)) ?? at);
    return { account, scope: channel, items: [{ at: when, table: "message", row: w.row, ...(w.tombstone ? { tombstone: true as const } : {}), ...(e ? { events: [e] } : {}), requiredBy: w.tombstone ? ["intake"] : requiredBy }, ...(dm?.target && !w.tombstone ? [botDmRow(at, team, channel)] : [])] };
  }

  const trigger = str(p.trigger_id);
  const url = str(p.response_url);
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
    const e: SourceEvent = { connection: "slack", ns: team, resource: channel, id: `action:${trigger}`, kind: "slack.action", ...(user ? { author: user } : {}), from_owner: mine(user), data };
    return { account, scope: channel, items: [{ at, events: [e] }] };
  }
  return nothing;
}

const reactionAt = (ev: Obj): string | undefined => (str(ev.type)?.startsWith("reaction_") ? (tsDate(ev.event_ts) ?? undefined) : undefined);

// Routing's settle run asks whether the summoned conversation is one that can be read: the conversation key is
// `slack|<team>|<resource>|<thread>[|<entry>]`. A conversation that came to the instance's bot is checked with the bot's
// token, the identity that received it; any other with the owner's sign-in. It is excluded when Slack won't describe it.
export async function summonCheck(env: Env, conversation: string): Promise<"ok" | "excluded"> {
  const [, , resource = conversation, , entry] = conversation.split("|");
  const channel = resource.slice(resource.lastIndexOf(":") + 1);
  try {
    await callAs(env, entry === BOT_ENTRY ? BOT : entry?.startsWith(APP_ENTRY) ? entry : USER)("conversations.info", { channel });
    return "ok";
  } catch (err) {
    if (err instanceof SlackError && /channel_not_found|not_in_channel|access_denied/.test(err.code)) return "excluded";
    throw err;
  }
}
