// A filters-only `hasmy::<emoji>:` search, answered from Slack's `reactions.list` instead of the search tool (the
// connection's `tools.answer`, asked before Slack's MCP). Slack's search has no term clause to pair a reaction modifier
// with, so a filters-only reaction search is empty and uncursored however it is spelled (`hasmy::pushpin:` alone, hoisted
// into `query`, or with `has:reaction`). `reactions.list` with the sign-in's own user token is exactly the set
// `hasmy::<emoji>:` names: this plans that call, scans every page and answers in the search tool's result shape. Anything
// it can't answer is a refusal that says the set is unknown, never an empty successful page. Ported from legacy
// slack-mcp's reactions.ts; the kernel's sweep runs it once per connected workspace.
import { createHash } from "node:crypto";
import { isMap, type HostApi } from "@aidenhq/core-sdk";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (isMap(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const SEARCH_TOOLS = new Set(["slack_search_public", "slack_search_public_and_private"]);

const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 200;
/** The answer's own size budget, under what an agent reads of one tool result (16,000 characters), so `next_cursor` is never cut off: the scan stops short and hands back a continuation. */
const ANSWER_BUDGET = 12_000;
/** A runaway guard: past this many pages the answer says which cursor continues, rather than looping forever. */
const MAX_PAGES = 200;
const DEFAULT_DEADLINE_MS = 120_000;
// Errors meaning the sign-in itself is refused, not the read. `missing_scope` is not one: the sign-in works but lacks a permission.
const AUTH_ERROR = /invalid_auth|not_authed|token_expired|token_revoked|account_inactive/;
// A permission refusal can't be fixed by following a cursor: it stays a failure naming the cause (verified matches ride along), never a continuation.
const PERMISSION_ERROR = /^(missing_scope|not_allowed_token_type|invalid_auth|not_authed|token_expired|token_revoked|account_inactive)$/;
const UNREACHABLE = /channel_not_found|not_in_channel|is_archived|access_denied/;

const REACTION_FILTER = /^has(my)?::([^:\s]+):$/;
const REACTION_PREFIX = /^has(my)?::/;
const NEGATED_REACTION = /^-has(my)?::/;
const MODIFIER = /^-?(?:in|from|to|with|creator|is|has|hasmy|before|after|on|during|type|content_type):/;

// The search tool's own options: each is reproduced by this path, harmless to it (a boost, a context length, a bot
// switch, honoured, a direction with no `sort`), or refused with a reason; an unknown option is refused too, so a narrowing or
// ordering the scan can't repeat is never silently dropped.
const KNOWN_OPTIONS = new Set([
  "query", "keywords", "natural_language_query", "filters", "limit", "cursor", "channel_types", "content_types", "after", "before", "sort", "sort_dir",
  "response_format", "include_context", "context_channel_id", "max_context_length", "include_bots", "only_my_channels",
]);

export interface ReactionMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  permalink?: string;
}

/** What to do with a search call: `pass` sends it to Slack; `mine` answers it from `reactions.list`; `unsupported` is a filters-only reaction search this path can't compute (refused). */
export type ReactionPlan =
  | { kind: "pass" }
  | { kind: "mine"; emoji: string; filter: string; publicOnly: boolean; noBots?: true; limit?: number; cursor?: string }
  | { kind: "unsupported"; filter: string; reason: string };

type ChannelKind = "public" | "private" | "im" | "mpim";
const SEARCH_SCOPE: Record<ChannelKind, string> = { public: "search:read.public", private: "search:read.private", im: "search:read.im", mpim: "search:read.mpim" };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const boundText = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? String(v) : text(v));
const filterText = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").join(" ") : "").trim();

