import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AgentId } from "../../src/kinds/index.ts";
import { currentPrincipal, isTeam, LOOKUP_AFTER_MS, principalOf, refreshAudience, refreshPrincipal, TEAM_FRESH_MS, teamIdentity, UNLISTED, type AudienceDeps, type IdentityAnswer } from "../../src/policy/index.ts";
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// Verified principals: `team` only from the identity source's fresh facts about a non-guest member of the owner's org; every
// other person, and every failure, is `anyone`. (`identity.test.ts` is the board sign-in suite.)

let s: ServicesWorld;
let agent: AgentId;
beforeAll(async () => {
  s = await servicesWorld();
  agent = await s.helper();
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);

const T1 = "slack:T1";
const member = (o: Partial<IdentityAnswer> = {}): IdentityAnswer => ({ member: true, guest: false, org: "T1", email: "ann@acme.test", ns: "T1", ...o });
let clock = new Date("2026-12-14T10:00:00Z");
let people: Record<string, IdentityAnswer | "fail"> = {};
let asked: string[] = [];
const deps = (o: Partial<AudienceDeps> = {}): AudienceDeps => ({
  store: s.core.store,
  now: () => clock,
  identityOf: (c) => (c === "slack" ? "slack_live.user_identity" : undefined),
  audienceOf: (c) => (c === "slack" ? "slack_user.conversation_audience" : undefined),
  async read(ref, args) {
    if (ref !== "slack_live.user_identity") throw new Error(`unexpected read ${ref}`);
    const user = String(args.user);
    asked.push(user);
    const a = people[user];
    if (a === undefined || a === "fail") throw new Error("lookup failed");
    return a;
  },
  ...o,
});
const who = (id: string, issuer = T1) => ({ issuer, id });
const principal = (id: string, issuer = T1) => s.tx((w) => principalOf(w.tx, w.ws, who(id, issuer), clock));

beforeEach(async () => {
  clock = new Date("2026-12-14T10:00:00Z");
  asked = [];
  people = { UOWNER: member({ email: "owner@acme.test" }) };
  await s.q("delete from core.ask_audiences where workspace_id = $1", [s.ws]);
  await s.q("delete from core.principal_facts where workspace_id = $1", [s.ws]);
  await s.q("delete from core.settings where workspace_id = $1 and key = 'team_identity'", [s.ws]);
  await s.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack', 'svc', '{}', 'connected') on conflict (workspace_id, name) do update set status = 'connected'", [s.ws]);
  await s.q("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'UOWNER') on conflict (workspace_id, connection) do update set identity = excluded.identity", [s.ws]);
});

test("a member of the identity org is team", async () => {
  people.UANN = member();
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect(await s.tx((w) => teamIdentity(w.tx, w.ws, clock))).toEqual({ issuer: T1, org: "T1" });
  expect(await principal("UANN")).toEqual({ subject: who("UANN"), represents: null, org: "T1", email: "ann@acme.test", team: true, verifiedAt: clock.toISOString(), delegation: null });
});

test("single- and multi-channel guests are anyone", async () => {
  people.UGUEST = member({ guest: true, email: "guest@else.test" });
  await refreshPrincipal(deps(), s.ws, who("UGUEST"));
  expect(await principal("UGUEST")).toMatchObject({ team: false, org: null, email: null, verifiedAt: null });
  // The email of anyone but a verified team member is never kept.
  expect((await s.q("select email from core.principal_facts where workspace_id = $1 and subject = 'UGUEST'", [s.ws]))[0]?.email).toBeNull();
});

test("a Slack Connect user is anyone", async () => {
  // Another organisation's person in a shared channel: a member of their own org, not the owner's.
  people.UEXT = member({ member: false, org: "E-OTHER", email: "x@other.test" });
  await refreshPrincipal(deps(), s.ws, who("UEXT"));
  expect((await principal("UEXT")).team).toBe(false);
  // A person the source places in another workspace than the one they wrote from is no member here.
  people.UMOVED = member({ ns: "T9" });
  await refreshPrincipal(deps(), s.ws, who("UMOVED"));
  expect((await principal("UMOVED")).team).toBe(false);
  // Someone in another connected workspace is not in the identity org's issuer.
  people.UT2 = member({ ns: "T2" });
  await refreshPrincipal(deps(), s.ws, who("UT2", "slack:T2"));
  expect((await principal("UT2", "slack:T2")).team).toBe(false);
});

test("a deleted user is anyone", async () => {
  people.UGONE = member();
  await refreshPrincipal(deps(), s.ws, who("UGONE"));
  expect((await principal("UGONE")).team).toBe(true);
  clock = new Date(clock.getTime() + LOOKUP_AFTER_MS + 1);
  people.UGONE = member({ member: false, org: "T1", email: null });
  await refreshPrincipal(deps(), s.ws, who("UGONE"));
  expect((await principal("UGONE")).team).toBe(false);
});

test("a stale membership is looked up again", async () => {
  people.UANN = member();
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  asked = [];
  // Fresh: no second lookup.
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect(asked).toEqual([]);
  // Past the lookup age, the next refresh asks again (the owner too), before the record lapses.
  clock = new Date(clock.getTime() + LOOKUP_AFTER_MS + 1);
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect(asked.sort()).toEqual(["UANN", "UOWNER"]);
  expect(LOOKUP_AFTER_MS).toBeLessThan(TEAM_FRESH_MS);
  // A lapsed record is anyone, in a new decision and in a bound policy's current principal.
  const p = await s.policy(agent, { conversation: "principal|stale", principal: await principal("UANN") });
  expect(p.principal.team).toBe(true);
  clock = new Date(clock.getTime() + TEAM_FRESH_MS + 1);
  expect((await principal("UANN")).team).toBe(false);
  expect(await s.tx((w) => currentPrincipal(w.tx, w.ws, p, clock))).toMatchObject({ team: false, email: null, verifiedAt: null });
  // A failed lookup records nothing: the lapsed record stays lapsed.
  people.UANN = "fail";
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect((await principal("UANN")).team).toBe(false);
});

test("a membership revoked after admission makes the bound policy's principal anyone, with no email", async () => {
  people.UANN = member();
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  const p = await s.policy(agent, { conversation: "principal|revoked", principal: await principal("UANN") });
  expect(p.principal).toMatchObject({ team: true, email: "ann@acme.test" });
  // The source now says they left: the next decision on the admitted policy reads them as anyone.
  clock = new Date(clock.getTime() + LOOKUP_AFTER_MS + 1);
  people.UANN = member({ member: false, email: null });
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect(await s.tx((w) => currentPrincipal(w.tx, w.ws, p, clock))).toMatchObject({ subject: who("UANN"), team: false, email: null, org: null, verifiedAt: null });
});

test("team holds for exactly TEAM_FRESH after the lookup", () => {
  const facts = { issuer: T1, member: true, guest: false, org: "T1", verified_at: new Date(0) };
  const id = { issuer: T1, org: "T1" };
  expect(TEAM_FRESH_MS).toBe(60 * 60_000);
  expect(isTeam(facts, id, new Date(TEAM_FRESH_MS))).toBe(true);
  expect(isTeam(facts, id, new Date(TEAM_FRESH_MS + 1))).toBe(false);
  expect(isTeam(facts, null, new Date(0))).toBe(false);
  expect(isTeam({ ...facts, org: "T2" }, id, new Date(0))).toBe(false);
  expect(isTeam({ ...facts, issuer: "slack:T2" }, id, new Date(0))).toBe(false);
  expect(isTeam({ ...facts, guest: true }, id, new Date(0))).toBe(false);
  expect(isTeam({ ...facts, org: null }, { issuer: T1, org: "" }, new Date(0))).toBe(false);
});

test("the identity org needs a connected source and a current owner record", async () => {
  people.UANN = member();
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  expect((await principal("UANN")).team).toBe(true);
  // A disconnected source makes no one team.
  await s.q("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'slack'", [s.ws]);
  expect((await principal("UANN")).team).toBe(false);
  await s.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack'", [s.ws]);
  // The owner's own record lapses like anyone's: until it is looked up again, there is no identity org.
  await s.q("update core.principal_facts set verified_at = $2 where workspace_id = $1 and subject = 'UOWNER'", [s.ws, new Date(clock.getTime() - TEAM_FRESH_MS - 1)]);
  expect((await principal("UANN")).team).toBe(false);
  // The owner's latest record decides: a newer one in another namespace replaces an older positive one.
  await s.q("update core.principal_facts set verified_at = $2 where workspace_id = $1 and subject = 'UOWNER'", [s.ws, clock]);
  await s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, verified_at) values ($1, 'slack:T7', 'UOWNER', true, false, 'T7', $2)", [s.ws, new Date(clock.getTime() + 1000)]);
  expect(await s.tx((w) => teamIdentity(w.tx, w.ws, new Date(clock.getTime() + 2000)))).toEqual({ issuer: "slack:T7", org: "T7" });
  // Two latest records that disagree name no org.
  await s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, verified_at) values ($1, 'slack:T8', 'UOWNER', true, false, 'T8', $2)", [s.ws, new Date(clock.getTime() + 1000)]);
  expect(await s.tx((w) => teamIdentity(w.tx, w.ws, new Date(clock.getTime() + 2000)))).toBeNull();
});

