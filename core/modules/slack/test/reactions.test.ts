import { expect, test } from "bun:test";
import { planReactionSearch, scanMyReactions, serveReactionSearch, type SlackGet } from "../src/reactions.ts";

// `hasmy::` reaction search, answered from the sign-in's own `reactions.list`.
const ME = "U0OWNER01";
const ALL_SEARCH = "search:read.public,search:read.private,search:read.im,search:read.mpim,reactions:read";

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers, body: JSON.stringify(v) });
/** A reactions.list answer body. */
const page = (items: unknown[], next?: string) => ({ ok: true, items, response_metadata: { next_cursor: next ?? "" } });
/** One `reactions.list` item: a message carrying `emoji`, reacted to by `users`. */
const item = (channel: string, ts: string, emoji = "pushpin", users = [ME], extra: Record<string, unknown> = {}) => ({
  type: "message",
  channel,
  message: { ts, text: `text ${ts}`, user: "U0OTHER1", reactions: [{ name: emoji, count: users.length, users }], ...extra },
});

/** A fake Slack keyed by the cursor it was asked for ("start" for none): what a real resumable feed does. */
function fakeSlackByCursor(pages: Record<string, unknown>) {
  const calls: string[] = [];
  const slack: SlackGet = async (url) => {
    const u = new URL(url);
    calls.push(url);
    const p = u.searchParams.get("page");
    const key = u.searchParams.get("cursor") ?? (p === "1" || p === null ? "start" : `page:${p}`);
    return json(pages[key] ?? { ok: false, error: `unexpected_page_${key}` });
  };
  return { slack, calls };
}

/** A Slack whose conversations.info answers from `info` and reactions.list with `items`. */
const describing = (info: (channel: string | null) => ReturnType<typeof json>, items: unknown[]): SlackGet => async (url) => {
  const u = new URL(url);
  if (u.pathname.endsWith("/conversations.info")) return info(u.searchParams.get("channel"));
  return json(page(items));
};

