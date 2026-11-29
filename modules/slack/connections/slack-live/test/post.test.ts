// slack.post: an agent's post is a kernel record; outside the allowed channels it is the owner's; it goes out as the
// labelled AI bot (never as the owner).
import { afterEach, describe, expect, it } from "bun:test";
import { openStore } from "../src/store.js";
import { poster, slackPost } from "../src/post.js";

const sent: { url: string; body: any }[] = [];
const realFetch = globalThis.fetch;
afterEach(() => ((globalThis.fetch = realFetch), (sent.length = 0)));
function fakeSlack() {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true, ts: "1700.01", channel: "C0123ABC" }));
  }) as typeof fetch;
}
const cfg = { botToken: "xoxb", allowed: new Set(["C0123ABC"]) };
const caller = { name: "Roadmap Keeper" };

describe("slack_post", () => {
  it("posts to an allowed channel, headed with the agent's name as an AI agent, with no broadcast pings", async () => {
    fakeSlack();
    const r = await slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "Today: <!channel> 2 slips <!here>" }, caller);
    expect(r).toEqual({ ok: true, channel: "C0123ABC", ts: "1700.01" });
    expect(sent[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(sent[0]!.body).toMatchObject({ channel: "C0123ABC", text: "*Roadmap Keeper* (AI agent)\nToday: channel 2 slips here" });
  });
  it("plan: the agent from the requester; a channel outside the setting is raised to the owner; execute posts", async () => {
    fakeSlack();
    const ex = poster(openStore(":memory:"), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "C0123ABC", text: "hi", agent: "Someone Else" }, requester, task: "t" });
    expect(ok).toMatchObject({ args: { channel: "C0123ABC", text: "hi", agent: "Roadmap Keeper" } });
    expect(ok.raise).toBeUndefined();
    expect((await ex.plan({ kind: "slack.post", args: { channel: "C0999XYZ", text: "hi" }, requester, task: "t" })).raise).toMatchObject({ tier: 2 });
    expect(await ex.execute({ id: "k-0000000000000001", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" })).toMatchObject({ ok: true });
    expect(sent[0]!.body.text).toBe("*Roadmap Keeper* (AI agent)\nhi");
  });
  it("refuses a caller it can't name", async () => {
    fakeSlack();
    await expect(slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "x" }, undefined)).rejects.toThrow(/agent/);
    expect(sent).toEqual([]);
  });
});

describe("slack_post can't be tricked into a ping or a forged header", () => {
  it("nested or unusual special mentions and odd names are neutralised", async () => {
    fakeSlack();
    await slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "a <!<!here>here> b <!subteam^S1|@eng> c <!EVERYONE>" }, { name: "Bot*\n<!channel> x" });
    const text = sent[0]!.body.text as string;
    expect(text).not.toMatch(/<!/);
    expect(text.split("\n")[0]).toBe("*Bot channel x* (AI agent)");
  });
});

/** Slack routes by method: conversations.open → a DM; conversations.info → a channel's shape; chat.postMessage → the post. */
function fakeDmSlack(opts: { postError?: string; info?: { is_private?: boolean; is_group?: boolean }; openChannel?: string } = {}) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split("/api/")[1]?.split("?")[0] ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    sent.push({ url: String(url), body });
    if (method === "conversations.open") return new Response(JSON.stringify({ ok: true, channel: { id: opts.openChannel ?? "D0123DM" } }));
    if (method === "conversations.info") return new Response(JSON.stringify({ ok: true, channel: opts.info ?? {} }));
    if (opts.postError) return new Response(JSON.stringify({ ok: false, error: opts.postError }));
    return new Response(JSON.stringify({ ok: true, ts: "1700.01", channel: body.channel }));
  }) as typeof fetch;
}

describe("slack_post reaches a DM and names a missing private-channel membership", () => {
  it("normalises a D conversation id and posts to it, raising it to the owner outside the allowed set", async () => {
    fakeDmSlack();
    const ex = poster(openStore(":memory:"), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "D0123ABCD", text: "hi", thread_ts: "1700000000.000100" }, requester, task: "t" });
    expect(ok.raise).toMatchObject({ tier: 2 });
    expect(ok.args).toMatchObject({ channel: "D0123ABCD", text: "hi" });
    expect(sent).toEqual([]);
    await ex.execute({ id: "k-0000000000000002", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" });
    const post = sent.find((s) => s.url === "https://slack.com/api/chat.postMessage")!;
    expect(post.body.channel).toBe("D0123ABCD");
  });
  it("resolves a U user id through conversations.open, stores the D id, and only posts to that D id", async () => {
    fakeDmSlack({ openChannel: "D0999XYZ" });
    const ex = poster(openStore(":memory:"), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "U0123ABCD", text: "hi" }, requester, task: "t" });
    expect(ok.args).toMatchObject({ channel: "D0999XYZ" });
    expect(ok.raise).toMatchObject({ tier: 2 });
    expect(sent).toEqual([{ url: "https://slack.com/api/conversations.open", body: { users: "U0123ABCD" } }]);
    await ex.execute({ id: "k-0000000000000003", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" });
    expect(sent.map((s) => s.url)).toEqual(["https://slack.com/api/conversations.open", "https://slack.com/api/chat.postMessage"]);
    expect(sent[1]!.body.channel).toBe("D0999XYZ");
  });
  it("names the missing membership for a private channel, and keeps the old message for a public one", async () => {
    fakeDmSlack({ postError: "channel_not_found", info: { is_private: true } });
    await expect(slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow(/not a member of private channel C0123ABC; invite it/);
    fakeDmSlack({ postError: "channel_not_found", info: { is_private: false } });
    await expect(slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow("Slack refused the post: channel_not_found");
    fakeDmSlack({ postError: "not_in_channel", info: { is_private: true } });
    await expect(slackPost(openStore(":memory:"), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow(/not a member of private channel C0123ABC/);
  });
});
