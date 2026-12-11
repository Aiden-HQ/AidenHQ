// A filters-only `hasmy::<emoji>:` search, answered from Slack's `reactions.list` instead of the search tool (the
// connection's `tools.answer`, asked before Slack's MCP). Slack's search has no term clause to pair a reaction modifier
// with, so a filters-only reaction search is empty and uncursored however it is spelled (`hasmy::pushpin:` alone, hoisted
// into `query`, or with `has:reaction`). `reactions.list` with the sign-in's own user token is exactly the set
// `hasmy::<emoji>:` names: this plans that call, reads one page per tool call (Slack's `next_cursor` continues it) and answers in the search tool's result shape. Anything
// it can't answer is a refusal that says the set is unknown, never an empty successful page. The kernel's sweep runs it once
// per connected workspace.
import { isMap, type HostApi } from "@aidenhq/core-sdk";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (isMap(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const SEARCH_TOOLS = new Set(["slack_search_public", "slack_search_public_and_private"]);

// One answer is one `reactions.list` page, small enough that an agent reads all of it (its tool results are cut at 16,000
// characters) and so always sees `next_cursor`.
const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 20;
// A message's text as serialized (JSON escapes count), so the page's size is bounded whatever the text holds.
const TEXT_MAX = 240;
// Errors meaning the sign-in itself is refused, not the read. `missing_scope` is not one: the sign-in works but lacks a permission.
const AUTH_ERROR = /invalid_auth|not_authed|token_expired|token_revoked|account_inactive/;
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

interface ReactionMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  permalink?: string;
}

/** What to do with a search call: `pass` sends it to Slack; `mine` answers it from `reactions.list`; `unsupported` is a filters-only reaction search this path can't compute (refused). */
type ReactionPlan =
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

export type ScanResult =
  | { ok: true; messages: ReactionMessage[]; nextCursor: string | null }
  | { ok: false; detail: string; error?: string; needed?: unknown; method?: string };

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
  let shown = text;
  while (shown !== undefined && JSON.stringify(shown).length > TEXT_MAX) shown = `${shown.slice(0, Math.floor(Math.min(shown.length - 1, TEXT_MAX) * 0.8))} [cut]`;
  return { channel, ts, ...(thread_ts !== undefined ? { thread_ts } : {}), ...(shown !== undefined ? { text: shown } : {}), ...(user !== undefined ? { user } : {}), ...(permalink !== undefined ? { permalink } : {}) };
};

type Got = { ok: true; json: Obj; headers: Record<string, string> } | { ok: false; detail: string; error?: string; needed?: unknown; method: string };

