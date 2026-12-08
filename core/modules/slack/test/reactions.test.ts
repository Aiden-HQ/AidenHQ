import { describe, expect, it } from "bun:test";
import { planReactionSearch, scanMyReactions, serveReactionSearch, type SlackGet } from "../src/reactions.ts";

// Legacy slack-mcp's reaction search cases (test/reactions.test.ts), on the module's own Web API reads.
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

/** A fake Slack: each call answers the next page, and records what was asked. */
function fakeSlack(pages: unknown[]) {
  const calls: string[] = [];
  const slack: SlackGet = async (url) => {
    calls.push(url);
    const body = pages[calls.length - 1];
    return json(body ?? { ok: false, error: "unexpected_page" });
  };
  return { slack, calls };
}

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

describe("planReactionSearch", () => {
  it("answers a filters-only hasmy:: search from reactions.list, with the caller's limit", () => {
    expect(planReactionSearch("slack_search_public_and_private", { filters: "hasmy::pushpin:", limit: 40 })).toEqual({ kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: false, limit: 40 });
    expect(planReactionSearch("slack_search_public", { filters: "  hasmy::eyes:  " })).toEqual({ kind: "mine", emoji: "eyes", filter: "hasmy::eyes:", publicOnly: true });
    // Slack's own filter-only spelling: no keywords and an empty natural-language query.
    expect(planReactionSearch("slack_search_public", { keywords: [], natural_language_query: "", filters: "hasmy::pushpin:" })).toMatchObject({ kind: "mine", emoji: "pushpin" });
  });

  it("passes every call that carries a term clause, or no reaction filter, straight through", () => {
    for (const [name, args] of [
      ["slack_search_public", { query: "deploy rollback" }],
      ["slack_search_public", { keywords: ["<@U1>"], filters: "hasmy::pushpin:" }],
      ["slack_search_public", { filters: "hasmy::pushpin:", natural_language_query: "things I said" }],
      ["slack_search_public", { filters: "in:<#C1> after:2026-11-08" }],
      ["slack_read_thread", { channel_id: "C1", ts: "1.2", filters: "hasmy::pushpin:" }],
    ] as const) {
      expect(planReactionSearch(name, args as Record<string, unknown>)).toEqual({ kind: "pass" });
    }
  });

  it("recognizes the same search when the caller puts the modifier in query, as the intake scan has", () => {
    expect(planReactionSearch("slack_search_public_and_private", { query: "hasmy::pushpin:" })).toMatchObject({ kind: "mine", emoji: "pushpin" });
    // A query with any real term in it is the search tool's, not this path's.
    expect(planReactionSearch("slack_search_public", { query: "deploy hasmy::pushpin:" })).toEqual({ kind: "pass" });
    expect(planReactionSearch("slack_search_public", { query: "in:<#C1> hasmy::pushpin:" })).toMatchObject({ kind: "unsupported" });
  });

  it("names the unsupported filter for has::, an extra modifier, or more than one reaction filter", () => {
    expect(planReactionSearch("slack_search_public", { filters: "has::pushpin:" })).toMatchObject({ kind: "unsupported", filter: "has::pushpin:" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: in:<#C1>" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin: in:<#C1>" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: hasmy::eyes:" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin: hasmy::eyes:" });
  });

  it("never answers a reaction-shaped filter it can't compute: an odd emoji name, an array filter, or a top-level date bound", () => {
    // `+1` is a real emoji name: only a token that isn't the documented shape is refused.
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::+1:" })).toMatchObject({ kind: "mine", emoji: "+1" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::push pin:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin" })).toMatchObject({ kind: "unsupported", filter: "hasmy::pushpin" });
    expect(planReactionSearch("slack_search_public", { filters: ["hasmy::pushpin:"] })).toMatchObject({ kind: "mine", emoji: "pushpin" });
    expect(planReactionSearch("slack_search_public", { filters: ["hasmy::pushpin:", "in:<#C1>"] })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", after: "2026-11-01" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", before: "2026-11-01" })).toMatchObject({ kind: "unsupported" });
    // A Unix timestamp sent as a number is a bound too; it must not be dropped and answered as the whole set.
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", after: 1761955200 })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", before: 1761955200 })).toMatchObject({ kind: "unsupported" });
    // A negated modifier in a modifier-only query has no term clause either, and an excluded reaction isn't computable.
    expect(planReactionSearch("slack_search_public", { query: "hasmy::pushpin: -in:<#C1>" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin: -hasmy::eyes:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { query: "in:<#C1>", filters: "-hasmy::eyes:" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", content_types: "files" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public_and_private", { filters: "hasmy::pushpin:", channel_types: "im,mpim" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", only_my_channels: true })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", sort: "timestamp" })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", something_new: 1 })).toMatchObject({ kind: "unsupported" });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", content_types: "messages" })).toMatchObject({ kind: "mine" });
    // Options that change neither the set nor its order are harmless here.
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", include_bots: true, max_context_length: 200, context_channel_id: "C1", include_context: false })).toMatchObject({ kind: "mine" });
  });
});

