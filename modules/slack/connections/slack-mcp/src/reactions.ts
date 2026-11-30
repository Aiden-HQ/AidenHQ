// A filters-only `hasmy::<emoji>:` search, answered from Slack's `reactions.list` instead of the search tool. Slack's search has no term clause to pair a reaction modifier with, so a filters-only reaction search is empty and uncursored however it is spelled (`hasmy::pushpin:` alone, hoisted into `query`, or with `has:reaction`). `reactions.list` with the sign-in's own user token is exactly the set `hasmy::<emoji>:` names: this module plans that call, scans every page and answers in the search tool's result shape. Anything it can't answer is an explicit error that says the set is unknown, never an empty successful page.
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { CallToolRequestSchema, JSONRPCRequestSchema, SUPPORTED_PROTOCOL_VERSIONS, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { needsOwner, signedIn } from "@aidenhq/sdk/vendor/needs";

export const SEARCH_TOOLS = new Set(["slack_search_public", "slack_search_public_and_private"]);

const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 200;
/** The answer's own size budget: the kernel rejects an answer over 16 MiB (MAX_ANSWER), so the scan stops short and hands back a continuation. */
const ANSWER_BUDGET = 4 * 1024 * 1024;
/** A runaway guard: past this many pages the answer says which cursor continues, rather than looping forever. */
const MAX_PAGES = 200;
/** A scan that runs longer than this answers "unknown" rather than outliving the kernel's call timeout. */
const DEFAULT_DEADLINE_MS = 120_000;
const BODY_LIMIT = 8 * 1024 * 1024;
// Errors meaning the sign-in itself is refused, not the read. `missing_scope` is not one: the sign-in works but lacks a permission, which the kernel records as a partial cause, never a Slack outage.
const AUTH_ERROR = /invalid_auth|not_authed|token_expired|token_revoked|account_inactive/;
// A permission refusal can't be fixed by following a cursor: it stays a failure naming the cause (verified matches ride along), never a continuation.
const PERMISSION_ERROR = /^(missing_scope|not_allowed_token_type|invalid_auth|not_authed|token_expired|token_revoked|account_inactive)$/;
const UNREACHABLE = /channel_not_found|not_in_channel|is_archived|access_denied/;

const REACTION_FILTER = /^has(my)?::([^:\s]+):$/;
const REACTION_PREFIX = /^has(my)?::/;
const NEGATED_REACTION = /^-has(my)?::/;
const MODIFIER = /^-?(?:in|from|to|with|creator|is|has|hasmy|before|after|on|during|type|content_type):/;

// The search tool's own options: each is reproduced by this path or refused with a reason; an unknown option is refused too, so a narrowing or ordering the scan can't repeat is never silently dropped.
const KNOWN_OPTIONS = new Set(["query", "keywords", "natural_language_query", "filters", "limit", "cursor", "channel_types", "content_types", "after", "before", "sort", "response_format", "include_context"]);

export interface ReactionMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  permalink?: string;
}

/** What to do with a search call: `pass` sends it upstream; `mine` answers it from `reactions.list`; `unsupported` is a filters-only reaction search this path can't compute (answers an error). */
export type ReactionPlan =
  | { kind: "pass" }
  | { kind: "mine"; emoji: string; filter: string; publicOnly: boolean; limit?: number; cursor?: string }
  | { kind: "unsupported"; filter: string; reason: string };

export type ChannelKind = "public" | "private" | "im" | "mpim";
export const SEARCH_SCOPE: Record<ChannelKind, string> = { public: "search:read.public", private: "search:read.private", im: "search:read.im", mpim: "search:read.mpim" };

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
  return { kind: "mine", emoji: match[2]!, filter: only, publicOnly, ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}) };
}

export type StoredSignIn = { user_id?: unknown; scope?: unknown } | undefined;

export const userIdOf = (t: StoredSignIn): string | undefined => (typeof t?.user_id === "string" && t.user_id ? t.user_id : undefined);

export const scopesOf = (t: StoredSignIn): Set<string> | undefined => (typeof t?.scope === "string" ? new Set(t.scope.split(/[,\s]+/).filter(Boolean)) : undefined);

export interface ReactionSignIn {
  token: StoredSignIn;
  headers: () => Promise<Record<string, string>>;
  state: string;
}

