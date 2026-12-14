import { afterEach, expect, test } from "bun:test";
import { forgetAll } from "../src/cache.ts";
import { conversationAudience, factsOf, FACTS_TTL_MS, userIdentity } from "../src/identity.ts";
import type { Host } from "../src/live.ts";
import { slackPost } from "../src/main.ts";
import { conversationOf, SlackError } from "../src/source.ts";

// Who a Slack person is, as Slack says: a non-guest member of the instance bot's organisation is a member; a guest, a person of
// another organisation (Slack Connect), a deleted user or a bot is not. The kernel decides `team` from these.
afterEach(forgetAll);

const HOME = { team: "T1", org: "T1" };
const person = (o: Record<string, unknown> = {}) => ({ id: "UANN", team_id: "T1", is_restricted: false, is_ultra_restricted: false, profile: { email: "ann@acme.test" }, ...o });

test("a member of the identity org is a member, with their email", () => {
  expect(factsOf(person(), HOME)).toEqual({ member: true, guest: false, org: "T1", email: "ann@acme.test", ns: "T1" });
  // In an Enterprise Grid, a person of another workspace of the same organisation is a member too.
  expect(factsOf(person({ team_id: "T2", enterprise_user: { enterprise_id: "E1" } }), { team: "T1", org: "E1" })).toMatchObject({ member: true, org: "E1" });
});

test("single- and multi-channel guests are guests, and keep no email", () => {
  expect(factsOf(person({ is_restricted: true }), HOME)).toEqual({ member: true, guest: true, org: "T1", email: null, ns: "T1" });
  expect(factsOf(person({ is_ultra_restricted: true }), HOME)).toMatchObject({ guest: true, email: null });
  // A user object that leaves a guest flag out is read as a guest.
  expect(factsOf(person({ is_restricted: undefined }), HOME)).toMatchObject({ guest: true, email: null });
  expect(factsOf(person({ is_ultra_restricted: undefined }), HOME)).toMatchObject({ guest: true });
});

test("a Slack Connect user is no member", () => {
  expect(factsOf(person({ team_id: "TOTHER" }), HOME)).toEqual({ member: false, guest: false, org: "TOTHER", email: null, ns: "T1" });
  expect(factsOf(person({ is_stranger: true }), HOME)).toMatchObject({ member: false });
  expect(factsOf(person({ team_id: "T2", enterprise_user: { enterprise_id: "E2" } }), { team: "T1", org: "E1" })).toMatchObject({ member: false });
});

test("a deleted user, a bot or nobody is no member", () => {
  expect(factsOf(person({ deleted: true }), HOME).member).toBe(false);
  expect(factsOf(person({ is_bot: true }), HOME).member).toBe(false);
  expect(factsOf(person({ id: "USLACKBOT" }), HOME).member).toBe(false);
  expect(factsOf(undefined, HOME)).toEqual({ member: false, guest: false, org: null, email: null, ns: "T1" });
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(v) });
function slack(users: Record<string, unknown>, members: unknown[][] = [], o: { malformed?: boolean } = {}) {
  const calls: string[] = [];
  const tokens: string[] = [];
  const ctx: Host = {
    http: {
      async fetch(r) {
        const u = new URL(r.url);
        const method = u.pathname.split("/").pop() ?? "";
        calls.push(`${method}${u.searchParams.get("user") ? `:${u.searchParams.get("user")}` : ""}`);
        tokens.push("secret_key" in r && r.secret_key ? String(r.secret_key) : "bot");
        if (method === "auth.test") return reply({ ok: true, team_id: "T1", user_id: "UBOT" });
        if (method === "users.info") {
          const user = users[u.searchParams.get("user") ?? ""];
          return reply(user === undefined ? { ok: false, error: "user_not_found" } : user === "down" ? { ok: false, error: "internal_error" } : { ok: true, user });
        }
        if (method === "conversations.members") {
          const page = Number(u.searchParams.get("cursor") || 0);
          if (o.malformed) return reply({ ok: true });
          return reply({ ok: true, members: members[page] ?? [], response_metadata: { next_cursor: members[page + 1] ? String(page + 1) : "" } });
        }
        return reply({ ok: false, error: "unknown_method" });
      },
    },
    db: { query: async (text: string) => ({ rows: [text.includes("app_id") ? { agent: "aria" } : { bot_user: "UAPP" }], rowCount: 1 }) },
    host: async (fn: string) => (fn === "pairing.owner" ? { identity: "UOWNER" } : {}),
  };
  return { ctx, calls, tokens };
}

test("a lookup is cached for a while, then asked again", async () => {
  const s = slack({ UANN: person() });
  const now = Date.now;
  try {
    expect(await userIdentity({ user: "UANN" }, s.ctx)).toMatchObject({ member: true, ns: "T1" });
    expect(await userIdentity({ user: "UANN" }, s.ctx)).toMatchObject({ member: true });
    expect(s.calls.filter((c) => c === "users.info:UANN")).toHaveLength(1);
    const t = now();
    Date.now = () => t + FACTS_TTL_MS + 1;
    await userIdentity({ user: "UANN" }, s.ctx);
    expect(s.calls.filter((c) => c === "users.info:UANN")).toHaveLength(2);
    expect(FACTS_TTL_MS).toBeLessThanOrEqual(10 * 60_000);
  } finally {
    Date.now = now;
  }
});