/** One Web API read. A rate limit, an unreachable Slack or a refusal is a failed read: the caller says the set is unknown and the agent asks again. */
async function getJson(slack: SlackGet, method: string, params: Record<string, string>): Promise<Got> {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  let res: Awaited<ReturnType<SlackGet>>;
  try {
    res = await slack(String(url));
  } catch (err) {
    return { ok: false, detail: `${method} couldn't be reached (${String(err instanceof Error ? err.message : err).slice(0, 200)})`, method };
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

/** One page of the signed-in user's reactions (`reactions.list`, resumed by Slack's own cursor), filtered to one emoji and to what the search tool itself may show. `nextCursor` is Slack's: null only when the set is complete. A failed read is never an empty page: `ok: false`, so the caller says the set is unknown. */
export async function scanMyReactions(plan: { emoji: string; publicOnly?: boolean; noBots?: boolean; scopes?: Set<string>; limit?: number; cursor?: string }, signIn: { slack: SlackGet; userId: string }): Promise<ScanResult> {
  const r = await getJson(signIn.slack, "reactions.list", { full: "true", limit: String(Math.min(plan.limit ?? DEFAULT_LIMIT, MAX_LIMIT)), ...(plan.cursor ? { cursor: plan.cursor } : {}) });
  if (!r.ok) return r;
  if (!Array.isArray(r.json.items)) return { ok: false, detail: "reactions.list answered without an item list" };
  const seen = new Set<string>();
  const messages: ReactionMessage[] = [];
  const visibility = new Map<string, boolean>();
  /** Whether this search may show the channel: `slack_search_public` shows public channels only; `slack_search_public_and_private` a kind only when the sign-in granted its search scope, so a reaction read never returns what the tool itself may not. A channel Slack can't describe fails the read, unless its `missing_scope` answer names the kind. */
  const visible = async (channel: string): Promise<boolean | { detail: string; error?: string; needed?: unknown; method?: string }> => {
    const known = visibility.get(channel);
    if (known !== undefined) return known;
    const info = await getJson(signIn.slack, "conversations.info", { channel });
    // A channel that is gone or that this sign-in can't see is not shown. Any other failure means we can't tell whether it is in scope: the set is unknown, never silently short.
    if (!info.ok && UNREACHABLE.test(info.detail)) return visibility.set(channel, false), false;
    const kind = info.ok ? channelKind(obj(info.json.channel)) : info.error === "missing_scope" ? kindFromNeeded(info.needed) : undefined;
    const failure = { detail: info.ok ? `Slack didn't say what kind of conversation ${channel} is` : info.detail, method: "conversations.info", ...(!info.ok && info.error ? { error: info.error } : {}), ...(!info.ok && info.needed !== undefined ? { needed: info.needed } : {}) };
    if (!kind) return failure;
    const granted = plan.scopes === undefined || plan.scopes.has(SEARCH_SCOPE[kind]);
    const shown = (plan.publicOnly ? kind === "public" : true) && granted;
    // A kind inferred from a missing permission is only used to exclude (a channel that needed a non-public scope can't be public), never to include: the permission names what the call needed, not what the channel is.
    if (!info.ok && shown) return failure;
    visibility.set(channel, shown);
    return shown;
  };
  for (const x of r.json.items) {
    const message = isMap(x) ? messageOf(x, plan.emoji, signIn.userId, plan.noBots === true) : undefined;
    if (!message) continue;
    // Slack lists a message once per reaction on it.
    const key = `${message.channel}:${message.ts}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (plan.publicOnly || plan.scopes) {
      const show = await visible(message.channel);
      if (typeof show !== "boolean") return { ok: false, ...show, detail: `couldn't tell what ${message.channel} is (${show.detail})` };
      if (!show) continue;
    }
    messages.push(message);
  }
  const nextCursor = strOf(obj(r.json.response_metadata).next_cursor) || null;
  // Only Slack's cursor continues this read: a numbered page with more behind it would end the set short, so it is a failure.
  const paging = obj(r.json.paging);
  if (!nextCursor && Number(paging.pages) > Number(paging.page)) return { ok: false, detail: "reactions.list answered numbered pages, which this search can't continue", method: "reactions.list" };
  return { ok: true, messages, nextCursor };
}

/** The search tool's result shape: `next_cursor: null` only when the set is complete. */
type ReactionAnswer = { result: { messages: ReactionMessage[]; next_cursor: string | null } } | { refuse: string };

const unknownSet = (detail: string): ReactionAnswer => ({ refuse: `The reaction set is unknown: ${detail}.` });

/** Serves a planned reaction search as the bound sign-in: its user id and granted scopes from `auth.test` (Slack names a user token's scopes in `x-oauth-scopes`), then one page of the scan. */
export async function serveReactionSearch(plan: Exclude<ReactionPlan, { kind: "pass" }>, slack: SlackGet): Promise<ReactionAnswer> {
  if (plan.kind === "unsupported") return unknownSet(plan.reason);
  const me = await getJson(slack, "auth.test", {});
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
  const scan = await scanMyReactions({ ...plan, scopes }, { slack, userId });
  if (scan.ok) return { result: { messages: scan.messages, next_cursor: scan.nextCursor } };
  if (scan.error === "missing_scope") {
    const scope = (Array.isArray(scan.needed) ? scan.needed.filter((s) => typeof s === "string").join(",") : text(scan.needed)) || "reactions:read";
    // Name the call Slack refused the permission for: a channel lookup that lacks a scope is not reactions.list.
    const method = scan.method ?? "reactions.list";
    const what = method === "reactions.list" ? "reactions.list can't be read" : `Slack couldn't check a conversation's visibility (${method})`;
    return unknownSet(`the Slack sign-in is missing the ${scope} permission, so ${what} (reconnect Slack in Settings → Connections and allow it)`);
  }
  if (AUTH_ERROR.test(scan.detail)) return unknownSet(`Slack refused the sign-in (${scan.detail}); reconnect Slack in Settings → Connections`);
  return unknownSet(scan.detail);
}

/** `hook:answer` on the `slack` connection's searches: a filters-only reaction search is this module's; anything else goes to Slack. */
export async function answerReactionSearch(input: unknown, ctx: HostApi): Promise<ReactionAnswer | undefined> {
  const i = isMap(input) ? input : {};
  if (i.connection !== "slack" || typeof i.tool !== "string") return undefined;
  const plan = planReactionSearch(i.tool, isMap(i.args) ? i.args : {});
  if (plan.kind === "pass") return undefined;
  return serveReactionSearch(plan, (url) => ctx.http.fetch({ url, method: "GET", credential: true }));
}