test("mail is anyone", async () => {
  // Mail declares no identity source: nothing is looked up or recorded, and nobody is team.
  await refreshPrincipal(deps(), s.ws, who("ann@acme.test", "google_workspace:me@acme.test"));
  expect(asked).toEqual([]);
  expect((await principal("ann@acme.test", "google_workspace:me@acme.test")).team).toBe(false);
});

test("unattested principal facts are ignored", async () => {
  people.UANN = member();
  // A connection that does not attest declares no identity: its people are never looked up.
  await refreshPrincipal(deps({ identityOf: () => undefined }), s.ws, who("UANN"));
  expect(asked).toEqual([]);
  expect((await principal("UANN")).team).toBe(false);
  // Facts recorded under any issuer but the identity source's own make no one team.
  await refreshPrincipal(deps(), s.ws, who("UOWNER"));
  await s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, verified_at) values ($1, 'other:T1', 'UANN', true, false, 'T1', $2)", [s.ws, clock]);
  expect((await principal("UANN", "other:T1")).team).toBe(false);
});

test("no identity source: nobody is team", async () => {
  people.UANN = member();
  await refreshPrincipal(deps(), s.ws, who("UANN"));
  // No paired owner on the connection: there is no identity org.
  await s.q("delete from core.connection_owners where workspace_id = $1 and connection = 'slack'", [s.ws]);
  expect(await s.tx((w) => teamIdentity(w.tx, w.ws, clock))).toBeNull();
  expect((await principal("UANN")).team).toBe(false);
  // A setting naming another connection: not slack's people.
  await s.q("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'UOWNER')", [s.ws]);
  await s.q("insert into core.settings (workspace_id, key, value) values ($1, 'team_identity', '\"teams\"')", [s.ws]);
  expect((await principal("UANN")).team).toBe(false);
  await s.q("update core.settings set value = '\"slack\"' where workspace_id = $1 and key = 'team_identity'", [s.ws]);
  expect((await principal("UANN")).team).toBe(true);
});