test("an unknown person is no member, and a failed lookup is no answer", async () => {
  const s = slack({ UDOWN: "down", UODD: person({ id: "USOMEONE" }) });
  // An answer about someone else is no answer.
  await expect(userIdentity({ user: "UODD" }, s.ctx)).rejects.toThrow("someone other");
  expect(await userIdentity({ user: "UNOBODY" }, s.ctx)).toMatchObject({ member: false, email: null });
  await expect(userIdentity({ user: "UDOWN" }, s.ctx)).rejects.toThrow("internal_error");
  await expect(userIdentity({ user: "not-an-id" }, s.ctx)).rejects.toThrow("Slack user id");
});

test("audience lists members with their facts", async () => {
  const s = slack({ UANN: person(), UGUEST: person({ id: "UGUEST", is_restricted: true }), UEXT: person({ id: "UEXT", team_id: "TOTHER" }) }, [["UANN", "UGUEST"], ["UEXT", "UBOT", "UAPP"]]);
  const got = await conversationAudience({ conversation: "slack|T1|C1|1.0|slack:bot" }, s.ctx);
  expect(got.complete).toBe(true);
  expect(got.members.map((m) => [m.subject, m.agent, m.member, m.guest])).toEqual([
    ["UANN", false, true, false],
    ["UGUEST", false, true, true],
    ["UEXT", false, false, false],
    ["UBOT", true, false, false],
    ["UAPP", true, false, false],
  ]);
  // Another workspace's conversation is not the bot's to describe.
  await expect(conversationAudience({ conversation: "slack|T2|C1|1.0" }, s.ctx)).rejects.toThrow("bot's own workspace");
  await expect(conversationAudience({ conversation: "mail|x|y" }, s.ctx)).rejects.toThrow("conversation");
});

test("an agent app's conversation is read with that app's token; a malformed list is no answer", async () => {
  const s = slack({ UANN: person() }, [["UANN", "UAPP"]]);
  const got = await conversationAudience({ conversation: "slack|T1|D1|1.0|slack:app:A1" }, s.ctx);
  expect(got.members.map((m) => [m.subject, m.agent])).toEqual([["UANN", false], ["UAPP", true]]);
  expect(s.tokens[s.calls.indexOf("conversations.members")]).toBe("aria");
  // Facts are still the instance bot's to state.
  expect(s.tokens[s.calls.indexOf("users.info:UANN")]).toBe("bot");
  await expect(conversationAudience({ conversation: "slack|T1|C1|1.0" }, slack({}, [], { malformed: true }).ctx)).rejects.toThrow("without members");
  // A member id this can't read makes the list incomplete.
  expect((await conversationAudience({ conversation: "slack|T1|C1|1.0" }, slack({ UANN: person() }, [["UANN", "B-odd"]]).ctx)).complete).toBe(false);
  expect((await conversationAudience({ conversation: "slack|T1|C1|1.0" }, slack({ UANN: person() }, [["UANN", ["UANN"]]]).ctx)).complete).toBe(false);
});

test("a conversation larger than the audience lists is incomplete", async () => {
  const many = Array.from({ length: 250 }, (_, i) => `U${String(i).padStart(4, "0")}`);
  const s = slack({}, [many.slice(0, 200), many.slice(200)]);
  const got = await conversationAudience({ conversation: "slack|T1|C1|1.0" }, s.ctx);
  expect(got.complete).toBe(false);
  expect(got.members).toHaveLength(200);
});

test("a reply with preview false unfurls nothing", () => {
  const body = (p: ReturnType<typeof slackPost>) => ("requests" in p ? p.requests.at(-1)?.body : undefined);
  expect(body(slackPost({ channel: "C0123ABCD", text: "See https://x.test" }, undefined, { preview: false }))).toMatchObject({ unfurl_links: false, unfurl_media: false });
  // The owner's own replies are as today: no link previews, media as Slack shows it.
  expect(body(slackPost({ channel: "C0123ABCD", text: "See https://x.test" }))).not.toHaveProperty("unfurl_media");
});

test("the owner's own direct message is the owner and the one person Slack names as its other side", async () => {
  const s = slack({ UCOLL: person({ id: "UCOLL" }), UOWNER: person({ id: "UOWNER" }) });
  // Nothing learned of the DM yet: no answer, so the kernel keeps no audience and the reply is refused.
  await expect(conversationAudience({ conversation: "slack|T1|D9|1.0" }, s.ctx)).rejects.toThrow("not known yet");
  // The source learns it before the message is delivered, asking Slack as the owner (the bot is not in it).
  const ask = async (reader: string, method: string) => {
    if (reader !== "user") throw new SlackError(method, "channel_not_found");
    return { ok: true, channel: { id: "D9", is_im: true, user: "UCOLL" } };
  };
  await conversationOf("im", ask, { user: "UOWNER", bot: "UBOT" }, "D9", Date.now());
  const got = await conversationAudience({ conversation: "slack|T1|D9|1.0" }, s.ctx);
  expect(got.complete).toBe(true);
  expect(got.members.map((m) => [m.subject, m.agent, m.member])).toEqual([["UCOLL", false, true], ["UOWNER", false, true]]);
  // Never read as the bot: the bot is not in the owner's DM.
  expect(s.calls).not.toContain("conversations.members");
  // A DM with one of our bots (it has an entry of its own) is no owner's DM.
  await conversationOf("im", async () => ({ ok: true, channel: { id: "D8", is_im: true, user: "UBOT" } }), { user: "UOWNER", bot: "UBOT" }, "D8", Date.now());
  await expect(conversationAudience({ conversation: "slack|T1|D8|1.0" }, s.ctx)).rejects.toThrow("not known yet");
});