/** The plan for one search call. Only a call with no term clause and exactly one `hasmy::<emoji>:` filter (nothing else) is answerable from `reactions.list`; every other filters-only reaction search names the filter it can't compute, so the caller learns the set is unknown instead of reading an empty page as "none". */
export function planReactionSearch(name: string, args: Record<string, unknown>): ReactionPlan {
  if (!SEARCH_TOOLS.has(name)) return { kind: "pass" };
  const publicOnly = name === "slack_search_public";
  const keywords = Array.isArray(args.keywords) ? args.keywords.filter((k): k is string => typeof k === "string" && Boolean(k.trim())) : [];
  if (keywords.length || text(args.natural_language_query)) return { kind: "pass" };

  // A modifier may be in `query` rather than `filters`: still a filters-only search when every token is a modifier.
  const query = text(args.query);
  const filters = filterText(args.filters);
  let source = filters;
  if (query) {
    const tokens = query.split(/\s+/).filter(Boolean);
    if (!tokens.every((t) => MODIFIER.test(t))) return { kind: "pass" }; // a term clause: the search tool's job
    // Two modifier sets can't be reconciled into one scope; a reaction filter on either side (positive or negated) makes it a scope this path can't compute.
    const reactionish = (t: string) => REACTION_PREFIX.test(t) || NEGATED_REACTION.test(t);
    if (filters && (tokens.some(reactionish) || filters.split(/\s+/).some(reactionish))) {
      return { kind: "unsupported", filter: `${query} ${filters}`, reason: `a modifier-only query combined with filters:${filters} is ambiguous` };
    }
    if (filters) return { kind: "pass" }; // modifiers on both sides and no reaction among them: the search tool's
    source = query;
  }
  if (!source) return { kind: "pass" };

  const tokens = source.split(/\s+/).filter(Boolean);
  // An exclusion can't be turned into the set reactions.list lists, and upstream it matches nothing: say so.
  const negated = tokens.filter((t) => NEGATED_REACTION.test(t));
  if (negated.length) return { kind: "unsupported", filter: negated.join(" "), reason: `${negated.join(" ")} is an excluded reaction, which reactions.list can't subtract from the set` };
  const reactions = tokens.filter((t) => REACTION_PREFIX.test(t));
  if (!reactions.length) return { kind: "pass" };
  if (reactions.length > 1) return { kind: "unsupported", filter: reactions.join(" "), reason: "more than one reaction filter cannot be answered as one set" };
  const only = reactions[0]!;
  const match = REACTION_FILTER.exec(only);
  if (!match) return { kind: "unsupported", filter: only, reason: `${only} isn't a plain hasmy::<emoji>: filter` };
  if (!match[1]) return { kind: "unsupported", filter: only, reason: `${only} is anyone's reaction; reactions.list lists only the signed-in user's reactions` };
  const extra = tokens.filter((t) => t !== only);
  if (extra.length) return { kind: "unsupported", filter: source, reason: `${only} combined with ${extra.join(" ")} is a scoped search, not a filters-only reaction set` };
  // A bound outside the filter text would narrow the set in a way reactions.list can't repeat: answer it, don't widen it.
  const bounds = ["after", "before"].filter((k) => boundText(args[k]));
  if (bounds.length) return { kind: "unsupported", filter: only, reason: `${only} with ${bounds.map((k) => `${k}:${boundText(args[k])}`).join(" ")} is a date-scoped search` };
  // A channel-type scope (im,mpim,public,private) narrows the set in a way this path can't reproduce: answer it.
  const channelTypes = filterText(args.channel_types);
  if (channelTypes) return { kind: "unsupported", filter: only, reason: `${only} with channel_types:${channelTypes} is a channel-type-scoped search` };
  if (args.only_my_channels === true || text(args.only_my_channels) === "true") return { kind: "unsupported", filter: only, reason: `${only} with only_my_channels is a membership-scoped search` };
  // reactions.list's message items are messages; a search that also asks for files would come back short.
  const types = filterText(args.content_types);
  if (types && types.split(",").map((t) => t.trim()).some((t) => t && t !== "messages")) return { kind: "unsupported", filter: only, reason: `${only} with content_types:${types} also asks for non-message content` };
  // Ordering and response shape are the search tool's and reactions.list's feed order is its own: an option that would reorder or reshape the answer is refused, not ignored.
  if (text(args.sort)) return { kind: "unsupported", filter: only, reason: `${only} with sort:${text(args.sort)} asks for an order reactions.list doesn't return` };
  if (text(args.response_format) && text(args.response_format) !== "detailed") return { kind: "unsupported", filter: only, reason: `${only} with response_format:${text(args.response_format)} asks for a shape this path doesn't return` };
  if (args.include_context === true || text(args.include_context) === "true") return { kind: "unsupported", filter: only, reason: `${only} with include_context asks for surrounding messages this path doesn't return` };
  const unknown = Object.keys(args).filter((k) => !KNOWN_OPTIONS.has(k) && args[k] !== undefined && args[k] !== null && args[k] !== "");
  if (unknown.length) return { kind: "unsupported", filter: only, reason: `${only} with ${unknown.join(", ")} asks for an option this path doesn't reproduce` };

  const n = Number(args.limit);
  const limit = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_LIMIT) : undefined;
  const cursor = text(args.cursor) || undefined;
  // Slack's own switch, said outright: a message a bot posted is left out.
  const noBots = args.include_bots === false || text(args.include_bots) === "false";
  return { kind: "mine", emoji: match[2]!, filter: only, publicOnly, ...(noBots ? { noBots: true as const } : {}), ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}) };
}