// What the planner takes as the owner's own reaction set (`mine`), leaves to Slack's search (`pass`) or refuses to guess (`unsupported`).
test("a filters-only hasmy:: search is ours; a term, another tool or any modifier we can't compute is passed on or refused, never answered short", () => {
  const rows: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["slack_search_public_and_private", { filters: "hasmy::pushpin:", limit: 40 }, { kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: false, limit: 20 }],
    ["slack_search_public", { filters: "  hasmy::eyes:  " }, { kind: "mine", emoji: "eyes", filter: "hasmy::eyes:", publicOnly: true }],
    ["slack_search_public", { keywords: [], natural_language_query: "", filters: "hasmy::pushpin:" }, { kind: "mine", emoji: "pushpin" }],
    ["slack_search_public_and_private", { query: "hasmy::pushpin:" }, { kind: "mine", emoji: "pushpin" }],
    ["slack_search_public", { filters: "hasmy::+1:" }, { kind: "mine", emoji: "+1" }],
    ["slack_search_public", { filters: ["hasmy::pushpin:"] }, { kind: "mine", emoji: "pushpin" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", content_types: "messages" }, { kind: "mine" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", include_bots: true, max_context_length: 200, context_channel_id: "C1", include_context: false }, { kind: "mine" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", include_bots: false }, { kind: "mine", noBots: true }],
    ["slack_search_public", { query: "deploy rollback" }, { kind: "pass" }],
    ["slack_search_public", { keywords: ["<@U1>"], filters: "hasmy::pushpin:" }, { kind: "pass" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", natural_language_query: "things I said" }, { kind: "pass" }],
    ["slack_search_public", { filters: "in:<#C1> after:2026-11-08" }, { kind: "pass" }],
    ["slack_search_public", { query: "deploy hasmy::pushpin:" }, { kind: "pass" }],
    ["slack_read_thread", { channel_id: "C1", ts: "1.2", filters: "hasmy::pushpin:" }, { kind: "pass" }],
    ["slack_search_public", { filters: "has::pushpin:" }, { kind: "unsupported", filter: "has::pushpin:" }],
    ["slack_search_public", { filters: "hasmy::pushpin: in:<#C1>" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin: hasmy::eyes:" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::push pin:" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: ["hasmy::pushpin:", "in:<#C1>"] }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", after: "2026-11-01" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", before: 1761955200 }, { kind: "unsupported" }],
    ["slack_search_public", { query: "hasmy::pushpin: -in:<#C1>" }, { kind: "unsupported" }],
    ["slack_search_public", { query: "in:<#C1> hasmy::pushpin:" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin: -hasmy::eyes:" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", content_types: "files" }, { kind: "unsupported" }],
    ["slack_search_public_and_private", { filters: "hasmy::pushpin:", channel_types: "im,mpim" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", sort: "timestamp" }, { kind: "unsupported" }],
    ["slack_search_public", { filters: "hasmy::pushpin:", something_new: 1 }, { kind: "unsupported" }],
  ];
  for (const [tool, args, want] of rows) expect(planReactionSearch(tool, args), `${tool} ${JSON.stringify(args)}`).toMatchObject(want);
  expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:" })).not.toHaveProperty("noBots");
  expect(planReactionSearch("slack_search_public", { query: "deploy rollback" })).toEqual({ kind: "pass" });
});

test("a scan keeps only the signed-in user's own reactions", async () => {
  // Other emoji, other users, a duplicate and a non-message are dropped; bots only when asked to leave them out.
  const items = [
    item("C1", "1.1"),
    item("C1", "1.1"),
    item("C1", "1.1", "eyes"),
    item("C2", "2.2", "pushpin", ["U0SOMEONE"]),
    item("C2", "2.2", "pushpin", ["U0SOMEONE", ME]),
    { type: "file", file: { id: "F1" } },
    item("C3", "3.3", "pushpin", [ME], { bot_id: "B1" }),
  ];
  const scan = (o: Record<string, unknown>, s: SlackGet) => scanMyReactions({ emoji: "pushpin", ...o }, { slack: s, userId: ME });
  const ts = (r: Awaited<ReturnType<typeof scan>>) => (r.ok ? r.messages.map((m) => m.ts) : r.detail);
  const { slack } = fakeSlackByCursor({ start: page(items) });
  expect(ts(await scan({}, slack))).toEqual(["1.1", "2.2", "3.3"]);
  expect(ts(await scan({ noBots: true }, slack))).toEqual(["1.1", "2.2"]);
});

test("follows next_cursor to the last page and reports the set complete", async () => {
  const { slack, calls } = fakeSlackByCursor({ start: page([item("C1", "1.1"), item("C1", "1.2")], "second"), second: page([item("C1", "1.3")]) });
  const first = await scanMyReactions({ emoji: "pushpin", limit: 2 }, { slack, userId: ME });
  if (!first.ok) throw new Error(first.detail);
  expect(first.messages.map((m) => m.ts)).toEqual(["1.1", "1.2"]);
  expect(first.nextCursor).toBe("second");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("limit=2");
  const last = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: first.nextCursor! }, { slack, userId: ME });
  expect(last).toEqual({ ok: true, messages: [expect.objectContaining({ ts: "1.3" })], nextCursor: null });
  expect(calls[1]).toContain("cursor=second");
  // A page of only other people's reactions is not the end: Slack's cursor says so.
  const sparse = fakeSlackByCursor({ start: page([item("C2", "2.2", "pushpin", ["U0SOMEONE"])], "more") });
  expect(await scanMyReactions({ emoji: "pushpin" }, { slack: sparse.slack, userId: ME })).toEqual({ ok: true, messages: [], nextCursor: "more" });
  // A long message is cut so a page always fits an agent's read.
  const long = fakeSlackByCursor({ start: page([item("C1", "1.1", "pushpin", [ME], { text: "x".repeat(5000) })]) });
  const cut = await scanMyReactions({ emoji: "pushpin" }, { slack: long.slack, userId: ME });
  expect(cut.ok && cut.messages[0]?.text?.length).toBeLessThan(300);
  // Escapes count: a message of quotes is cut by its serialized size.
  const quotes = fakeSlackByCursor({ start: page([item("C1", "1.1", "pushpin", [ME], { text: '"'.repeat(1000) })]) });
  const escaped = await scanMyReactions({ emoji: "pushpin" }, { slack: quotes.slack, userId: ME });
  expect(escaped.ok && JSON.stringify(escaped.messages[0]?.text).length).toBeLessThan(300);
  // Numbered pages can't be continued: a failure, never a set that ends short.
  const numbered = fakeSlackByCursor({ start: { ...page([item("C1", "1.1")]), paging: { page: 1, pages: 3 } } });
  expect(await scanMyReactions({ emoji: "pushpin" }, { slack: numbered.slack, userId: ME })).toMatchObject({ ok: false });
});

test("what a scan may show follows the sign-in's scopes, and it refuses with the set unknown, never an empty page", async () => {
  const kinds: Record<string, Record<string, unknown>> = { C1: { is_channel: true }, D1: { is_im: true }, G1: { is_private: true } };
  const slack = describing((c) => (c && kinds[c] ? json({ ok: true, channel: { id: c, ...kinds[c] } }) : json({ ok: false, error: "channel_not_found" })), [item("C1", "1.1"), item("D1", "2.2"), item("G1", "3.3")]);
  const as = { slack, userId: ME };
  const channels = async (o: Record<string, unknown>, scopes: string[]) => {
    const r = await scanMyReactions({ emoji: "pushpin", scopes: new Set(scopes), ...o }, as);
    return r.ok ? r.messages.map((m) => m.channel) : r.detail;
  };
  expect(await channels({ publicOnly: true }, ALL_SEARCH.split(","))).toEqual(["C1"]);
  expect(await channels({}, ["search:read.public"])).toEqual(["C1"]);
  expect(await channels({}, ["search:read.public", "search:read.private", "search:read.im"])).toEqual(["C1", "D1", "G1"]);
  // A channel Slack won't describe is not shown; a missing metadata scope or a failing Slack leaves the set unknown, not short.
  const scoped = { publicOnly: true, scopes: new Set(["search:read.public"]) };
  expect(await scanMyReactions({ emoji: "pushpin", ...scoped }, { slack: describing(() => json({ ok: false, error: "channel_not_found" }), [item("C9", "9.9")]), userId: ME })).toMatchObject({ ok: true, messages: [] });
  expect(await scanMyReactions({ emoji: "pushpin", ...scoped }, { slack: describing(() => json({ ok: false, error: "missing_scope" }), [item("C1", "1.1")]), userId: ME })).toMatchObject({ ok: false });
  expect(await scanMyReactions({ emoji: "pushpin", ...scoped }, { slack: describing(() => ({ status: 503, headers: {}, body: "down" }), [item("C1", "1.1")]), userId: ME })).toMatchObject({ ok: false });
  // A DM Slack can't describe for want of the im scope is never guessed in: the permission is named.
  const noIm = describing((c) => (c === "D1" ? json({ ok: false, error: "missing_scope", needed: "im:read" }) : json({ ok: true, channel: { id: c, is_channel: true } })), [item("C1", "1.1"), item("D1", "2.2")]);
  expect(await scanMyReactions({ emoji: "pushpin", ...scoped }, { slack: noIm, userId: ME })).toMatchObject({ ok: true, messages: [{ channel: "C1" }] });
  expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public", "search:read.im"]) }, { slack: noIm, userId: ME })).toMatchObject({ ok: false, error: "missing_scope", needed: "im:read" });

  const signedIn = (scopes: string | undefined, rest: SlackGet): SlackGet => async (url) => {
    if (new URL(url).pathname.endsWith("/auth.test")) return json({ ok: true, user_id: ME, team_id: "T1" }, 200, scopes === undefined ? {} : { "x-oauth-scopes": scopes });
    return rest(url);
  };
  const plan = { kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: true } as const;
  const ok = signedIn(ALL_SEARCH, describing((c) => json({ ok: true, channel: { id: c, is_channel: true } }), [item("C1", "1.1"), item("C2", "2.2", "pushpin", ["U0SOMEONE"])]));
  expect(await serveReactionSearch(plan, ok)).toEqual({ result: { messages: [{ channel: "C1", ts: "1.1", text: "text 1.1", user: "U0OTHER1" }], next_cursor: null } });
  const pass = describing(() => json({ ok: true, channel: { is_channel: true } }), []);
  expect(await serveReactionSearch({ kind: "unsupported", filter: "has::x:", reason: "has::x: is anyone's reaction" }, pass)).toEqual({ refuse: "The reaction set is unknown: has::x: is anyone's reaction." });
  expect(await serveReactionSearch(plan, signedIn(undefined, pass))).toMatchObject({ refuse: expect.stringContaining("which scopes") });
  expect(await serveReactionSearch(plan, signedIn("reactions:read", pass))).toMatchObject({ refuse: expect.stringContaining("search:read.public") });
  expect(await serveReactionSearch(plan, async () => json({ ok: false, error: "token_revoked" }))).toMatchObject({ refuse: expect.stringContaining("reconnect Slack") });
  expect(await serveReactionSearch(plan, signedIn(ALL_SEARCH, async () => json({ ok: false, error: "missing_scope", needed: "reactions:read" })))).toMatchObject({ refuse: expect.stringContaining("missing the reactions:read permission") });
  expect(await serveReactionSearch(plan, signedIn(ALL_SEARCH, async () => ({ status: 500, headers: {}, body: "" })))).toMatchObject({ refuse: expect.stringContaining("HTTP 500") });
});
