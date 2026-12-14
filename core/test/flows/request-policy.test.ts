import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeDigest } from "@aidenhq/core-sdk";
import { AskAudience, PrincipalFacts, WriteId, type AgentId } from "../../src/kinds/index.ts";
import { admitClaim, admitLine, admitLimits, audienceOf, eligibleOffers, principalOf, resolveOffers } from "../../src/policy/index.ts";
import { loadOutsiderContext } from "../../src/loop/index.ts";
import { createTask } from "../../src/work/index.ts";
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// The request policy's contracts: the schema's invariants, and the seams every later lane fills.
// Nothing creates a policy yet, so live behaviour is today's; these tests record policies by hand to see each seam answer.

let s: ServicesWorld;
let agent: AgentId;
beforeAll(async () => {
  s = await servicesWorld();
  agent = await s.helper();
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);

const violates = async (p: Promise<unknown>, constraint: RegExp) => expect(p).rejects.toThrow(constraint);

test("an ask key is unique", async () => {
  const first = await s.ask("slack|T1:C1:1.0");
  const again = await s.ask("slack|T1:C1:1.0", { position: 9n });
  expect(first.first).toBe(true);
  expect(again).toEqual({ id: first.id, first: false });
  await violates(s.q("insert into core.asks (workspace_id, key, first_position, principal, conversation, message, at) values ($1, 'slack|T1:C1:1.0', 2, '{}', 'c', 'm', now())", [s.ws]), /asks_workspace_id_key_key/);
});

test("one action per ask", async () => {
  const a = await s.ask("slack|T1:C1:2.0");
  const action = (effect: string) => s.q("insert into core.request_actions (workspace_id, ask_id, effect_key, capability, version, resource, transition, args_digest) values ($1, $2, $3, 'svc.book', 2, 'cal:1', 'book', 'd')", [s.ws, a.id, effect]);
  await action("e1");
  await violates(action("e2"), /request_actions_workspace_id_ask_id_key/);
});

test("a release id is unique", async () => {
  const p = await s.policy(agent, { conversation: "rel|1" });
  await s.release(p, "rel-1");
  await violates(s.release(p, "rel-1"), /request_releases_pkey/);
});

test("an admission's audience holds one row per member of an ask", async () => {
  const p = await s.policy(agent, { conversation: "aud|1" });
  const a = await s.ask("slack|T1:C9:1.0", { policy: p.id });
  const member = (subject: string) => s.q("insert into core.ask_audiences (workspace_id, policy_id, ask_id, issuer, subject) values ($1, $2, $3, 'slack:T1', $4)", [s.ws, p.id, a.id, subject]);
  await member("U1");
  await violates(member("U1"), /ask_audiences_pkey/);
  const [row] = await s.q('select policy_id as policy, ask_id as ask, issuer, subject, is_agent as "isAgent", fetched_at as "fetchedAt" from core.ask_audiences where workspace_id = $1 and ask_id = $2', [s.ws, a.id]);
  expect(AskAudience.parse(row)).toMatchObject({ policy: p.id, ask: a.id, subject: "U1", isAgent: false });
});

test("a person's verified facts are one row per issuer and subject", async () => {
  const fact = () => s.q("insert into core.principal_facts (workspace_id, issuer, subject, member, verified_at) values ($1, 'slack:T1', 'U7', true, now())", [s.ws]);
  await fact();
  await violates(fact(), /principal_facts_pkey/);
  const [row] = await s.q('select issuer, subject, member, guest, org, email, verified_at as "verifiedAt" from core.principal_facts where workspace_id = $1 and subject = $2', [s.ws, "U7"]);
  expect(PrincipalFacts.parse(row)).toMatchObject({ member: true, guest: false, org: null, email: null });
});

test("a call usage row is unique per policy and effect key", async () => {
  const p = await s.policy(agent, { conversation: "use|1" });
  const call = (effect: string) => s.q("insert into core.request_usage (workspace_id, sender, policy_id, kind, effect_key) values ($1, 's', $2, 'call', $3)", [s.ws, p.id, effect]);
  await call("k1");
  await call("k2");
  await violates(call("k1"), /request_usage_call/);
  // Turns are counted per message, never per effect.
  await s.q("insert into core.request_usage (workspace_id, sender, policy_id, kind) values ($1, 's', $2, 'turn'), ($1, 's', $2, 'turn')", [s.ws, p.id]);
});

test("depth is 0 or 1", async () => {
  const root = await s.policy(agent, { conversation: "depth|1" });
  expect(root).toMatchObject({ depth: 0, root: root.id, parent: null, revoked: false });
  const child = await s.policy(agent, { conversation: "depth|1" }, root);
  expect(child).toMatchObject({ depth: 1, root: root.id, parent: root.id });
  await violates(s.policy(agent, { conversation: "depth|1" }, child), /request_policies_depth_check|request_policies_check/);
  // The same principal's second ask about the same offer in the same conversation reuses its policy.
  expect((await s.policy(agent, { conversation: "depth|1" })).id).toBe(root.id);
});

test("a claim's principal is part of its open-claim key, beside today's one claim per agent", async () => {
  const claim = (conversation: string, principal: string | null) =>
    s.q(
      `insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, state, principal) values ($1, 'slack', $2, 'm', $3, 'pending', $4)
       on conflict (workspace_id, connection, conversation, agent_id, (coalesce(principal, ''))) where state in ('pending', 'filed') do nothing returning id`,
      [s.ws, conversation, agent, principal],
    );
  // Today's unbound claims and a principal's second claim meet the open one; a denied claim frees its key.
  expect(await claim("slack|T1|C9|1.0", null)).toHaveLength(1);
  expect(await claim("slack|T1|C9|1.0", null)).toHaveLength(0);
  expect(await claim("slack|T1|C8|1.0", "slack:T1:U1")).toHaveLength(1);
  expect(await claim("slack|T1|C8|1.0", "slack:T1:U1")).toHaveLength(0);
  await s.q("update core.summon_claims set state = 'denied' where workspace_id = $1 and conversation = 'slack|T1|C8|1.0'", [s.ws]);
  expect(await claim("slack|T1|C8|1.0", "slack:T1:U1")).toHaveLength(1);
  // The one-per-agent index an older kernel infers stays until the release that admits two people's claims drops it.
  await violates(claim("slack|T1|C8|1.0", "slack:T1:U2"), /summon_claims_open/);
});

test("every new table is workspace-scoped", async () => {
  const tables = ["asks", "request_actions", "request_policies", "request_releases", "request_decisions", "request_usage", "offers", "ask_audiences", "principal_facts"];
  const rows = await s.q("select table_name from information_schema.columns where table_schema = 'core' and column_name = 'workspace_id' and is_nullable = 'NO' and table_name = any($1)", [tables]);
  expect(rows.map((r) => r.table_name).sort()).toEqual([...tables].sort());
  const fks = await s.q(
    `select c.conrelid::regclass::text as t from pg_constraint c where c.contype = 'f' and c.confrelid = 'core.workspaces'::regclass and c.conrelid::regclass::text = any($1)`,
    [tables.map((t) => `core.${t}`)],
  );
  expect(new Set(fks.map((r) => r.t))).toEqual(new Set(tables.map((t) => `core.${t}`)));
});

test("every row's new columns are null today", async () => {
  // A task filed the owner's way carries no policy, and nor do its input, work item and attempt.
  const task = await s.task(agent);
  await s.settled(task);
  for (const table of ["tasks", "inputs", "work_items", "attempts"]) {
    const col = table === "tasks" ? "id" : "task_id";
    const rows = await s.q(`select policy_id${table === "tasks" ? "" : ", ask_id"} from core.${table} where ${col} = $1`, [task]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(Object.values(r).every((v) => v === null)).toBe(true);
  }
  expect(await s.q("select 1 from core.summon_claims where workspace_id = $1 and kind <> 'summon'", [s.ws])).toEqual([]);
});

test("outside reaches a fixture worker through protocol, host and executor, and survives a kernel restart before the claim", async () => {
  const p = await s.policy(agent, { conversation: "exec|1" });
  const a = await s.ask("slack|T1:exec:1.0", { policy: p.id });
  // A capability write as a bound run records it: its policy, ask and capability version, stored on the row.
  const [row] = await s.db.owner.pool
    .query(
      `insert into core.writes (workspace_id, origin, connection, tool, args, digest, effect_key, authority, state, policy_id, ask_id, capability_version)
       values ($1, '{"kind":"system","run":"t"}', 'svc', 'book', '{"at":"10:00"}', $4, 'svc:book:1', 'external', 'sending', $2, $3, 2) returning id`,
      [s.ws, p.id, a.id, writeDigest({ connection: "svc", tool: "book", args: { at: "10:00" } })],
    )
    .then((r) => r.rows);
  const outside = { principal: expect.objectContaining({ subject: { issuer: "slack:T1", id: "U-asker" }, team: false }), offer: { name: "scheduling", version: 1 }, capability: { name: "svc.book", version: 2 }, policy: p.id, ask: a.id, release: "conversation" };
  const run = (x: NonNullable<Awaited<ReturnType<ServicesWorld["restart"]>>["modules"]>) => x.executor.execute({ ws: s.ws, writeId: WriteId.parse(row.id), connection: "svc", tool: "book", args: { at: "10:00" }, effectKey: "svc:book:1" });
  // A restart before the claim: the new kernel reads the same facts from the stored write, never from a run.
  const again = await s.restart();
  try {
    const host = again.modules;
    if (!host) throw new Error("the restarted kernel has no module host");
    const out = await run(host);
    expect(out).toEqual({ outcome: "delivered", result: { input: { at: "10:00" }, outside, effectKey: "svc:book:1" } });
  } finally {
    await again.close();
  }
  // An unbound write carries none.
  const [plain] = (await s.db.owner.pool.query(`insert into core.writes (workspace_id, origin, connection, tool, args, digest, effect_key, authority, state) values ($1, '{"kind":"system","run":"t"}', 'svc', 'book', '{}', $2, 'svc:book:2', 'external', 'sending') returning id`, [s.ws, writeDigest({ connection: "svc", tool: "book", args: {} })])).rows;
  expect(await s.host.executor.execute({ ws: s.ws, writeId: WriteId.parse(plain.id), connection: "svc", tool: "book", args: {}, effectKey: "svc:book:2" })).toEqual({ outcome: "delivered", result: { input: {}, outside: null, effectKey: "svc:book:2" } });
}, 60_000);

test("the services' tool rows load from the manifest", async () => {
  const rows = await s.q("select connection, tool, visibility, egress, outside->>'version' as v, outside->>'release' as release from core.tools where workspace_id = $1 and connection in ('svc', 'svchttp') order by connection, tool", [s.ws]);
  expect(rows).toEqual([
    { connection: "svc", tool: "book", visibility: "external", egress: false, v: "2", release: "conversation" },
    { connection: "svc", tool: "peek", visibility: null, egress: false, v: null, release: null },
    { connection: "svc", tool: "slots", visibility: null, egress: false, v: "1", release: "conversation" },
    { connection: "svchttp", tool: "lookup", visibility: null, egress: false, v: "1", release: "requester_only" },
  ]);
});

test("an input's policy and ask reach its work item and attempt, an ask with no policy too", async () => {
  const p = await s.policy(agent, { conversation: "prov|1" });
  const a = await s.ask("slack|T1:prov:1.0", { policy: p.id });
  const bound = await s.boundTask(agent, p, a.id);
  // A summons before admission answers its ask with no policy.
  const loose = await s.ask("slack|T1:prov:2.0");
  const asked = await s.tx((w) => createTask(w, { title: "A summons", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: null, ask: loose.id } }));
  await s.settled(bound);
  await s.settled(asked);
  const of = async (task: string) => (await s.q("select t.policy_id as task, i.policy_id, i.ask_id, wi.policy_id as item_policy, wi.ask_id as item_ask, at.policy_id as run_policy, at.ask_id as run_ask from core.tasks t join core.inputs i on i.task_id = t.id join core.work_items wi on wi.task_id = t.id join core.attempts at on at.task_id = t.id where t.id = $1", [task]))[0];
  expect(await of(bound)).toEqual({ task: p.id, policy_id: p.id, ask_id: a.id, item_policy: p.id, item_ask: a.id, run_policy: p.id, run_ask: a.id });
  expect(await of(asked)).toEqual({ task: null, policy_id: null, ask_id: loose.id, item_policy: null, item_ask: loose.id, run_policy: null, run_ask: loose.id });
}, 30_000);

test("the kernel's capabilities and the web carry their declarations", async () => {
  const rows = await s.q("select connection || '.' || tool as t, egress, outside->>'release' as release from core.tools where workspace_id = $1 and (connection = 'web' or tool in ('answer', 'leave_message', 'request_status')) order by 1", [s.ws]);
  expect(rows).toEqual([
    { t: "core.answer", egress: false, release: null },
    { t: "core.leave_message", egress: false, release: "conversation" },
    { t: "core.request_status", egress: false, release: "requester_only" },
    { t: "web.fetch", egress: true, release: "conversation" },
    { t: "web.search", egress: true, release: "conversation" },
  ]);
  // A broad `core: write` (the fixture's agent holds one) grants none of a service's kernel tools.
  expect((await s.q("select count(*)::int as n from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core'", [s.ws, agent]))[0]?.n).toBeGreaterThan(0);
  expect(await s.q("select 1 from core.grants where workspace_id = $1 and connection = 'core' and tool in ('answer', 'leave_message', 'request_status')", [s.ws])).toEqual([]);
});

test("the admission, offer, identity, audience, limit and context stubs answer today's behaviour", async () => {
  const p = await s.policy(agent, { conversation: "stub|1" });
  const claim = { id: "c", kind: "summon" as const, connection: "slack", conversation: "slack|T1|C1|1.0", message: "m", agent, sender: { issuer: "slack:T1", id: "U1" }, policy: null };
  await s.tx(async (w) => {
    expect(await admitClaim(w.tx, w.ws, claim)).toEqual({ kind: "legacy" });
    expect(await admitClaim(w.tx, w.ws, { ...claim, kind: "represent" })).toEqual({ kind: "close" });
    expect(await admitLine(w.tx, w.ws, claim, "a")).toEqual({ kind: "legacy" });
    expect(await principalOf(w.tx, w.ws, { issuer: "slack:T1", id: "U1" })).toMatchObject({ email: null, team: false, verifiedAt: null });
    expect(await audienceOf(w.tx, w.ws, "slack|T1|C1|1.0")).toEqual([]);
    expect(await resolveOffers(w.tx, w.ws, agent)).toEqual([]);
    expect(await eligibleOffers(w.tx, w.ws, agent, p.principal, [])).toEqual([]);
    expect(await admitLimits(w.tx, w.ws, { sender: "s", conversation: null })).toEqual({ ok: true });
    expect(await loadOutsiderContext(w.tx, w.ws, p, { now: new Date(0) })).toEqual({ brief: "", now: new Date(0).toISOString(), tools: [], lines: [] });
  });
});