export function channelKind(c: Record<string, any>): ChannelKind | undefined {
  if (c.is_im === true) return "im";
  if (c.is_mpim === true) return "mpim";
  if (c.is_private === true || c.is_group === true) return "private";
  if (c.is_channel === true) return "public";
  return undefined;
}

/** The kind a `missing_scope` answer names (from Slack's `needed` field): a sign-in without `im:read` can't describe a DM but can still say it is one, enough to keep it out of a public-only search. More than one kind is ambiguous: unknown. */
const KIND_SCOPE: Record<string, ChannelKind> = { "channels:read": "public", "groups:read": "private", "im:read": "im", "mpim:read": "mpim" };
export function kindFromNeeded(needed: unknown): ChannelKind | undefined {
  const scopes = (typeof needed === "string" ? needed : Array.isArray(needed) ? needed.filter((s): s is string => typeof s === "string").join(",") : "").split(/[,\s]+/).filter(Boolean);
  const kinds = new Set<ChannelKind>();
  for (const scope of scopes) {
    const kind = KIND_SCOPE[scope];
    if (kind) kinds.add(kind);
  }
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

export interface ScanOptions {
  fetchImpl?: typeof fetch;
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
type Position = { n: number; seen: string[]; from?: string; e: string; pub: boolean; u: string; s: string };
const POSITION = "aidenhq:pos:";
const encodePosition = (pos: Position): string => `${POSITION}${Buffer.from(JSON.stringify(pos)).toString("base64url")}`;
function decodePosition(value: string): Position | undefined {
  if (!value.startsWith(POSITION)) return undefined;
  try {
    const v = JSON.parse(Buffer.from(value.slice(POSITION.length), "base64url").toString("utf8")) as Record<string, unknown>;
    if (!v || typeof v !== "object") return undefined;
    const n = Number(v.n);
    if (!Number.isInteger(n) || n <= 0) return undefined;
    const seen = Array.isArray(v.seen) ? v.seen.filter((k): k is string => typeof k === "string" && k.length > 0 && k.length < 300) : [];
    const from = typeof v.from === "string" && v.from ? v.from : undefined;
    const e = typeof v.e === "string" ? v.e : undefined;
    const pub = v.pub === true;
    const u = typeof v.u === "string" ? v.u : undefined;
    const s = typeof v.s === "string" ? v.s : undefined;
    if (e === undefined || u === undefined || s === undefined) return undefined;
    return { n, seen, ...(from ? { from } : {}), e, pub, u, s };
  } catch {
    return undefined;
  }
}

const messageOf = (item: Record<string, any>, emoji: string, userId: string): ReactionMessage | undefined => {
  if (item?.type !== "message") return undefined;
  const m = item.message;
  if (!m || typeof m !== "object") return undefined;
  const channel = typeof item.channel === "string" ? item.channel : "";
  const ts = typeof m.ts === "string" ? m.ts : "";
  if (!channel || !ts) return undefined;
  const reaction = Array.isArray(m.reactions) ? m.reactions.find((r: any) => r?.name === emoji) : undefined;
  // A `full=true` list carries the complete user array; without the signed-in user in it the reaction isn't theirs.
  if (!reaction || !Array.isArray(reaction.users) || !reaction.users.includes(userId)) return undefined;
  return {
    channel,
    ts,
    ...(typeof m.thread_ts === "string" ? { thread_ts: m.thread_ts } : {}),
    ...(typeof m.text === "string" ? { text: m.text } : {}),
    ...(typeof m.user === "string" ? { user: m.user } : {}),
    ...(typeof m.permalink === "string" ? { permalink: m.permalink } : {}),
  };
};

/** Every page of the signed-in user's reactions, filtered to one emoji and deduplicated by channel + ts (Slack lists a message once per reaction). A failed or refused page is not a partial set: `ok: false`, so the caller says the set is unknown. `publicOnly` drops what a public-only search may not show (private channel, DM, group DM), classified via `conversations.info`; a channel it can't classify fails the scan rather than being guessed. */
export async function scanMyReactions(plan: { emoji: string; publicOnly?: boolean; scopes?: Set<string>; limit?: number; cursor?: string }, signIn: { authorization: string; userId: string }, o: ScanOptions = {}): Promise<ScanResult> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + (o.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const maxPages = o.maxPages ?? MAX_PAGES;
  const budget = o.budget ?? ANSWER_BUDGET;
  const messages: ReactionMessage[] = [];
  let bytes = 2;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const visibility = new Map<string, boolean>();
  const start = plan.cursor ?? "";
  const position = decodePosition(start);
  // A continuation names the search that issued it (emoji, channel scope, Slack account, granted search scopes): `seen` keys identify messages, not one account's or scope set's view, so reuse after any of those changes is refused rather than answered short. The scope set is sorted so its order can't change the identity.
  const granted = [...(plan.scopes ?? [])].sort().join(",");
  const scopeKey = { e: plan.emoji, pub: Boolean(plan.publicOnly), u: signIn.userId, s: granted };
  if (position && (position.e !== scopeKey.e || position.pub !== scopeKey.pub || position.u !== scopeKey.u || position.s !== scopeKey.s)) {
    return { ok: false, detail: "the cursor belongs to a different reaction search (another emoji, channel scope, Slack account or set of granted scopes); start it without a cursor" };
  }
  let cursor = position ? position.from ?? "" : start;

  const get = async (method: string, params: Record<string, string>): Promise<{ ok: true; json: Record<string, any> } | { ok: false; detail: string; error?: string; needed?: unknown; method: string }> => {
    const url = new URL(`https://slack.com/api/${method}`);
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) return { ok: false, detail: `${method} ran past the scan's deadline`, method };
      try {
        res = await fetchImpl(url, { headers: { authorization: signIn.authorization }, signal: AbortSignal.timeout(Math.min(remaining, 30_000)) });
      } catch (err) {
        return { ok: false, detail: `${method} couldn't be reached (${String((err as Error).message).slice(0, 200)})`, method };
      }
      if (res.status !== 429 || attempt >= 2) break;
      await sleep(Math.min((Number(res.headers.get("retry-after")) || 30) * 1000, Math.max(0, deadline - now())));
    }
    if (!res.ok) return { ok: false, detail: `${method} answered HTTP ${res.status}`, method };
    const json = (await res.json().catch(() => undefined)) as Record<string, any> | undefined;
    if (!json || json.ok !== true) return { ok: false, detail: `${method} refused the read (${String(json?.error ?? "no answer")})`, method, ...(json ? { error: String(json.error ?? ""), needed: json.needed } : {}) };
    return { ok: true, json };
  };

  /** Whether this search may show the channel: `slack_search_public` shows public channels only; `slack_search_public_and_private` a kind only when the sign-in granted its search scope, so a reaction read never returns what the tool itself may not. A channel Slack can't describe fails the scan, unless its `missing_scope` answer names the kind. */
  const visible = async (channel: string): Promise<boolean | { detail: string; error?: string; needed?: unknown; method?: string }> => {
    const known = visibility.get(channel);
    if (known !== undefined) return known;
    const r = await get("conversations.info", { channel });
    // A channel that is gone or that this sign-in can't see is not shown. Any other failure means we can't tell whether it is in scope: the set is unknown, never silently short.
    if (!r.ok && UNREACHABLE.test(r.detail)) return visibility.set(channel, false), false;
    const kind = r.ok ? channelKind(r.json.channel ?? {}) : r.error === "missing_scope" ? kindFromNeeded(r.needed) : undefined;
    if (!r.ok && !kind) return { detail: r.detail, method: "conversations.info", ...(r.error ? { error: r.error } : {}), ...(r.needed !== undefined ? { needed: r.needed } : {}) };
    if (!kind) return { detail: `Slack didn't say what kind of conversation ${channel} is` };
    // A kind inferred from a missing permission is only used to exclude (a channel that needed a non-public scope can't be public), never to include: the permission names what the call needed, not what the channel is.
    if (!r.ok) {
      const excluded = plan.publicOnly ? kind !== "public" : !(plan.scopes === undefined || plan.scopes.has(SEARCH_SCOPE[kind]));
      if (excluded) return visibility.set(channel, false), false;
      return { detail: r.detail, error: r.error, needed: r.needed, method: "conversations.info" };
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
  for (const k of position?.seen ?? []) seen.add(k);
  // The caller's `limit` bounds one answer; when reached the scan stops and returns a continuation resuming exactly where it stopped (mid-page included); `null` means exhausted.
  const reachedLimit = () => plan.limit !== undefined && messages.length >= plan.limit;
  // Past the limit the rest of the feed is walked only to learn whether one more match exists, so a continuation is never an empty page (which callers read as unknown).
  let full = false;
  const continuation = () => encodePosition({ n: pageSize, seen: [...seen], ...scopeKey, ...(position?.from ?? (!position && start) ? { from: position?.from ?? start } : {}) });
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
      const item = items[i] as Record<string, any>;
      const message = messageOf(item, plan.emoji, signIn.userId);
      if (!message) continue;
      const key = `${message.channel}\u0000${message.ts}`;
      if (seen.has(key)) continue;
      if (plan.publicOnly || plan.scopes) {
        const show = await visible(message.channel);
        if (typeof show !== "boolean") {
          const detail = `couldn't tell what ${message.channel} is (${show.detail})`;
          // A permission refusal reaches the owner even when matches were verified: a failure with those matches riding along.
          if (PERMISSION_ERROR.test(show.error ?? "")) return { ok: false, detail, error: show.error, needed: show.needed, method: show.method ?? "conversations.info", ...(messages.length ? { messages } : {}) };
          // Any other lookup failure after matches were verified keeps them: a continuation replays by identity and re-checks this channel; the failure is the answer only when nothing was verified.
          if (messages.length) return { ok: true, messages, nextCursor: continuation() };
          return { ok: false, detail, ...(show.error ? { error: show.error } : {}), ...(show.needed !== undefined ? { needed: show.needed } : {}), ...(show.method ? { method: show.method } : {}) };
        }
        if (!show) continue;
      }
      if (full) {
        return { ok: true, messages, nextCursor: continuation() };
      }
      // One message always goes in so an oversized message can't loop forever; the rest becomes a continuation rather than an answer the kernel would reject.
      const size = Buffer.byteLength(JSON.stringify(message), "utf8") + 1;
      if (messages.length && bytes + size > budget) {
        return { ok: true, messages, nextCursor: continuation() };
      }
      seen.add(key);
      messages.push(message);
      bytes += size;
      if (reachedLimit()) full = true;
    }
    const next = typeof json.response_metadata?.next_cursor === "string" ? json.response_metadata.next_cursor : "";
    if (next) {
      // A cursor already visited can't advance: the set is incomplete, and handing the same cursor back would loop.
      if (cursors.has(next)) return { ok: false, detail: "reactions.list returned a cursor this scan had already followed" };
      cursor = next;
      numbered = undefined;
      continue;
    }
    const pages = Number(json.paging?.pages), current = Number(json.paging?.page);
    if (Number.isFinite(pages) && pages > current) {
      if (numbered === undefined) {
        // Page 2 starts right after the items page 1 held, at the size Slack reports using (`paging.count`, else `per_page`; clamped to Slack's maximum): larger would skip the gap, smaller re-reads items.
        const used = Number(json.paging?.count ?? json.paging?.per_page);
        numberedSize = Number.isFinite(used) && used > 0 ? Math.min(MAX_LIMIT, Math.floor(used)) : pageSize;
        numbered = Number.isFinite(current) ? current + 1 : 2;
      } else numbered++;
      continue;
    }
    return { ok: true, messages, nextCursor: null };
  }
  // The cap: what was verified is real; hand it back with a continuation resuming past this page rather than discarding it for an error a retry would repeat.
  if (full && cursor) return { ok: true, messages, nextCursor: encodePosition({ n: pageSize, seen: [...seen], ...scopeKey, from: cursor }) };
  // Numbered pages have no cursor to resume from: a capped walk fails with the verified matches riding along, saying the set is unknown.
  const capped = `reactions.list's pages ran past the scan's ${maxPages}-page limit before the set ended`;
  if (full || numbered !== undefined) return { ok: false, detail: capped, ...(messages.length ? { messages } : {}) };
  return { ok: true, messages, nextCursor: cursor ? encodePosition({ n: pageSize, seen: [...seen], ...scopeKey, from: cursor }) : null };
}

