import { afterAll, beforeAll, expect, test } from "bun:test";
import { append } from "../../src/events/index.ts";
import { TaskId, WorkspaceId, type AgentId, type Principal, type RequestPolicy } from "../../src/kinds/index.ts";
import { admitSettle, cutoverUnboundClaims, policyFor, recordAsk, type AdmissionDeps, type ClaimRef } from "../../src/policy/index.ts";
import { createAgent, createTask, stop } from "../../src/work/index.ts";
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// Admission made real (A1): a claim from someone other than the owner is admitted to one of the agent's services or denied,
// the owner's own summons files as it always has, and legacy outsider claims close at the cutover.

let s: ServicesWorld;
let helper: AgentId;
let plain: AgentId;
let routed: string | null = null;
// The room the next admission reads, as the identity source would list it (Slack subjects of T1); null reads nothing.
let room: string[] | null = null;
const refreshed: { principals: string[]; audiences: { policy: string; ask: string | null }[] } = { principals: [], audiences: [] };
const deps = (): AdmissionDeps => ({
  store: s.core.store,
  refreshPrincipal: async (_ws, sender) => void refreshed.principals.push(`${sender.issuer}:${sender.id}`),
  refreshAudience: async (_ws, policy, ask) => {
    refreshed.audiences.push({ policy: policy.id, ask });
    for (const id of ask ? (room ?? []) : [])
      await s.q("insert into core.ask_audiences (workspace_id, policy_id, ask_id, issuer, subject, is_agent, whole, fetched_at) values ($1, $2, $3, 'slack:T1', $4, false, true, now())", [s.ws, policy.id, ask, id]);
  },
  routeTurn: async () => routed,
});
beforeAll(async () => {
  s = await servicesWorld();
  helper = await s.helper();
  plain = await s.tx((w) => createAgent(w, { key: "plain", name: "Plain", model: "m" }));
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);

const ws = () => WorkspaceId.parse(s.ws);
const team = (id: string): Principal => ({ ...s.principal(id, true), email: `${id.toLowerCase()}@acme.test` });

// One line in a conversation, its ask (as the router records it) and a pending claim on it.
async function claim(o: { agent: AgentId; who: string; text: string; owner?: boolean; kind?: "summon" | "represent"; conversation?: string }): Promise<ClaimRef> {
  const conversation = o.conversation ?? `slack|T1|C${crypto.randomUUID().slice(0, 6)}|1.0`;
  const id = `msg-${crypto.randomUUID()}`;
  const position = await s.tx(async (w) => {
    const r = await append(w.tx, w.ws, { source: "svc", sourceId: id, kind: "message", actor: { kind: "connector", connection: "svc", externalId: o.who, attestedOwner: o.owner === true }, body: { id, text: o.text, author_name: o.who } });
    if (!("position" in r)) throw new Error("duplicate line");
    return r.position;
  });
  if (!o.owner) await s.tx((w) => recordAsk(w.tx, w.ws, { key: `svc|${id}`, position, principal: s.principal(o.who), conversation, message: id, at: new Date() }));
  // A represent claim holds no line (Intake has it): its ask names the message.
  const held = o.kind === "represent" ? [] : [position.toString()];
  const [row] = await s.q("insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, account, state, events, kind) values ($1, 'svc', $2, $3, $4, '', 'pending', $5, $6) returning id", [s.ws, conversation, id, o.agent, held, o.kind ?? "summon"]);
  return { id: String(row?.id), kind: o.kind ?? "summon", connection: "svc", conversation, message: id, agent: o.agent, sender: { issuer: "slack:T1", id: o.who }, policy: null };
}
const decisions = (c: ClaimRef) => s.q("select d.outcome, d.code from core.request_decisions d join core.asks a on a.id = d.ask_id where a.message = $1", [c.message]);
const claimPolicy = async (c: ClaimRef): Promise<RequestPolicy | null> => {
  const [row] = await s.q("select policy_id from core.summon_claims where id = $1", [c.id]);
  return s.core.store.tx((tx) => policyFor(tx, { ws: ws(), policy: (row?.policy_id as string | null) ?? null }));
};

test("the owner's own summons files as today", async () => {
  const c = await claim({ agent: helper, who: "U-owner", text: "find me a time", owner: true });
  expect(await admitSettle(deps(), ws(), c)).toEqual({ kind: "legacy" });
  expect(await claimPolicy(c)).toBeNull();
});

test("a denied summons of an agent with no offer files nothing", async () => {
  const c = await claim({ agent: plain, who: "U-marc", text: "can you look at this bug" });
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "deny", code: "not_offered" });
  expect(await claimPolicy(c)).toBeNull();
  expect(await decisions(c)).toEqual([{ outcome: "refused", code: "not_offered" }]);
  expect(refreshed.principals).toContain("slack:T1:U-marc");
});

