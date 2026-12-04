// slack.post: an agent's post is a kernel record; outside the allowed channels it is the owner's; it goes out as the
// labelled AI bot (never as the owner).
import { afterEach, describe, expect, it } from "bun:test";
import { kv, openDb } from "@aidenhq/sdk/sqlite";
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
    const r = await slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "Today: <!channel> 2 slips <!here>" }, caller);
    expect(r).toEqual({ ok: true, channel: "C0123ABC", ts: "1700.01" });
    expect(sent[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(sent[0]!.body).toMatchObject({ channel: "C0123ABC", text: "*Roadmap Keeper* (AI agent)\nToday: channel 2 slips here" });
  });
  it("plan: the agent from the requester; a channel outside the setting is raised to the owner; execute posts", async () => {
    fakeSlack();
    const ex = poster(kv(openDb(":memory:")), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "C0123ABC", text: "hi", agent: "Someone Else" }, requester, task: "t" });
    expect(ok).toMatchObject({ args: { channel: "C0123ABC", text: "hi", agent: "Roadmap Keeper" } });
    expect(ok.raise).toBeUndefined();
    expect((await ex.plan({ kind: "slack.post", args: { channel: "C0999XYZ", text: "hi" }, requester, task: "t" })).raise).toMatchObject({ tier: 2 });
    expect(await ex.execute({ id: "k-0000000000000001", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" })).toMatchObject({ ok: true });
    expect(sent[0]!.body.text).toBe("*Roadmap Keeper* (AI agent)\nhi");
  });
  it("an app's posts are one per record: the same text under two records is two posts, a record run again posts nothing", async () => {
    fakeSlack();
    const ex = poster(kv(openDb(":memory:")), cfg);
    const plan = await ex.plan({ kind: "slack.post", args: { channel: "C0123ABC", text: "hi", by_record: true }, requester: { agent: "", key: "", name: "acme", roles: [], kind: "app" }, task: "t" });
    expect(plan.args).toMatchObject({ by_record: true, agent: "acme" });
    const run = (id: string) => ex.execute({ id, kind: "slack.post", args: plan.args, digest: "d", idempotency_key: id });
    await run("k-0000000000000001");
    await run("k-0000000000000002");
    await run("k-0000000000000001");
    expect(sent.length).toBe(2);
    // An agent's plan never asks for it, whatever its args say.
    expect((await ex.plan({ kind: "slack.post", args: { channel: "C0123ABC", text: "hi", by_record: true }, requester: { agent: "a1", key: "rk", name: "RK", roles: [], kind: "run" }, task: "t" })).args).not.toHaveProperty("by_record");
  });
  it("a post whose answer was lost (connection dropped, unreadable reply) is an unknown outcome, never a failure", async () => {
    globalThis.fetch = (async () => { throw new TypeError("socket hang up"); }) as unknown as typeof fetch;
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "x" }, caller)).rejects.toThrow(/^outcome unknown: .*socket hang up/);
    globalThis.fetch = (async () => new Response("<html>502")) as unknown as typeof fetch;
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "x" }, caller)).rejects.toThrow(/^outcome unknown:/);
    // Slack's own refusal is a failure, as before.
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, error: "msg_too_long" }))) as unknown as typeof fetch;
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "x" }, caller)).rejects.toThrow(/^Slack refused the post: msg_too_long/);
  });
  it("refuses a caller it can't name", async () => {
    fakeSlack();
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "x" }, undefined)).rejects.toThrow(/agent/);
    expect(sent).toEqual([]);
  });
});

describe("slack_post can't be tricked into a ping or a forged header", () => {
  it("nested or unusual special mentions and odd names are neutralised", async () => {
    fakeSlack();
    await slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "a <!<!here>here> b <!subteam^S1|@eng> c <!EVERYONE>" }, { name: "Bot*\n<!channel> x" });
    const text = sent[0]!.body.text as string;
    expect(text).not.toMatch(/<!/);
    expect(text.split("\n")[0]).toBe("*Bot channel x* (AI agent)");
  });
});