function channelKind(c: Obj): ChannelKind | undefined {
  if (c.is_im === true) return "im";
  if (c.is_mpim === true) return "mpim";
  if (c.is_private === true || c.is_group === true) return "private";
  if (c.is_channel === true) return "public";
  return undefined;
}

/** The kind a `missing_scope` answer names (from Slack's `needed` field): a sign-in without `im:read` can't describe a DM but can still say it is one, enough to keep it out of a public-only search. More than one kind is ambiguous: unknown. */
const KIND_SCOPE: Record<string, ChannelKind> = { "channels:read": "public", "groups:read": "private", "im:read": "im", "mpim:read": "mpim" };
function kindFromNeeded(needed: unknown): ChannelKind | undefined {
  const scopes = (typeof needed === "string" ? needed : Array.isArray(needed) ? needed.filter((s): s is string => typeof s === "string").join(",") : "").split(/[,\s]+/).filter(Boolean);
  const kinds = new Set<ChannelKind>();
  for (const scope of scopes) {
    const kind = KIND_SCOPE[scope];
    if (kind) kinds.add(kind);
  }
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/** One Web API GET as the bound sign-in: the kernel injects the credential. A thrown error is an unreachable read. */
export type SlackGet = (url: string) => Promise<{ status: number; headers: Record<string, string>; body: string }>;

export interface ScanOptions {
  sleep?: (ms: number) => Promise<void>;
  maxPages?: number;
  deadlineMs?: number;
  now?: () => number;
  budget?: number;
}

export type ScanResult =
  | { ok: true; messages: ReactionMessage[]; nextCursor: string | null }
  // `messages` rides along only when matches were verified before the failure: the answer reports them as an incomplete set.
  | { ok: false; detail: string; error?: string; needed?: unknown; method?: string; messages?: ReactionMessage[] };

// A continuation: the caller's `limit` was reached, so the token carries the messages already returned and the upstream page size. A resume walks the feed from the start and skips those by identity: Slack's cursors and numbered pages are positional, so a reaction removed between calls shifts every later page; identity is the only stable key. A walk that began at a caller-supplied Slack cursor keeps it (`from`).
// `seen` is the returned messages' keys, back to back (each KEY_LEN characters).
type Position = { n: number; seen: string; from?: string; e: string; pub: boolean; b: boolean; u: string; t: string; s: string };
const POSITION = "aidenhq:pos:";
const KEY_LEN = 11;
const encodePosition = (pos: Position): string => `${POSITION}${Buffer.from(JSON.stringify(pos)).toString("base64url")}`;
function decodePosition(value: string): Position | undefined {
  if (!value.startsWith(POSITION)) return undefined;
  try {
    const v: unknown = JSON.parse(Buffer.from(value.slice(POSITION.length), "base64url").toString("utf8"));
    if (!isMap(v)) return undefined;
    const n = Number(v.n);
    if (!Number.isInteger(n) || n <= 0) return undefined;
    const seen = typeof v.seen === "string" && v.seen.length % KEY_LEN === 0 ? v.seen : "";
    const from = typeof v.from === "string" && v.from ? v.from : undefined;
    const e = typeof v.e === "string" ? v.e : undefined;
    const pub = v.pub === true;
    const b = v.b === true;
    const u = typeof v.u === "string" ? v.u : undefined;
    const t = typeof v.t === "string" ? v.t : undefined;
    const s = typeof v.s === "string" ? v.s : undefined;
    if (e === undefined || u === undefined || t === undefined || s === undefined) return undefined;
    return { n, seen, ...(from ? { from } : {}), e, pub, b, u, t, s };
  } catch {
    return undefined;
  }
}

const messageOf = (item: Obj, emoji: string, userId: string, noBots: boolean): ReactionMessage | undefined => {
  if (item.type !== "message" || !isMap(item.message)) return undefined;
  const m = item.message;
  if (noBots && (m.bot_id !== undefined || m.subtype === "bot_message")) return undefined;
  const channel = strOf(item.channel) ?? "";
  const ts = strOf(m.ts) ?? "";
  if (!channel || !ts) return undefined;
  const reaction = Array.isArray(m.reactions) ? m.reactions.map(obj).find((r) => r.name === emoji) : undefined;
  // A `full=true` list carries the complete user array; without the signed-in user in it the reaction isn't theirs.
  if (!reaction || !Array.isArray(reaction.users) || !reaction.users.includes(userId)) return undefined;
  const thread_ts = strOf(m.thread_ts), text = strOf(m.text), user = strOf(m.user), permalink = strOf(m.permalink);
  return { channel, ts, ...(thread_ts !== undefined ? { thread_ts } : {}), ...(text !== undefined ? { text } : {}), ...(user !== undefined ? { user } : {}), ...(permalink !== undefined ? { permalink } : {}) };
};

// A message's identity in a continuation: a short hash of channel and ts, so a long walk's cursor stays small.
const keyOf = (m: ReactionMessage): string => createHash("sha256").update(`${m.channel}\u0000${m.ts}`).digest("base64url").slice(0, KEY_LEN);

const CUT = " [cut]";
/** The message within `room` bytes serialized, its text shortened if that is what it takes; undefined when even no text won't fit. */
function fitText(m: ReactionMessage, room: number): ReactionMessage | undefined {
  const len = (x: ReactionMessage) => Buffer.byteLength(JSON.stringify(x), "utf8");
  if (len(m) <= room) return m;
  const { text: whole = "", ...rest } = m;
  if (len({ ...rest, text: CUT }) > room) return undefined;
  // Characters, not bytes: shrink until the serialized message fits.
  let keep = Math.min(whole.length, room);
  while (keep > 0 && len({ ...rest, text: whole.slice(0, keep) + CUT }) > room) keep = Math.floor(keep * 0.9);
  return { ...rest, text: whole.slice(0, keep) + CUT };
}

type Got = { ok: true; json: Obj; headers: Record<string, string> } | { ok: false; detail: string; error?: string; needed?: unknown; method: string };

/** One Web API read with legacy's retry on a rate limit (twice, within the deadline). */
async function getJson(slack: SlackGet, method: string, params: Record<string, string>, o: { deadline: number; now: () => number; sleep: (ms: number) => Promise<void> }): Promise<Got> {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  let res: Awaited<ReturnType<SlackGet>> | undefined;
  for (let attempt = 0; ; attempt++) {
    if (o.deadline - o.now() <= 0) return { ok: false, detail: `${method} ran past the scan's deadline`, method };
    try {
      res = await slack(String(url));
    } catch (err) {
      return { ok: false, detail: `${method} couldn't be reached (${String(err instanceof Error ? err.message : err).slice(0, 200)})`, method };
    }
    if (res.status !== 429 || attempt >= 2) break;
    await o.sleep(Math.min((Number(res.headers["retry-after"]) || 30) * 1000, Math.max(0, o.deadline - o.now())));
  }
  if (res.status < 200 || res.status >= 300) return { ok: false, detail: `${method} answered HTTP ${res.status}`, method };
  let json: Obj | undefined;
  try {
    const v: unknown = JSON.parse(res.body);
    json = isMap(v) ? v : undefined;
  } catch {
    json = undefined;
  }
  if (!json || json.ok !== true) return { ok: false, detail: `${method} refused the read (${String(json?.error ?? "no answer")})`, method, ...(json ? { error: String(json.error ?? ""), needed: json.needed } : {}) };
  return { ok: true, json, headers: res.headers };
}

/** Every page of the signed-in user's reactions, filtered to one emoji and deduplicated by channel + ts (Slack lists a message once per reaction). A failed or refused page is not a partial set: `ok: false`, so the caller says the set is unknown. `publicOnly` drops what a public-only search may not show (private channel, DM, group DM), classified via `conversations.info`; a channel it can't classify fails the scan rather than being guessed. */
export async function scanMyReactions(plan: { emoji: string; publicOnly?: boolean; noBots?: boolean; scopes?: Set<string>; limit?: number; cursor?: string }, signIn: { slack: SlackGet; userId: string; teamId?: string }, o: ScanOptions = {}): Promise<ScanResult> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + (o.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const maxPages = o.maxPages ?? MAX_PAGES;
  const budget = o.budget ?? ANSWER_BUDGET;
  const get = (method: string, params: Record<string, string>) => getJson(signIn.slack, method, params, { deadline, now, sleep });
  const messages: ReactionMessage[] = [];
  let bytes = 2;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const visibility = new Map<string, boolean>();
  const start = plan.cursor ?? "";
  const position = decodePosition(start);
  if (start.startsWith(POSITION) && !position) return { ok: false, detail: "the cursor is not one this reaction search can continue; start it without a cursor" };
  // A continuation names the search that issued it (emoji, channel scope, bots, Slack user and workspace, granted search scopes): `seen` keys identify messages, not one account's or scope set's view, so reuse after any of those changes is refused rather than answered short. The scope set is sorted so its order can't change the identity.
  const granted = [...(plan.scopes ?? [])].sort().join(",");
  const scopeKey = { e: plan.emoji, pub: Boolean(plan.publicOnly), b: Boolean(plan.noBots), u: signIn.userId, t: signIn.teamId ?? "", s: granted };
  if (position && (position.e !== scopeKey.e || position.pub !== scopeKey.pub || position.b !== scopeKey.b || position.u !== scopeKey.u || position.t !== scopeKey.t || position.s !== scopeKey.s)) {
    return { ok: false, detail: "the cursor belongs to a different reaction search (another emoji, channel scope, bot setting, Slack account or workspace, or set of granted scopes); start it without a cursor" };
  }
  let cursor = position ? position.from ?? "" : start;

  /** Whether this search may show the channel: `slack_search_public` shows public channels only; `slack_search_public_and_private` a kind only when the sign-in granted its search scope, so a reaction read never returns what the tool itself may not. A channel Slack can't describe fails the scan, unless its `missing_scope` answer names the kind. */
  const visible = async (channel: string): Promise<boolean | { detail: string; error?: string; needed?: unknown; method?: string }> => {
    const known = visibility.get(channel);
    if (known !== undefined) return known;
    const r = await get("conversations.info", { channel });
    // A channel that is gone or that this sign-in can't see is not shown. Any other failure means we can't tell whether it is in scope: the set is unknown, never silently short.
    if (!r.ok && UNREACHABLE.test(r.detail)) return visibility.set(channel, false), false;
    const kind = r.ok ? channelKind(obj(r.json.channel)) : r.error === "missing_scope" ? kindFromNeeded(r.needed) : undefined;
    if (!r.ok && !kind) return { detail: r.detail, method: "conversations.info", ...(r.error ? { error: r.error } : {}), ...(r.needed !== undefined ? { needed: r.needed } : {}) };
    if (!kind) return { detail: `Slack didn't say what kind of conversation ${channel} is` };
    // A kind inferred from a missing permission is only used to exclude (a channel that needed a non-public scope can't be public), never to include: the permission names what the call needed, not what the channel is.
    if (!r.ok) {
      const excluded = plan.publicOnly ? kind !== "public" : !(plan.scopes === undefined || plan.scopes.has(SEARCH_SCOPE[kind]));
      if (excluded) return visibility.set(channel, false), false;
      return { detail: r.detail, method: "conversations.info", ...(r.error ? { error: r.error } : {}), ...(r.needed !== undefined ? { needed: r.needed } : {}) };
    }
    const ok = (plan.publicOnly ? kind === "public" : true) && (plan.scopes === undefined ? true : plan.scopes.has(SEARCH_SCOPE[kind]));
    visibility.set(channel, ok);
    return ok;
  };

  // Cursor pagination is the modern shape (and has no 100-page ceiling): ask for it first with `limit` as the page size, falling back to `count`+`page` only when Slack answers numbered pages. A continuation always restarts at the first page and skips by identity, so a shifted feed can't hide a match.
  let numbered: number | undefined;
  // Numbered pages continue at the size Slack reports using (smaller only re-reads items, larger could skip the gap).
  let numberedSize = 0;
  // Upstream page size: the caller's `limit` when larger than the default, never smaller: a small limit mustn't turn one scan into hundreds of requests.
  const pageSize = position?.n ?? Math.min(MAX_LIMIT, Math.max(plan.limit ?? DEFAULT_LIMIT, DEFAULT_LIMIT));
  for (let i = 0; i < (position?.seen.length ?? 0); i += KEY_LEN) seen.add(position?.seen.slice(i, i + KEY_LEN) ?? "");
  // The caller's `limit` bounds one answer; when reached the scan stops and returns a continuation resuming exactly where it stopped (mid-page included); `null` means exhausted.
  const reachedLimit = () => plan.limit !== undefined && messages.length >= plan.limit;
  // Past the limit the rest of the feed is walked only to learn whether one more match exists, so a continuation is never an empty page (which callers read as unknown).
  let full = false;
  const continuation = () => encodePosition({ n: pageSize, seen: [...seen].join(""), ...scopeKey, ...(position?.from ?? (!position && start) ? { from: position?.from ?? start } : {}) });
  for (let page = 0; page < maxPages; page++) {
    if (cursor) cursors.add(cursor);
    // The page-size parameter follows the shape: `limit` with a cursor, `count` with a numbered page; `count` rides along on the first request so a numbered answer keeps one page boundary.
    const paging: Record<string, string> = numbered !== undefined ? { count: String(numberedSize || pageSize), page: String(numbered) } : { limit: String(pageSize), count: String(pageSize), ...(cursor ? { cursor } : {}) };
    const r = await get("reactions.list", { full: "true", ...paging });
    // A later page failing after the limit was met must not discard verified matches: they are handed back with a continuation resuming past this page. With nothing new to hand back the failure itself is the answer, never an empty page behind a cursor that keeps returning it.
    if (!r.ok) {
      if (messages.length && !PERMISSION_ERROR.test(r.error ?? "") && (full || cursor || numbered !== undefined)) return { ok: true, messages, nextCursor: continuation() };
      return messages.length ? { ...r, messages } : r;
    }
    const { json } = r;
    // A page without an item list is an answer this scan can't read: verified matches are kept with a continuation if there is a way to resume; otherwise the set is unknown.
    if (!Array.isArray(json.items)) {
      if (messages.length && (full || cursor || numbered !== undefined)) return { ok: true, messages, nextCursor: continuation() };
      return { ok: false, detail: "reactions.list answered without an item list" };
    }
    const items: unknown[] = json.items;
    for (let i = 0; i < items.length; i++) {
      const item: unknown = items[i];
      if (!isMap(item)) continue;
      const message = messageOf(item, plan.emoji, signIn.userId, plan.noBots === true);
      if (!message) continue;
      const key = keyOf(message);
      if (seen.has(key)) continue;
      if (plan.publicOnly || plan.scopes) {
        const show = await visible(message.channel);
        if (typeof show !== "boolean") {
          const detail = `couldn't tell what ${message.channel} is (${show.detail})`;
          // A permission refusal reaches the caller even when matches were verified: a failure with those matches riding along.
          if (PERMISSION_ERROR.test(show.error ?? "")) return { ok: false, detail, method: show.method ?? "conversations.info", ...(show.error ? { error: show.error } : {}), ...(show.needed !== undefined ? { needed: show.needed } : {}), ...(messages.length ? { messages } : {}) };
          // Any other lookup failure after matches were verified keeps them: a continuation replays by identity and re-checks this channel; the failure is the answer only when nothing was verified.
          if (messages.length) return { ok: true, messages, nextCursor: continuation() };
          return { ok: false, detail, ...(show.error ? { error: show.error } : {}), ...(show.needed !== undefined ? { needed: show.needed } : {}), ...(show.method ? { method: show.method } : {}) };
        }
        if (!show) continue;
      }
      if (full) return { ok: true, messages, nextCursor: continuation() };
      // The whole reply fits the budget, its continuation included (which carries every message returned so far). One message
      // always goes in so an oversized message can't loop forever; the rest becomes a continuation.
      seen.add(key);
      const after = continuation().length;
      if (messages.length && bytes + Buffer.byteLength(JSON.stringify(message), "utf8") + 1 + after > budget) {
        seen.delete(key);
        return { ok: true, messages, nextCursor: continuation() };
      }
      // A first message too long to sit beside the continuation has its text cut to fit.
      const shown = messages.length ? message : fitText(message, budget - bytes - after - 1);
      // Rare: a walk so long that its continuation alone no longer fits one answer fails loudly rather than losing its place.
      if (!shown) return { ok: false, detail: `the continuation of a walk that has returned ${seen.size - 1} messages no longer fits one answer; start without a cursor and a larger limit` };
      const size = Buffer.byteLength(JSON.stringify(shown), "utf8") + 1;
      messages.push(shown);
      bytes += size;
      if (reachedLimit()) full = true;
    }
    const next = strOf(obj(json.response_metadata).next_cursor) ?? "";
    if (next) {
      // A cursor already visited can't advance: the set is incomplete, and handing the same cursor back would loop.
      if (cursors.has(next)) return { ok: false, detail: "reactions.list returned a cursor this scan had already followed" };
      cursor = next;
      numbered = undefined;
      continue;
    }
    const answered = obj(json.paging);
    const pages = Number(answered.pages), current = Number(answered.page);
    if (Number.isFinite(pages) && pages > current) {
      if (numbered === undefined) {
        // Page 2 starts right after the items page 1 held, at the size Slack reports using (`paging.count`, else `per_page`; clamped to Slack's maximum): larger would skip the gap, smaller re-reads items.
        const used = Number(answered.count ?? answered.per_page);
        numberedSize = Number.isFinite(used) && used > 0 ? Math.min(MAX_LIMIT, Math.floor(used)) : pageSize;
        numbered = Number.isFinite(current) ? current + 1 : 2;
      } else numbered++;
      continue;
    }
    return { ok: true, messages, nextCursor: null };
  }
  // The cap: what was verified is real; hand it back with a continuation resuming past this page rather than discarding it for an error a retry would repeat.
  if (full && cursor) return { ok: true, messages, nextCursor: encodePosition({ n: pageSize, seen: [...seen].join(""), ...scopeKey, from: cursor }) };
  // Numbered pages have no cursor to resume from: a capped walk fails with the verified matches riding along, saying the set is unknown.
  const capped = `reactions.list's pages ran past the scan's ${maxPages}-page limit before the set ended`;
  if (full || numbered !== undefined) return { ok: false, detail: capped, ...(messages.length ? { messages } : {}) };
  return { ok: true, messages, nextCursor: cursor ? encodePosition({ n: pageSize, seen: [...seen].join(""), ...scopeKey, from: cursor }) : null };
}

/** The search tool's result shape: `next_cursor: null` only when the set is complete. */
export type ReactionAnswer = { result: { messages: ReactionMessage[]; next_cursor: string | null } } | { refuse: string };

const unknownSet = (detail: string, messages?: ReactionMessage[]): ReactionAnswer => ({
  // Matches verified before the failure ride along; the refusal still says the set is unknown (no `next_cursor`).
  refuse: `The reaction set is unknown: ${detail}.${messages?.length ? ` Verified before it failed (not the whole set): ${JSON.stringify(messages)}` : ""}`,
});

/** Serves a planned reaction search as the bound sign-in: its user id and granted scopes from `auth.test` (Slack names a user token's scopes in `x-oauth-scopes`), then the scan. */
export async function serveReactionSearch(plan: Exclude<ReactionPlan, { kind: "pass" }>, slack: SlackGet, o: ScanOptions = {}): Promise<ReactionAnswer> {
  if (plan.kind === "unsupported") return unknownSet(plan.reason);
  const now = o.now ?? Date.now;
  // One deadline for the sign-in's check and the scan after it.
  const deadline = now() + (o.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const me = await getJson(slack, "auth.test", {}, { deadline, now, sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))) });
  if (!me.ok) return unknownSet(AUTH_ERROR.test(me.detail) ? `Slack refused the sign-in (${me.detail}); reconnect Slack in Settings → Connections` : me.detail);
  const userId = typeof me.json.user_id === "string" && me.json.user_id ? me.json.user_id : undefined;
  if (!userId) return unknownSet("Slack's sign-in names no user, so reactions.list can't be read");
  // The tool's own scope split: a public-only search shows public channels (needs search:read.public); the all-channels one only the kinds the sign-in granted a search scope for. Without the granted scopes there is no honest answer.
  const header = me.headers["x-oauth-scopes"];
  if (typeof header !== "string") return unknownSet("Slack didn't say which scopes the sign-in has (reconnect Slack in Settings → Connections)");
  const scopes = new Set(header.split(/[,\s]+/).filter(Boolean));
  if (plan.publicOnly && !scopes.has(SEARCH_SCOPE.public)) return unknownSet("the sign-in has no search:read.public scope, so public search isn't granted (reconnect Slack in Settings → Connections and allow it)");
  // With none of those scopes granted every match would be dropped: a missing permission, not a completed search with no matches.
  if (!plan.publicOnly && !Object.values(SEARCH_SCOPE).some((s) => scopes.has(s))) return unknownSet("the sign-in has no search scope for any conversation kind (public, private, im, mpim), so the all-channels search isn't granted (reconnect Slack in Settings → Connections and allow one)");
  const teamId = typeof me.json.team_id === "string" ? me.json.team_id : "";
  const scan = await scanMyReactions({ ...plan, scopes }, { slack, userId, teamId }, { ...o, now, deadlineMs: Math.max(0, deadline - now()) });
  if (scan.ok) return { result: { messages: scan.messages, next_cursor: scan.nextCursor } };
  if (scan.error === "missing_scope") {
    const scope = (Array.isArray(scan.needed) ? scan.needed.filter((s) => typeof s === "string").join(",") : text(scan.needed)) || "reactions:read";
    // Name the call Slack refused the permission for: a channel lookup that lacks a scope is not reactions.list.
    const method = scan.method ?? "reactions.list";
    const what = method === "reactions.list" ? "reactions.list can't be read" : `Slack couldn't check a conversation's visibility (${method})`;
    return unknownSet(`the Slack sign-in is missing the ${scope} permission, so ${what} (reconnect Slack in Settings → Connections and allow it)`, scan.messages);
  }
  if (AUTH_ERROR.test(scan.detail)) return unknownSet(`Slack refused the sign-in (${scan.detail}); reconnect Slack in Settings → Connections`, scan.messages);
  return unknownSet(scan.detail, scan.messages);
}

/** `hook:answer` on the `slack` connection's searches: a filters-only reaction search is this module's; anything else goes to Slack. */
export async function answerReactionSearch(input: unknown, ctx: HostApi): Promise<ReactionAnswer | undefined> {
  const i = isMap(input) ? input : {};
  if (i.connection !== "slack" || typeof i.tool !== "string") return undefined;
  const plan = planReactionSearch(i.tool, isMap(i.args) ? i.args : {});
  if (plan.kind === "pass") return undefined;
  const slack: SlackGet = (url) => ctx.http.fetch({ url, method: "GET", credential: true });
  // Leave the kernel a moment to take the answer before the call's own deadline.
  return serveReactionSearch(plan, slack, { deadlineMs: Math.max(1_000, ctx.call.deadline() - Date.now() - 2_000) });
}