describe("scanMyReactions", () => {
  it("follows next_cursor to the last page and reports the set complete", async () => {
    const { slack, calls } = fakeSlack([page([item("C1", "1.1"), item("C2", "2.2")], "cursor-2"), page([item("C3", "3.3")], "cursor-3"), page([item("C4", "4.4")])]);
    expect(await scanMyReactions({ emoji: "pushpin" }, { slack, userId: ME })).toEqual({
      ok: true,
      messages: [
        { channel: "C1", ts: "1.1", text: "text 1.1", user: "U0OTHER1" },
        { channel: "C2", ts: "2.2", text: "text 2.2", user: "U0OTHER1" },
        { channel: "C3", ts: "3.3", text: "text 3.3", user: "U0OTHER1" },
        { channel: "C4", ts: "4.4", text: "text 4.4", user: "U0OTHER1" },
      ],
      nextCursor: null,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("full=true");
    expect(calls[0]).not.toContain("cursor=");
    expect(calls[1]).toContain("cursor=cursor-2");
    expect(calls[2]).toContain("cursor=cursor-3");
  });

  it("keeps only the signed-in user's own reactions, dropping other emoji, other users and duplicates", async () => {
    const { slack, calls } = fakeSlack([
      page(
        [
          item("C1", "1.1"),
          item("C1", "1.1"), // the same message again, one item per reaction
          item("C1", "1.1", "eyes"), // another emoji
          item("C2", "2.2", "pushpin", ["U0SOMEONE"]), // someone else's reaction
          item("C2", "2.2", "pushpin", ["U0SOMEONE", ME]), // this user is among them: kept
          { type: "file", file: { id: "F1" } }, // not a message
          { type: "message", channel: "C3", message: { ts: "3.3", reactions: [{ name: "pushpin", users: ["U0SOMEONE"] }] } },
        ],
        "next-1",
      ),
      page([item("C1", "1.1"), item("C4", "4.4")]),
    ]);
    const scan = await scanMyReactions({ emoji: "pushpin", limit: 25 }, { slack, userId: ME });
    expect(scan).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C1", ts: "1.1" }), expect.objectContaining({ channel: "C2", ts: "2.2" }), expect.objectContaining({ channel: "C4", ts: "4.4" })], nextCursor: null });
    // A small result limit never shrinks the upstream page: the fetch size stays at the default floor.
    expect(calls[0]).toContain("limit=200");
  });

  it("a public-only scan drops private channels and DMs; the all-channels one drops kinds the sign-in has no search scope for", async () => {
    const kinds: Record<string, Record<string, unknown>> = { C1: { is_channel: true }, D1: { is_im: true }, G1: { is_private: true } };
    const slack = describing((c) => (c && kinds[c] ? json({ ok: true, channel: { id: c, ...kinds[c] } }) : json({ ok: false, error: "channel_not_found" })), [item("C1", "1.1"), item("D1", "2.2"), item("G1", "3.3")]);
    const as = { slack, userId: ME };
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, as)).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // The public-only tool shows only public channels even when private scopes are granted too.
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(ALL_SEARCH.split(",")) }, as)).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // No im/mpim search scope granted: the all-channels scan drops the DM and the private channel too.
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public"]) }, as)).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public", "search:read.private", "search:read.im"]) }, as)).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }, { channel: "D1", ts: "2.2" }, { channel: "G1", ts: "3.3" }] });
    // A channel Slack won't describe is simply not shown, never a failed public search.
    const unclassified = describing(() => json({ ok: false, error: "channel_not_found" }), [item("C9", "9.9")]);
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { slack: unclassified, userId: ME })).toMatchObject({ ok: true, messages: [] });
    // A missing metadata scope means we can't tell what the channel is: the set is unknown, not silently short.
    const noScope = describing(() => json({ ok: false, error: "missing_scope" }), [item("C1", "1.1")]);
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { slack: noScope, userId: ME })).toMatchObject({ ok: false });
    // A missing_scope answer that names the kind (`needed`) still scopes the conversation: a public-only search drops the DM it
    // couldn't describe, and keeps the public channel, instead of failing the whole set.
    const noImScope = describing((c) => (c === "D1" ? json({ ok: false, error: "missing_scope", needed: "im:read" }) : json({ ok: true, channel: { id: c, is_channel: true } })), [item("C1", "1.1"), item("D1", "2.2")]);
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { slack: noImScope, userId: ME })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public"]) }, { slack: noImScope, userId: ME })).toMatchObject({ ok: true, messages: [{ channel: "C1", ts: "1.1" }] });
    // With the im scope granted it could be shown, but Slack never said what it is: the permission is reported, with the verified
    // C1 riding along, and the DM is never guessed in.
    expect(await scanMyReactions({ emoji: "pushpin", scopes: new Set(["search:read.public", "search:read.im"]) }, { slack: noImScope, userId: ME })).toMatchObject({ ok: false, error: "missing_scope", needed: "im:read", messages: [{ channel: "C1", ts: "1.1" }] });
    // A transient failure (not a scope answer) leaves the set unknown instead of silently short.
    const flaky = describing(() => ({ status: 503, headers: {}, body: "down" }), [item("C1", "1.1")]);
    expect(await scanMyReactions({ emoji: "pushpin", publicOnly: true, scopes: new Set(["search:read.public"]) }, { slack: flaky, userId: ME })).toMatchObject({ ok: false });
  });

  it("stops at the caller's limit and hands back the cursor for the next unread page, so nothing is skipped", async () => {
    const { slack, calls } = fakeSlackByCursor({
      start: page([item("C1", "1.1"), item("C2", "2.2")], "after-two"),
      "after-two": page([item("C3", "3.3"), item("C4", "4.4")], "after-four"),
      "after-four": page([item("C5", "5.5")]),
    });
    const as = { slack, userId: ME };
    const first = await scanMyReactions({ emoji: "pushpin", limit: 2 }, as);
    expect(first).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C1" }), expect.objectContaining({ channel: "C2" })], nextCursor: expect.any(String) });
    const second = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: (first as { nextCursor: string }).nextCursor }, as);
    expect(second).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C3" }), expect.objectContaining({ channel: "C4" })], nextCursor: expect.any(String) });
    // The last page is reached and the set is exhausted: only then is the cursor null.
    const third = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: (second as { nextCursor: string }).nextCursor }, as);
    expect(third).toEqual({ ok: true, messages: [expect.objectContaining({ channel: "C5" })], nextCursor: null });
    // A continuation re-walks from the start and skips by identity, so the feed is read more than once by design.
    expect(calls.filter((c) => c.includes("reactions.list")).length).toBeGreaterThan(3);
    // Another account's or another workspace's continuation is refused, never answered short.
    const cursor = (first as { nextCursor: string }).nextCursor;
    expect(await scanMyReactions({ emoji: "pushpin", limit: 2, cursor }, { slack, userId: "U0ELSE" })).toMatchObject({ ok: false });
    expect(await scanMyReactions({ emoji: "pushpin", limit: 2, cursor }, { slack, userId: ME, teamId: "T-OTHER" })).toMatchObject({ ok: false });
  });

  it("stops within the answer's budget and continues from there, so a large set is never cut off mid-answer", async () => {
    const { slack } = fakeSlackByCursor({ start: page(Array.from({ length: 8 }, (_, i) => item(`C${i}`, `${i}.1`, "pushpin", [ME], { text: "x".repeat(400) }))) });
    const first = await scanMyReactions({ emoji: "pushpin" }, { slack, userId: ME }, { budget: 1_500 });
    if (!first.ok || typeof first.nextCursor !== "string") throw new Error(`no continuation: ${JSON.stringify(first).slice(0, 200)}`);
    const got = first.messages.length;
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(8);
    const rest = await scanMyReactions({ emoji: "pushpin", cursor: first.nextCursor }, { slack, userId: ME }, { budget: 100_000 });
    if (!rest.ok) throw new Error(rest.detail);
    expect(rest.nextCursor).toBeNull();
    // A long walk: every reply, its continuation included, stays inside the budget.
    const many = fakeSlackByCursor({ start: page(Array.from({ length: 300 }, (_, i) => item(`C${i}`, `${i}.1`))) });
    let at: string | undefined;
    let total = 0;
    for (let n = 0; n < 100; n++) {
      const r = await scanMyReactions({ emoji: "pushpin", ...(at ? { cursor: at } : {}) }, { slack: many.slack, userId: ME }, { budget: 8_000 });
      if (!r.ok) throw new Error(r.detail);
      expect(JSON.stringify({ messages: r.messages, next_cursor: r.nextCursor }).length).toBeLessThan(8_100);
      // The continuation does not grow with the walk.
      expect((r.nextCursor ?? "").length).toBeLessThan(400);
      total += r.messages.length;
      if (r.nextCursor === null) break;
      at = r.nextCursor;
    }
    expect(total).toBe(300);
    // A message too long for the reply has its text cut, and the reply still fits; a cursor this search didn't issue is refused.
    const long = fakeSlackByCursor({ start: page([item("C1", "1.1", "pushpin", [ME], { text: "y".repeat(20_000) }), item("C2", "2.1")]) });
    const cut = await scanMyReactions({ emoji: "pushpin" }, { slack: long.slack, userId: ME }, { budget: 8_000 });
    if (!cut.ok) throw new Error(cut.detail);
    expect(cut.messages[0]?.text?.endsWith(" [cut]")).toBe(true);
    expect(JSON.stringify({ messages: cut.messages, next_cursor: cut.nextCursor }).length).toBeLessThan(8_100);
    expect(await scanMyReactions({ emoji: "pushpin", cursor: "aidenhq:pos:bm90LWEtY3Vyc29y" }, { slack: long.slack, userId: ME })).toMatchObject({ ok: false });
    expect((rest as { messages: unknown[] }).messages).toHaveLength(8 - got);
  });
});