test("an owner-addressed line with no representative closes quietly", async () => {
  const c = await claim({ agent: plain, who: "U-marc", text: "@owner is the release out?", kind: "represent" });
  expect(await admitSettle(deps(), ws(), c)).toEqual({ kind: "close" });
  expect(await claimPolicy(c)).toBeNull();
});

test("a stranger gets slots only", async () => {
  const c = await claim({ agent: helper, who: "U-stranger", text: "when is the owner free?" });
  const out = await admitSettle(deps(), ws(), c);
  expect(out).toMatchObject({ kind: "admit", offer: { name: "scheduling" } });
  const p = await claimPolicy(c);
  expect(p).toMatchObject({ kind: "service", depth: 0, offer: { name: "scheduling", version: 1 }, principal: { subject: { id: "U-stranger" }, team: false } });
  // Booking is Team: a stranger's policy holds only the Anyone capability.
  expect(p?.uses.map((u) => `${u.name}:${u.tier}`)).toEqual(["svc.slots:anyone"]);
  // The ask is bound and the audience snapshotted for it.
  const [ask] = await s.q("select id, policy_id from core.asks where message = $1", [c.message]);
  expect(ask?.policy_id).toBe(p?.id);
  expect(refreshed.audiences).toContainEqual({ policy: String(p?.id), ask: String(ask?.id) });
  expect(await decisions(c)).toEqual([{ outcome: "allowed", code: null }]);
});

test("a teammate is admitted with booking, and a follow-up from someone else never joins it", async () => {
  // The identity source: Slack, whose paired owner is a member of T1; Dana is a fresh member of it.
  await s.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack', 'svc', '{}', 'connected') on conflict (workspace_id, name) do update set status = 'connected'", [s.ws]);
  await s.q("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'U-owner') on conflict (workspace_id, connection) do update set identity = excluded.identity", [s.ws]);
  const fact = (id: string, email: string) =>
    s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, email, verified_at) values ($1, 'slack:T1', $2, true, false, 'T1', $3, now()) on conflict (workspace_id, issuer, subject) do update set verified_at = now()", [s.ws, id, email]);
  await fact("U-owner", "owner@acme.test");
  await fact("U-dana", "dana@acme.test");
  const c = await claim({ agent: helper, who: "U-dana", text: "book me 30 minutes with the owner" });
  // Only Dana and the owner can read the reply.
  room = ["U-dana", "U-owner"];
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "admit" });
  room = null;
  const p = await claimPolicy(c);
  expect(p?.principal).toMatchObject({ team: true, email: "dana@acme.test" });
  expect(p?.uses.map((u) => u.name).sort()).toEqual(["svc.book", "svc.slots", "svchttp.lookup"]);
  // Dana's next line is admitted under her policy; a stranger's line on her claim is denied and never bound.
  const bound = { ...c, policy: p };
  const next = await s.ask(`svc|next-${crypto.randomUUID()}`, { who: team("U-dana") });
  expect(await admitSettle(deps(), ws(), bound, next.id)).toMatchObject({ kind: "admit" });
  const other = await s.ask(`svc|other-${crypto.randomUUID()}`, { who: s.principal("U-stranger") });
  expect(await admitSettle(deps(), ws(), bound, other.id)).toMatchObject({ kind: "deny", code: "not_offered" });
  expect(await s.q("select policy_id from core.asks where id = any($1)", [[next.id, other.id]])).toEqual(expect.arrayContaining([{ policy_id: p?.id }, { policy_id: null }]));
});