/** The search tool's result shape, with the end-of-set marker the scan reads: `next_cursor: null` only when complete. */
export function reactionResult(scan: { messages: ReactionMessage[]; nextCursor: string | null }): CallToolResult {
  return signedIn({ content: [{ type: "text", text: JSON.stringify({ messages: scan.messages, next_cursor: scan.nextCursor }) }] });
}

export function reactionError(error: string, detail: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, set: "unknown", detail, ...extra }) }] };
}

const bearer = (req: IncomingMessage, token: string): boolean => {
  const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
};

/** The JSON-RPC message once its body is complete, bytes handed back to the stream for the proxy. `pass` hands the request on untouched; `invalid` is a body the proxy would itself fail to parse (it answers 500). Settles the moment a complete JSON value parses (a stream that has ended can't be replayed). */
type Peeked = { kind: "message"; message: Record<string, any> } | { kind: "pass" } | { kind: "invalid" };

function peekJson(req: IncomingMessage, limit: number): Promise<Peeked> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let ended = false;
    const settle = (out: Peeked) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      req.off("error", onClose);
      req.pause();
      // Replay only while the stream is readable: an ended stream throws ERR_STREAM_UNSHIFT_AFTER_END_EVENT asynchronously, which try/catch can't stop.
      if (!ended) {
        try {
          if (chunks.length) req.unshift(Buffer.concat(chunks));
        } catch {
          /* nothing read yet: the proxy reads the stream as it is */
        }
      } else {
        // An ended stream can't take bytes back: the proxy reads its body by async iteration (readJson), so hand it the buffered bytes instead.
        const body = Buffer.concat(chunks);
        req[Symbol.asyncIterator] = async function* () {
          if (body.length) yield body;
          return undefined;
        };
      }
      resolve(out);
    };
    const parse = (): Peeked | undefined => {
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return undefined;
      }
      return value && typeof value === "object" && !Array.isArray(value) ? { kind: "message", message: value as Record<string, any> } : { kind: "pass" };
    };
    let tail: number | undefined;
    // Only a request that declares its length can be known complete mid-stream; a chunked body is settled at `end`, where the proxy's own JSON validation sees the same bytes.
    const declared = Number(req.headers["content-length"]);
    const hasLength = Number.isFinite(declared) && declared >= 0;
    const complete = () => hasLength && size >= declared;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) return settle({ kind: "pass" });
      for (let i = chunk.length - 1; i >= 0; i--) {
        const b = chunk[i]!;
        if (b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09) {
          tail = b;
          break;
        }
      }
      if (tail !== 0x7d && tail !== 0x5d) return;
      if (!hasLength) return;
      if (!complete()) return;
      const out = parse();
      if (out) settle(out);
    };
    const onEnd = () => {
      if (settled) return;
      ended = true;
      if (!chunks.length) return settle({ kind: "pass" }); // no body: the proxy answers it as it always has
      settle(parse() ?? { kind: "invalid" });
    };
    // A client that goes away mid-body never emits `end`: settle so the route ends and its listeners are removed.
    const onClose = () => { ended = true; settle({ kind: "pass" }); };
    // No pause first: an explicitly paused stream doesn't flow when a `data` listener is added.
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("close", onClose);
    req.on("error", onClose);
  });
}