describe("continuations", () => {
  it("resume right after the last message returned, even when an earlier reaction was removed meanwhile", async () => {
    const pins = ["1.1", "1.2", "1.3", "1.4"].map((ts) => item("C1", ts));
    let feed = pins;
    const slack: SlackGet = async () => json(page(feed));
    const first = await scanMyReactions({ emoji: "pushpin", limit: 2 }, { slack, userId: ME });
    if (!first.ok || !first.nextCursor) throw new Error("no continuation");
    expect(first.messages.map((m) => m.ts)).toEqual(["1.1", "1.2"]);
    // The owner un-pins 1.1: the feed shifts, and the walk still goes on at 1.3.
    feed = pins.slice(1);
    const second = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: first.nextCursor }, { slack, userId: ME });
    expect(second.ok ? second.messages.map((m) => m.ts) : second.detail).toEqual(["1.3", "1.4"]);
    // The last message returned is the one un-pinned: nothing after it is skipped.
    feed = pins;
    const again = await scanMyReactions({ emoji: "pushpin", limit: 2 }, { slack, userId: ME });
    if (!again.ok || !again.nextCursor) throw new Error("no continuation");
    feed = pins.filter((m) => m.message.ts !== "1.2");
    const after = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: again.nextCursor }, { slack, userId: ME });
    expect(after.ok ? after.messages.map((m) => m.ts) : after.detail).toEqual(["1.3", "1.4"]);
  });

  it("resumes without repeating a returned message when a pin is added above and the last one is removed", async () => {
    const pins = ["1.1", "1.2", "1.3", "1.4"].map((ts) => item("C1", ts));
    let feed = pins;
    const slack: SlackGet = async () => json(page(feed));
    const first = await scanMyReactions({ emoji: "pushpin", limit: 2 }, { slack, userId: ME });
    if (!first.ok || !first.nextCursor) throw new Error("no continuation");
    expect(first.messages.map((m) => m.ts)).toEqual(["1.1", "1.2"]);
    // The owner un-pins 1.2 and pins a newer 1.5 above: the feed is [1.5, 1.1, 1.3, 1.4], so the resume point moved both ways.
    feed = ["1.5", "1.1", "1.3", "1.4"].map((ts) => item("C1", ts));
    const second = await scanMyReactions({ emoji: "pushpin", limit: 2, cursor: first.nextCursor }, { slack, userId: ME });
    expect(second.ok ? second.messages.map((m) => m.ts) : second.detail).toEqual(["1.3", "1.4"]);
  });

  it("a Slack read still in flight at the deadline gives up, and the verified matches come back with a continuation", async () => {
    let clock = 0;
    const slack: SlackGet = async (url) => {
      if (new URL(url).searchParams.get("cursor") === "next") return new Promise(() => {});
      return json(page([item("C1", "1.1")], "next"));
    };
    const r = await scanMyReactions({ emoji: "pushpin" }, { slack, userId: ME }, { deadlineMs: 50, now: () => clock++ });
    expect(r.ok ? { n: r.messages.length, more: typeof r.nextCursor } : r.detail).toEqual({ n: 1, more: "string" });
  });
});