/** Slack routes by method: conversations.open → a DM; conversations.info → a channel's shape; chat.postMessage → the post. */
function fakeDmSlack(opts: { postError?: string; info?: { is_private?: boolean; is_group?: boolean; user?: string }; infoFails?: boolean; openChannel?: string } = {}) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split("/api/")[1]?.split("?")[0] ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    sent.push({ url: String(url), body });
    if (method === "conversations.open") return new Response(JSON.stringify({ ok: true, channel: { id: opts.openChannel ?? "D0123DM" } }));
    // A private channel the bot hasn't joined is invisible to conversations.info: Slack answers channel_not_found.
    if (method === "conversations.info") return new Response(JSON.stringify(opts.infoFails ? { ok: false, error: "channel_not_found" } : { ok: true, channel: opts.info ?? {} }));
    if (opts.postError) return new Response(JSON.stringify({ ok: false, error: opts.postError }));
    return new Response(JSON.stringify({ ok: true, ts: "1700.01", channel: body.channel }));
  }) as typeof fetch;
}

describe("slack_post reaches a DM and names a missing private-channel membership", () => {
  it("normalises a D conversation id, names its recipient on the card, posts to it and raises it as outside the setting", async () => {
    fakeDmSlack({ info: { user: "U0OTHER1" } });
    const ex = poster(kv(openDb(":memory:")), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "D0123ABCD", text: "hi", thread_ts: "1700000000.000100" }, requester, task: "t" });
    expect(ok.raise).toMatchObject({ tier: 2 });
    expect(ok.args).toMatchObject({ channel: "D0123ABCD", text: "hi" });
    expect(ok.card!.where).toContain("Slack user U0OTHER1");
    expect(ok.card!.where).toContain("D0123ABCD");
    expect(sent.map((s) => s.url)).toEqual(["https://slack.com/api/conversations.info?channel=D0123ABCD"]);
    await ex.execute({ id: "k-0000000000000002", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" });
    const post = sent.find((s) => s.url === "https://slack.com/api/chat.postMessage")!;
    expect(post.body.channel).toBe("D0123ABCD");
  });
  it("resolves a U user id through conversations.open, names the user on the card, stores the D id, and only posts to that D id", async () => {
    fakeDmSlack({ openChannel: "D0999XYZ" });
    const ex = poster(kv(openDb(":memory:")), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const ok = await ex.plan({ kind: "slack.post", args: { channel: "U0123ABCD", text: "hi" }, requester, task: "t" });
    expect(ok.args).toMatchObject({ channel: "D0999XYZ" });
    expect(ok.raise).toMatchObject({ tier: 2 });
    expect(ok.card!.where).toContain("Slack user U0123ABCD");
    expect(ok.card!.where).toContain("D0999XYZ");
    expect(sent).toEqual([{ url: "https://slack.com/api/conversations.open", body: { users: "U0123ABCD" } }]);
    await ex.execute({ id: "k-0000000000000003", kind: "slack.post", args: ok.args, digest: "d", idempotency_key: "k" });
    expect(sent.map((s) => s.url)).toEqual(["https://slack.com/api/conversations.open", "https://slack.com/api/chat.postMessage"]);
    expect(sent[1]!.body.channel).toBe("D0999XYZ");
  });
  it("reports a failed conversations.open as its own reason, not a generic Slack refusal, and never leaks the token", async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: false, error: "user_not_found" }));
    }) as unknown as typeof fetch;
    const ex = poster(kv(openDb(":memory:")), cfg);
    const requester = { agent: "a1", key: "rk", name: "Roadmap Keeper", roles: [], kind: "run" };
    const err = await ex.plan({ kind: "slack.post", args: { channel: "U0123ABCD", text: "hi" }, requester, task: "t" }).then(() => undefined, (e: Error) => e);
    expect(err!.message).toMatch(/couldn't open a DM: user_not_found/);
    expect(err!.message).not.toContain("xoxb");
  });
  it("names the missing membership for a private channel, and keeps the old message for a public one", async () => {
    fakeDmSlack({ postError: "channel_not_found", info: { is_private: true } });
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow(/not a member of private channel C0123ABC; invite it/);
    fakeDmSlack({ postError: "channel_not_found", info: { is_private: false } });
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow("Slack refused the post: channel_not_found");
    fakeDmSlack({ postError: "not_in_channel", info: { is_private: false } });
    await expect(slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "hi" }, caller)).rejects.toThrow(/not a member of channel C0123ABC; invite it/);
  });
  it("names a membership problem when conversations.info can't see the channel at all (a private channel the bot hasn't joined)", async () => {
    fakeDmSlack({ postError: "channel_not_found", infoFails: true });
    const err = await slackPost(kv(openDb(":memory:")), cfg, { channel: "C0123ABC", text: "hi" }, caller).then(() => undefined, (e: Error) => e);
    expect(err!.message).toMatch(/the bot can't see channel C0123ABC/);
    expect(err!.message).toMatch(/invite the bot to the channel first/);
    expect(err!.message).not.toContain("xoxb");
  });
});