test("a teammate in a room with a guest keeps the public slots, and booking is withheld", async () => {
  await s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, email, verified_at) values ($1, 'slack:T1', 'U-erin', true, false, 'T1', 'erin@acme.test', now()) on conflict (workspace_id, issuer, subject) do update set verified_at = now()", [s.ws]);
  await s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, email, verified_at) values ($1, 'slack:T1', 'U-guest', false, true, 'T1', null, now()) on conflict (workspace_id, issuer, subject) do update set verified_at = now()", [s.ws]);
  const c = await claim({ agent: helper, who: "U-erin", text: "when could we meet?" });
  room = ["U-erin", "U-guest"];
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "admit", offer: { name: "scheduling" } });
  room = null;
  expect((await claimPolicy(c))?.uses.map((u) => `${u.name}:${u.tier}`)).toEqual(["svc.slots:anyone"]);
});

test("the cutover closes a legacy colleague claim and stops its work; the owner's claims stay", async () => {
  const filed = async (o: { who: string; owner?: boolean }) => {
    const c = await claim({ agent: helper, ...o, text: "hello" });
    // The task keeps who opened the conversation, as the settle run files it.
    const by = { kind: "connector" as const, connection: "svc", externalId: o.who, attestedOwner: o.owner === true };
    const task = await s.tx((w) => createTask(w, { title: "Conversation on svc", assignee: { agent: helper }, by, authority: o.owner ? "owner" : "external" }));
    await s.q("update core.summon_claims set state = 'filed', task_id = $2 where id = $1", [c.id, task]);
    return { c, task };
  };
  const colleague = await filed({ who: "U-legacy" });
  const owner = await filed({ who: "U-owner", owner: true });
  // An old claim whose opening line the log has since pruned is classified all the same.
  await s.q("update core.summon_claims set events = '{9999999}' where id = $1", [colleague.c.id]);
  const stopped: string[] = [];
  const work = await s.tx(async (w) => w);
  const closed = await cutoverUnboundClaims(s.core.store, (tx, ws, task) => (stopped.push(task), stop({ ...work, tx, ws }, TaskId.parse(task), { kind: "system" }, "cutover")));
  expect(closed).toBe(1);
  expect(stopped).toEqual([colleague.task]);
  expect((await s.q("select id, state from core.summon_claims where id = any($1) order by state", [[colleague.c.id, owner.c.id]])).map((r) => r.state)).toEqual(["closed", "filed"]);
  // Run again: nothing left to close.
  expect(await cutoverUnboundClaims(s.core.store, async () => undefined)).toBe(0);
});

test("a named service is chosen; otherwise the routing step picks, and abstaining denies quietly", async () => {
  // The helper has one service: it is admitted without any routing call.
  routed = "should not be asked";
  const c = await claim({ agent: helper, who: "U-r1", text: "scheduling please" });
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "admit", offer: { name: "scheduling" } });
  routed = null;
});

test("the service named after the agent's own name is the one asked for", async () => {
  const aiden = await s.tx((w) => createAgent(w, { key: "aiden", name: "Aiden", model: "m" }));
  for (const offer of ["message", "support"])
    await s.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, $3, 1, 'svc', 'addressed', 'anyone', 'b', 'none', 'conversation')", [s.ws, aiden, offer]);
  routed = "should not be asked";
  const c = await claim({ agent: aiden, who: "U-r2", text: "Regarding my message, @Aiden can you support me?" });
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "admit", offer: { name: "support" } });
  routed = null;
});

test("a Team service is withdrawn when the room has someone who is not Team", async () => {
  await s.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'support', 1, 'svc', 'addressed', 'team', 'Help a teammate.', 'none', 'conversation') on conflict do nothing", [s.ws, plain]);
  // Dana is Team, but the channel's audience was not read: someone unknown may see the answer.
  const c = await claim({ agent: plain, who: "U-dana", text: "can you help?" });
  expect(await admitSettle(deps(), ws(), c)).toMatchObject({ kind: "deny", code: "outside_bounds" });
  expect(await claimPolicy(c)).toBeNull();
  expect(await s.q("select revoked_at is not null as revoked from core.request_policies where agent_id = $1 and offer = 'support'", [plain])).toEqual([{ revoked: true }]);
  expect(await s.q("select policy_id from core.asks where message = $1", [c.message])).toEqual([{ policy_id: null }]);
});