describe("include_bots", () => {
  it("leaves out bot messages only when the search says include_bots: false", async () => {
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:", include_bots: false })).toMatchObject({ kind: "mine", noBots: true });
    expect(planReactionSearch("slack_search_public", { filters: "hasmy::pushpin:" })).not.toHaveProperty("noBots");
    const items = [item("C1", "1.1"), item("C1", "1.2", "pushpin", [ME], { bot_id: "B1" }), item("C1", "1.3", "pushpin", [ME], { subtype: "bot_message" })];
    const { slack } = fakeSlack([page(items), page(items)]);
    const ts = (r: Awaited<ReturnType<typeof scanMyReactions>>) => (r.ok ? r.messages.map((m) => m.ts) : r.detail);
    expect(ts(await scanMyReactions({ emoji: "pushpin", noBots: true }, { slack, userId: ME }))).toEqual(["1.1"]);
    expect(ts(await scanMyReactions({ emoji: "pushpin" }, { slack, userId: ME }))).toEqual(["1.1", "1.2", "1.3"]);
  });
});

describe("serveReactionSearch", () => {
  const signedIn = (scopes: string | undefined, rest: SlackGet): SlackGet => async (url) => {
    if (new URL(url).pathname.endsWith("/auth.test")) return json({ ok: true, user_id: ME, team_id: "T1" }, 200, scopes === undefined ? {} : { "x-oauth-scopes": scopes });
    return rest(url);
  };

  it("answers in the search tool's shape, as the sign-in's own user with its granted scopes", async () => {
    const slack = signedIn(ALL_SEARCH, describing((c) => json({ ok: true, channel: { id: c, is_channel: true } }), [item("C1", "1.1"), item("C2", "2.2", "pushpin", ["U0SOMEONE"])]));
    expect(await serveReactionSearch({ kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: true }, slack)).toEqual({ result: { messages: [{ channel: "C1", ts: "1.1", text: "text 1.1", user: "U0OTHER1" }], next_cursor: null } });
  });

  it("refuses with the set unknown, never an empty page, when it can't be computed", async () => {
    const pass = describing(() => json({ ok: true, channel: { is_channel: true } }), []);
    const plan = { kind: "mine", emoji: "pushpin", filter: "hasmy::pushpin:", publicOnly: true } as const;
    expect(await serveReactionSearch({ kind: "unsupported", filter: "has::x:", reason: "has::x: is anyone's reaction" }, pass)).toEqual({ refuse: "The reaction set is unknown: has::x: is anyone's reaction." });
    // Slack names no granted scopes: no honest answer.
    expect(await serveReactionSearch(plan, signedIn(undefined, pass))).toMatchObject({ refuse: expect.stringContaining("which scopes") });
    expect(await serveReactionSearch(plan, signedIn("reactions:read", pass))).toMatchObject({ refuse: expect.stringContaining("search:read.public") });
    // A refused sign-in says to reconnect.
    const refused: SlackGet = async () => json({ ok: false, error: "token_revoked" });
    expect(await serveReactionSearch(plan, refused)).toMatchObject({ refuse: expect.stringContaining("reconnect Slack") });
    // A missing reactions:read names the permission.
    const noReactions = signedIn(ALL_SEARCH, async () => json({ ok: false, error: "missing_scope", needed: "reactions:read" }));
    expect(await serveReactionSearch(plan, noReactions)).toMatchObject({ refuse: expect.stringContaining("missing the reactions:read permission") });
    // reactions.list failing is a refusal, not an empty page.
    const down = signedIn(ALL_SEARCH, async () => ({ status: 500, headers: {}, body: "" }));
    expect(await serveReactionSearch(plan, down)).toMatchObject({ refuse: expect.stringContaining("HTTP 500") });
  });
});