test("audience lists members with their facts", async () => {
  const p = await s.policy(agent, { conversation: "slack|T1|C1|1.0" });
  const a = await s.ask(`slack|T1:C1:aud:${Date.now()}`, { policy: p.id });
  let answer: unknown = {
    complete: true,
    members: [
      { subject: "UOWNER", agent: false, ...member() },
      { subject: "UANN", agent: false, ...member() },
      { subject: "UGUEST", agent: false, ...member({ guest: true }) },
      { subject: "UBOT", agent: true, member: false, guest: false, org: null, email: null, ns: "T1" },
    ],
  };
  const d = deps({ read: async (ref) => (ref === "slack_user.conversation_audience" ? answer : undefined) });
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(true);
  const rows = await s.q(
    `select a.subject, a.is_agent, f.member, f.guest from core.ask_audiences a left join core.principal_facts f on f.workspace_id = a.workspace_id and f.issuer = a.issuer and f.subject = a.subject
      where a.workspace_id = $1 and a.ask_id = $2 order by a.subject`,
    [s.ws, a.id],
  );
  expect(rows).toEqual([
    { subject: "UANN", is_agent: false, member: true, guest: false },
    { subject: "UBOT", is_agent: true, member: null, guest: null },
    { subject: "UGUEST", is_agent: false, member: true, guest: true },
    { subject: "UOWNER", is_agent: false, member: true, guest: false },
  ]);
  expect((await principal("UANN")).team).toBe(true);
  expect((await principal("UGUEST")).team).toBe(false);
  // A conversation larger than the source lists has an unlisted member with no facts: its floor is anyone.
  answer = { complete: false, members: [{ subject: "UANN", agent: false, ...member() }] };
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(true);
  expect((await s.q("select subject from core.ask_audiences where workspace_id = $1 and ask_id = $2 order by subject", [s.ws, a.id])).map((r) => r.subject)).toEqual([UNLISTED, "UANN"]);
  // An unreadable answer removes the last snapshot: it may predate who joined since.
  answer = { members: "nope" };
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(false);
  expect(await s.q("select 1 from core.ask_audiences where workspace_id = $1 and ask_id = $2", [s.ws, a.id])).toEqual([]);
  // A connection with no audience tool has none.
  expect(await refreshAudience(deps({ audienceOf: () => undefined }), s.ws, p, a.id)).toBe(false);
});