export interface InterceptOptions {
  signIn: (workspace: string | undefined) => ReactionSignIn | undefined;
  several?: () => boolean;
  /** Whether the proxy admits `name` on the endpoint the call came to (`readOnly`) for the call's workspace: the proxy's own rule, asked of that workspace's session, so a healthy workspace is never refused because another's sign-in failed. Undefined: the session couldn't say (a retry). */
  served?: (readOnly: boolean, name: string, workspace: string | undefined) => Promise<{ served: boolean; confirmed: boolean } | undefined>;
  serviceKey?: string;
  readKey?: string;
  caller: (req: IncomingMessage) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxPages?: number;
  deadlineMs?: number;
  log?: (event: Record<string, unknown>, msg: string) => void;
}

const send = (res: ServerResponse, status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const answer = (id: unknown, result: CallToolResult) => ({ jsonrpc: "2.0", id: id ?? null, result });

/** Answers one filters-only `hasmy::<emoji>:` search from `reactions.list` before the proxy sends it upstream; false hands the untouched request to the proxy. On the proxy's `routes` hook, so it repeats that hook's admission (the endpoint's bearer, `/mcp/read`'s allowlist, the kernel's caller assertion on /mcp). */
export async function interceptReactionSearch(req: IncomingMessage, res: ServerResponse, o: InterceptOptions): Promise<boolean> {
  if (req.method !== "POST") return false;
  let path: string;
  try {
    path = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    return false;
  }
  const readOnly = path === "/mcp/read";
  if (!readOnly && path !== "/mcp") return false;
  const key = readOnly ? o.readKey : o.serviceKey;
  if (!key || !bearer(req, key)) return false; // the proxy answers 404/401 itself

  const peeked = await peekJson(req, BODY_LIMIT);
  if (peeked.kind === "invalid") return (send(res, 500, { error: "bad request" }), true);
  // Only a single tools/call is intercepted. A batch goes to the proxy; the argument hook (src/slack.ts) refuses its reaction searches, so a batch can't get the empty page either.
  if (peeked.kind === "pass" || peeked.message.method !== "tools/call") return false;
  const message = peeked.message;
  // The SDK's own request schema, so this path never succeeds where the transport would refuse: anything else (a notification, a malformed message) goes to the proxy.
  if (!JSONRPCRequestSchema.safeParse(message).success) return false;
  if (!CallToolRequestSchema.safeParse(message).success) return false;
  // The transport's own media checks (406/415): this route must not answer a call the rest of the connection would refuse.
  const version = req.headers["mcp-protocol-version"];
  if (typeof version === "string" && version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return false;
  const accept = String(req.headers.accept ?? "");
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return false;
  // The media type's essence as the transport compares it: `application/mcp+json` is not `application/json` (415).
  const essence = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (essence !== "application/json") return false;
  const name = nameOf(message);
  const { workspace, ...args } = argsOf(message);
  const plan = planReactionSearch(name, args);
  if (plan.kind === "pass") return false;
  const signIn = o.signIn(typeof workspace === "string" && workspace ? workspace : undefined);

  // The proxy's own admission, in its order: the caller is the kernel's and the tool is one the proxy would serve.
  if (!readOnly) {
    try {
      await o.caller(req);
    } catch (err) {
      const reason = (err as Error).message;
      o.log?.({ tool: name, reason }, "tool call refused");
      send(res, 200, answer(message.id, reactionError("refused", `Refused: ${reason}.`)));
      return true;
    }
  }
  // reactions.list reads one workspace: with several, an answer for the primary alone would pass for "none" in the others.
  if (!workspace && o.several?.()) return (send(res, 200, answer(message.id, reactionError("workspace_required", "Several Slack workspaces are connected: a reaction search reads one, so call it once per workspace with `workspace` (a team id)."))), true);
  if (!signIn && workspace) return (send(res, 200, answer(message.id, reactionError("refused", `No connected Slack workspace is ${String(workspace)}.`))), true);
  const admission = o.served ? (await o.served(readOnly, name, typeof workspace === "string" && workspace ? workspace : undefined).catch(() => undefined)) ?? { served: false, confirmed: false } : { served: true, confirmed: true };
  if (!admission.served) {
    // Signed out, the proxy lists nothing: a sign-in to fix, not an unserved tool. An `unknown` state falls through to the retryable admission error rather than telling the owner to reconnect over a transient problem.
    const state = signIn?.state ?? "missing";
    if (state === "missing" || state === "expired" || state === "none") return (send(res, 200, answer(message.id, needsOwner({ cause: "not_connected", detail: "The reaction set is unknown: Slack isn't signed in, so reactions.list can't be read." }))), true);
    if (!admission.confirmed) {
      o.log?.({ tool: name }, "couldn't confirm tool admission");
      send(res, 200, answer(message.id, reactionError("admission_unknown", `The reaction set is unknown: the Slack connection couldn't confirm that ${name} is available right now; retry shortly.`)));
      return true;
    }
    const detail = readOnly ? `Tool ${name} is not a read: the read endpoint serves reads only.` : `The reaction set is unknown: Slack doesn't offer ${name} right now.`;
    o.log?.({ tool: name }, "refused a tool the proxy would not serve");
    send(res, 200, answer(message.id, reactionError("refused", detail)));
    return true;
  }

  if (!signIn) return (send(res, 200, answer(message.id, needsOwner({ cause: "not_connected", detail: "The reaction set is unknown: Slack isn't signed in, so reactions.list can't be read." }))), true);
  send(res, 200, answer(message.id, await serveReaction(name, plan, signIn, o)));
  return true;
}

const nameOf = (m: Record<string, any>): string => (typeof m.params?.name === "string" ? m.params.name : "");
const argsOf = (m: Record<string, any>): Record<string, unknown> => (m.params?.arguments && typeof m.params.arguments === "object" && !Array.isArray(m.params.arguments) ? (m.params.arguments as Record<string, unknown>) : {});

async function serveReaction(name: string, plan: Exclude<ReactionPlan, { kind: "pass" }>, signIn: ReactionSignIn, o: InterceptOptions): Promise<CallToolResult> {
  if (plan.kind === "unsupported") {
    o.log?.({ tool: name, filter: plan.filter }, "refused a reaction search reactions.list cannot compute");
    return reactionError("unsupported_reaction_filter", `The reaction set is unknown: ${plan.reason}.`, { filter: plan.filter });
  }
  // Only the owner can fix a sign-in: the same needs_owner answer every other call gives, so the kernel routes it.
  const need = (detail: string): CallToolResult => needsOwner({ cause: "not_connected", detail });
  const userId = userIdOf(signIn.token);
  if (!userId) return need("The reaction set is unknown: Slack's sign-in has no stored user id, so reactions.list can't be read.");
  let authorization: string | undefined;
  try {
    authorization = (await signIn.headers()).authorization;
  } catch (err) {
    // The proxy's own rule: only an expired sign-in is the owner's; a vendor hiccup on refresh stays a plain error.
    const detail = `The reaction set is unknown: Slack's sign-in couldn't be read (${String((err as Error).message).slice(0, 200)}).`;
    return signIn.state === "expired" ? need(detail) : reactionError("reactions_list_failed", detail, { filter: plan.filter });
  }
  if (!authorization) return need("The reaction set is unknown: Slack's sign-in has no user token.");
  // The tool's own scope split: a public-only search shows public channels (needs search:read.public); the all-channels one only the kinds the sign-in granted a search scope for. Without the stored scopes there is no honest answer.
  const scopes = scopesOf(signIn.token);
  if (!scopes) return reactionError("scopes_unknown", "The reaction set is unknown: the sign-in's granted scopes couldn't be read (Reconnect on the board).", { filter: plan.filter });
  if (plan.publicOnly && !scopes.has(SEARCH_SCOPE.public)) {
    return reactionError("scope", "The reaction set is unknown: the sign-in has no search:read.public scope, so public search isn't granted (Reconnect on the board and allow it).", { filter: plan.filter });
  }
  // With none of those scopes granted every match would be dropped: a missing permission, not a completed search with no matches.
  if (!plan.publicOnly && !Object.values(SEARCH_SCOPE).some((s) => scopes.has(s))) {
    return reactionError("scope", "The reaction set is unknown: the sign-in has no search scope for any conversation kind (public, private, im, mpim), so the all-channels search isn't granted (Reconnect on the board and allow one).", { filter: plan.filter });
  }
  const scan = await scanMyReactions({ ...plan, scopes }, { authorization, userId }, { fetchImpl: o.fetchImpl, sleep: o.sleep, maxPages: o.maxPages, deadlineMs: o.deadlineMs });
  if (!scan.ok) {
    o.log?.({ tool: name, filter: plan.filter, detail: scan.detail }, "reactions.list could not compute the set");
    // A missing permission is not an outage: a `scope` need the kernel records as a partial cause, naming the scope Slack needed.
    if (scan.error === "missing_scope") {
      const scope = (Array.isArray(scan.needed) ? scan.needed.filter((s) => typeof s === "string").join(",") : text(scan.needed)) || "reactions:read";
      // Name the call Slack refused the permission for: a channel lookup that lacks a scope is not reactions.list.
      const method = scan.method ?? "reactions.list";
      const what = method === "reactions.list" ? "reactions.list can't be read" : `Slack couldn't check a conversation's visibility (${method})`;
      return needsOwner({ cause: "scope", scope, detail: `The reaction set is unknown: the Slack sign-in is missing the ${scope} permission, so ${what} (Reconnect on the board and allow it).` });
    }
    if (AUTH_ERROR.test(scan.detail)) return need(`The reaction set is unknown: Slack refused the sign-in (${scan.detail}).`);
    // Matches verified before the failure ride along; the error still says the set is unknown (no `next_cursor`).
    const partial = scan.messages?.length ? { messages: scan.messages } : {};
    return reactionError("reactions_list_failed", `The reaction set is unknown: ${scan.detail}.`, { filter: plan.filter, ...partial });
  }
  o.log?.({ tool: name, filter: plan.filter, messages: scan.messages.length, complete: scan.nextCursor === null }, "answered a reaction search from reactions.list");
  return reactionResult(scan);
}
