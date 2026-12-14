import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld } from "../../../test/modhost-world.ts";
import { forgetAll } from "../src/cache.ts";
import { conversationAudience, factsOf, FACTS_TTL_MS, userIdentity } from "../src/identity.ts";
import type { Host } from "../src/live.ts";
import { slackPost } from "../src/main.ts";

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
function slack(users: Record<string, unknown>, members: unknown[][] = [], o: { malformed?: boolean; me?: Record<string, unknown>; dm?: Record<string, unknown>; botTeam?: string; channel?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const tokens: string[] = [];
  const ctx: Host = {
    http: {
      async fetch(r) {
        const u = new URL(r.url);
        const method = u.pathname.split("/").pop() ?? "";
        calls.push(`${method}${u.searchParams.get("user") ? `:${u.searchParams.get("user")}` : ""}`);
        tokens.push("secret_key" in r && r.secret_key ? String(r.secret_key) : "bot");
        // The owner's own sign-in (the call's credential) is the paired owner in the bot's workspace unless a test says otherwise.
        if ("credential" in r && r.credential) {
          if (method === "auth.test") return reply({ ok: true, team_id: "T1", user_id: "UOWNER", ...o.me });
          if (method === "conversations.info") return reply({ ok: true, channel: { id: u.searchParams.get("channel"), is_im: true, user: "UCOLL", ...o.dm } });
          return reply({ ok: false, error: "unknown_method" });
        }
        if (method === "auth.test") return reply({ ok: true, team_id: o.botTeam ?? "T1", user_id: "UBOT" });
        if (method === "users.info") {
          const user = users[u.searchParams.get("user") ?? ""];
          return reply(user === undefined ? { ok: false, error: "user_not_found" } : user === "down" ? { ok: false, error: "internal_error" } : { ok: true, user });
        }
        if (method === "conversations.info") return reply({ ok: true, channel: { id: u.searchParams.get("channel"), is_channel: true, is_private: false, is_ext_shared: false, is_pending_ext_shared: false, ...o.channel } });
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
  const got = await conversationAudience({ conversation: "slack|T1|D9|1.0" }, s.ctx, "acme");
  expect(got.complete).toBe(true);
  expect(got.members.map((m) => [m.subject, m.agent, m.member])).toEqual([["UOWNER", false, true], ["UCOLL", false, true]]);
  // Asked as the owner (the bot is not in it), never read from the bot's member list.
  expect(s.calls).toContain("conversations.info");
  expect(s.calls).not.toContain("conversations.members");
});

test("an owner DM Slack can't vouch for has no audience", async () => {
  const dm = (o: Parameters<typeof slack>[2]) => conversationAudience({ conversation: "slack|T1|D9|1.0" }, slack({ UCOLL: person({ id: "UCOLL" }) }, [], o).ctx);
  // The sign-in is someone else, or in another workspace.
  await expect(dm({ me: { user_id: "UOTHER" } })).rejects.toThrow("not the paired owner");
  await expect(dm({ me: { team_id: "T2" } })).rejects.toThrow("not the paired owner");
  // The bot has moved to another workspace since its home (T1, cached above) was read: the pairing is not this workspace's.
  await expect(dm({ botTeam: "T2" })).rejects.toThrow("not the paired owner");
  // Not a one-to-one DM, another conversation, no other side, the owner on both sides, or an id that is no user.
  await expect(dm({ dm: { is_im: false } })).rejects.toThrow("not a direct message");
  await expect(dm({ dm: { id: "D7" } })).rejects.toThrow("not a direct message");
  await expect(dm({ dm: { user: undefined } })).rejects.toThrow("not a direct message");
  await expect(dm({ dm: { user: "UOWNER" } })).rejects.toThrow("not a direct message");
  await expect(dm({ dm: { user: "B-odd" } })).rejects.toThrow("not a direct message");
});

test("the kernel's audience read reaches the module's answer on the owner's sign-in connection", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-aud-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  const h = await hostWorld({ dirs: { official } });
  try {
    expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
    await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_user'", [h.ws]);
    await h.host.refresh();
    expect(await h.q("select tool from core.tools where workspace_id = $1 and connection = 'slack_user' and tool = 'conversation_audience'", [h.ws])).toEqual([{ tool: "conversation_audience" }]);
    // The module answers (here: a key that names no Slack conversation is refused in its own words), Slack is never asked.
    const r = await h.host.readOwner({ connection: "slack_user", tool: "conversation_audience", args: { conversation: "nope" } });
    expect(JSON.stringify(r)).toContain("summoned Slack conversation's key");
  } finally {
    await h.close();
  }
});

test("only a conversation nobody outside it can read is whole", async () => {
  // A public channel with only the asker and our bot in it: anyone in the workspace can still read it.
  const open = await conversationAudience({ conversation: "slack|T1|C1|1.0" }, slack({ UANN: person() }, [["UANN", "UBOT"]]).ctx);
  expect(open).toMatchObject({ complete: true, whole: false });
  // A private channel's members are its readers.
  expect(await conversationAudience({ conversation: "slack|T1|G1|1.0" }, slack({ UANN: person() }, [["UANN", "UBOT"]], { channel: { is_private: true } }).ctx)).toMatchObject({ whole: true });
  // A private channel shared with another organisation (or about to be) may be public on their side.
  expect(await conversationAudience({ conversation: "slack|T1|G1|1.0" }, slack({ UANN: person() }, [["UANN"]], { channel: { is_private: true, is_ext_shared: true } }).ctx)).toMatchObject({ whole: false });
  expect(await conversationAudience({ conversation: "slack|T1|G1|1.0" }, slack({ UANN: person() }, [["UANN"]], { channel: { is_private: true, is_pending_ext_shared: undefined } }).ctx)).toMatchObject({ whole: false });
  // A conversation Slack won't describe, or describes as another one, is not.
  expect(await conversationAudience({ conversation: "slack|T1|G1|1.0" }, slack({ UANN: person() }, [["UANN"]], { channel: { is_private: true, id: "G2" } }).ctx)).toMatchObject({ whole: false });
  // The owner's own DM is whole.
  expect(await conversationAudience({ conversation: "slack|T1|D9|1.0" }, slack({ UCOLL: person({ id: "UCOLL" }), UOWNER: person({ id: "UOWNER" }) }).ctx)).toMatchObject({ complete: true, whole: true });
});