test("an audience records facts only for people of the conversation's own namespace", async () => {
  const p = await s.policy(agent, { conversation: "slack|T1|C3|1.0" });
  const a = await s.ask(`slack|T1:C3:aud:${Date.now()}`, { policy: p.id });
  const d = deps({ read: async () => ({ complete: true, members: [{ subject: "UFAR", agent: false, ...member({ ns: "T9" }) }] }) });
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(true);
  expect(await s.q("select 1 from core.principal_facts where workspace_id = $1 and subject = 'UFAR'", [s.ws])).toEqual([]);
});

test("an audience from a connection that is no identity source records no facts", async () => {
  const p = await s.policy(agent, { conversation: "slack|T1|C2|1.0" });
  const a = await s.ask(`slack|T1:C2:aud:${Date.now()}`, { policy: p.id });
  const d = deps({ identityOf: () => undefined, read: async () => ({ complete: true, members: [{ subject: "UANN", agent: false, ...member() }] }) });
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(true);
  expect(await s.q("select 1 from core.principal_facts where workspace_id = $1 and subject = 'UANN'", [s.ws])).toEqual([]);
});

test("a colleague's DM to the owner has the owner and the colleague as its audience", async () => {
  const p = await s.policy(agent, { kind: "represent", conversation: "slack|T1|D9|" });
  const a = await s.ask(`slack|T1:D9:${Date.now()}`, { policy: p.id });
  await s.q("update core.asks set conversation = 'slack|T1|D9|' where workspace_id = $1 and id = $2", [s.ws, a.id]);
  // The Slack module's answer for the owner's own DM: exactly the two people in it.
  // It came in on the owner's "acme" sign-in: the audience is read as that account.
  await s.q("insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, account, state, events, opened_at) values ($1, 'slack', 'slack|T1|D9|', 'D9:1.0', $2, 'acme', 'filed', '{1}', now() - interval '1 minute')", [s.ws, agent]);
  // A newer summons in the same conversation through another sign-in holds other messages: it is not this ask's.
  await s.q("insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, account, state, events, opened_at) values ($1, 'slack', 'slack|T1|D9|', 'D9:2.0', $2, 'other', 'denied', '{99}', now())", [s.ws, agent]);
  const d = deps({ read: async (ref, args) => (ref === "slack_user.conversation_audience" && args.conversation === "slack|T1|D9|" && args.account === "acme" ? { complete: true, whole: true, members: [{ subject: "UCOLL", agent: false, ...member() }, { subject: "UOWNER", agent: false, ...member() }] } : undefined) });
  expect(await refreshAudience(d, s.ws, p, a.id)).toBe(true);
  const rows = await s.q("select subject, is_agent, whole from core.ask_audiences where workspace_id = $1 and ask_id = $2 order by subject", [s.ws, a.id]);
  expect(rows).toEqual([{ subject: "UCOLL", is_agent: false, whole: true }, { subject: "UOWNER", is_agent: false, whole: true }]);
  expect((await principal("UCOLL")).team).toBe(true);
});

test("a public channel with only the asker and our bot is not whole; only the identity source can say whole", async () => {
  const p = await s.policy(agent, { conversation: "slack|T1|C5|1.0" });
  const a = await s.ask(`slack|T1:C5:${Date.now()}`, { policy: p.id });
  await s.q("update core.asks set conversation = 'slack|T1|C5|1.0' where workspace_id = $1 and id = $2", [s.ws, a.id]);
  const two = [{ subject: "UANN", agent: false, ...member() }, { subject: "UBOT", agent: true, ...member({ member: false, email: null }) }];
  const whole = async (answer: unknown, o: Partial<AudienceDeps> = {}) => {
    expect(await refreshAudience(deps({ read: async () => answer, ...o }), s.ws, p, a.id)).toBe(true);
    return (await s.q("select distinct whole from core.ask_audiences where workspace_id = $1 and ask_id = $2", [s.ws, a.id])).map((r) => r.whole);
  };
  expect(await whole({ complete: true, whole: false, members: two })).toEqual([false]);
  // A list the source calls whole but not complete, or a source that is no identity source, is not whole.
  expect(await whole({ complete: false, whole: true, members: two })).toEqual([false]);
  expect(await whole({ complete: true, whole: true, members: two }, { identityOf: () => undefined })).toEqual([false]);
  expect(await whole({ complete: true, whole: true, members: two })).toEqual([true]);
});
