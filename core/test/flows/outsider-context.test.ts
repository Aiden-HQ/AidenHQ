import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { append } from "../../src/events/index.ts";
import { SandboxId, type AgentId, type Capability, type PolicyCall, type Principal, type RequestPolicy, type TaskId } from "../../src/kinds/index.ts";
import { loadOutsiderContext } from "../../src/loop/index.ts";
import { AUDIENCE_FRESH_MS, audienceFacts, deliverable, recordAsk, recordPolicy, refreshAudience, type NewPolicy } from "../../src/policy/index.ts";
import { sandboxCaller } from "../../src/sandbox/index.ts";
import { comment, createTask } from "../../src/work/index.ts";
import { until } from "../until.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";

// A bound run (answering someone other than the owner) starts from its outsider context alone, and its reply goes only where
// everything it was given may go.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const start = async (o: Parameters<typeof loopWorld>[0] = {}) => {
  w = await loopWorld(o);
  return w;
};
const world = () => {
  if (!w) throw new Error("no world");
  return w;
};

const ISSUER = "slack:T1";
const who = (id: string, verified = true): Principal => ({ subject: { issuer: ISSUER, id }, represents: null, org: null, email: null, team: false, verifiedAt: verified ? new Date().toISOString() : null, delegation: null });
const cap = (name: string, o: Partial<Capability> = {}): Capability => ({ name, version: 1, tier: "anyone", release: "conversation", consequential: false, transitions: [], ...o });

const offer = (agent: AgentId, o: { brief?: string; version?: number } = {}) =>
  world().q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'scheduling', $3, 'svc', 'addressed', 'anyone', $4, 'none', 'conversation')", [world().ws, agent, o.version ?? 1, o.brief ?? "Find a time with the owner."]);
const policy = (agent: AgentId, p: Partial<NewPolicy> = {}, parent?: RequestPolicy) =>
  world().tx((x) =>
    recordPolicy(
      x.tx,
      x.ws,
      { kind: "service", provenance: parent ? "derived" : "claim", principal: who("U-asker"), agent, offer: { name: "scheduling", version: 1 }, uses: [], gate: "none", context: "conversation", conversation: "slack|T1|C1|1.0", budget: { sender: `${ISSUER}:U-asker`, conversation: "slack|T1|C1|1.0" }, ...p },
      parent,
    ),
  );
let n = 0;
/** A message logged from a source and recorded as an ask (admitted under `p` when given). */
const ask = async (o: { text: string; conversation?: string; principal?: Principal; policy?: string; direct?: boolean }) => {
  const id = `m${++n}`;
  const principal = o.principal ?? who("U-asker");
  return world().tx(async (x) => {
    const at = await append(x.tx, x.ws, { source: "slack", sourceId: id, kind: "message", actor: { kind: "connector", connection: "slack", externalId: principal.subject.id, attestedOwner: false }, body: { ns: "slack", id, text: o.text, author_name: principal.subject.id, addressing: { conversation: o.direct ? "direct" : "channel" } } });
    if (!("position" in at)) throw new Error("duplicate event");
    return recordAsk(x.tx, x.ws, { key: `slack|${id}`, position: at.position, principal, conversation: o.conversation ?? "slack|T1|C1|1.0", message: id, at: new Date(), ...(o.policy ? { policy: o.policy } : {}) });
  });
};
/** A line logged in the conversation that nobody's ask is (someone else's words in the thread). */
const line = (text: string, author: string, object?: string) =>
  world().tx(async (x) => {
    const id = `m${++n}`;
    const at = await append(x.tx, x.ws, { source: "slack", sourceId: id, kind: "message", actor: { kind: "connector", connection: "slack", externalId: author, attestedOwner: false }, body: { ns: "slack", id, text, author, ...(object ? { object } : {}) } });
    if (!("position" in at)) throw new Error("duplicate event");
    return at.position;
  });
/** The identity source's facts on a person (L4 writes them): verified now. */
const verified = (id: string, at = new Date()) =>
  world().q("insert into core.principal_facts (workspace_id, issuer, subject, member, guest, verified_at) values ($1, $2, $3, true, false, $4) on conflict (workspace_id, issuer, subject) do update set verified_at = excluded.verified_at", [world().ws, ISSUER, id, at]);
/** The members snapshot the settle run records for an ask (L4 writes it at each admission); `whole`: they are all who can read it. */
const members = (p: RequestPolicy, askId: string, people: string[], o: { at?: Date; whole?: boolean } = {}) =>
  world().q(`insert into core.ask_audiences (workspace_id, policy_id, ask_id, issuer, subject, is_agent, whole, fetched_at) select $1::uuid, $2::uuid, $3::uuid, $4, s, false, $7::boolean, $6::timestamptz from unnest($5::text[]) s
             union all select $1::uuid, $2::uuid, $3::uuid, 'aidenhq', 'agent', true, $7::boolean, $6::timestamptz`, [world().ws, p.id, askId, ISSUER, people, o.at ?? new Date(), o.whole ?? true]);
const release = (p: RequestPolicy, id: string, o: { tier?: "team" | "anyone"; recipients?: string[] | null; attempt?: string } = {}) =>
  world().q("insert into core.request_releases (workspace_id, id, policy_id, attempt_id, capability, version, resource, tier, recipients) values ($1, $2, $3, $4, 'svc.slots', 1, 'svc.slots', $5, $6)", [world().ws, id, p.id, o.attempt ?? null, o.tier ?? "anyone", o.recipients ?? null]);
const reply = (o: Partial<PolicyCall> = {}): PolicyCall => ({ connection: "slack", tool: "reply", account: "default", args: {}, destination: null, ask: null, boundReply: true, gated: false, capabilityVersion: null, scope: { ownTask: true, agentChild: false }, ...o });
const deliver = (p: RequestPolicy, call: PolicyCall) => world().tx((x) => deliverable(x.tx, x.ws, p, call));

test("a bound run's computer gets no skills, repos or token, and its context holds none of the owner's: no handbook, memory, decisions, profile, parent or task body", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await x.q("update core.agents set handbook = 'SECRET-HANDBOOK', skills = array['secret-skill'] where id = $1", [agent]);
  await x.q("insert into core.memory (workspace_id, agent_id, fact, src) values ($1, $2, 'SECRET-MEMORY', 'WOR-1')", [x.ws, agent]);
  await x.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', '\"SECRET-PROFILE\"') on conflict (workspace_id, key) do update set value = excluded.value", [x.ws]);
  await offer(agent, { brief: "BRIEF: find a time with the owner." });
  const p = await policy(agent);
  const a = await ask({ text: "can we meet on Tuesday?", policy: p.id, direct: true });
  const parent = await x.task(agent, { title: "SECRET-PARENT-TITLE", body: "SECRET-PARENT-BODY" });
  x.replyAs(agent, { events: answer("Tuesday at 10 works.") });
  const task = await x.tx((y) => createTask(y, { title: "A request", body: "SECRET-TASK-BODY", parent, assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: p.id, ask: a.id } }));
  await x.settled(task);
  const spec = (await x.specs(agent)).find((s) => s.task === task);
  if (!spec) throw new Error("the bound run never launched");
  const seen = `${spec.handbook}\n${spec.prompt}\n${spec.fullPrompt ?? ""}`;
  expect(seen).toContain("BRIEF: find a time with the owner.");
  expect(seen).toContain("can we meet on Tuesday?");
  for (const secret of ["SECRET-HANDBOOK", "SECRET-MEMORY", "SECRET-PROFILE", "SECRET-PARENT", "SECRET-TASK-BODY", "secret-skill"]) expect(seen).not.toContain(secret);
  expect(spec).toMatchObject({ skills: [], repos: [], notes: [] });
  // It answered in words alone, with no tool call: that is its reply, not a run sent back for doing nothing.
  expect(spec.prompt).toContain(`[msg:${a.id}]`);
  expect(spec.prompt).toContain("can we meet on Tuesday?");
  expect((await x.q("select state, why from core.attempts where task_id = $1", [task])).map((r) => r.why ?? "")).not.toContainEqual(expect.stringContaining("tool call"));
  // The context is written once for the item, and is the outsider context's.
  const ctx = await x.q("select p.instructions from core.contexts c join core.context_prefixes p on p.workspace_id = c.workspace_id and p.rev = c.prefix_rev join core.attempts at on at.work_item = c.work_item where at.task_id = $1", [task]);
  expect(ctx).toHaveLength(1);
  expect(ctx[0]?.instructions).toContain("BRIEF: find a time with the owner.");
  expect(ctx[0]?.instructions).not.toContain("SECRET-HANDBOOK");
}, 60_000);

test("a read_only agent answering an outsider is offered only the reads its offer allows, a saved write left out", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await x.tool(agent, "svc", "slots");
  await x.tool(agent, "svc", "book", { access: "write" });
  await x.q("update core.agents set read_only = true where id = $1", [agent]);
  await offer(agent);
  const p = await policy(agent, { uses: [cap("svc.slots"), cap("svc.book")] });
  const a = await ask({ text: "can we meet on Tuesday?", policy: p.id, direct: true });
  x.replyAs(agent, { events: answer("Tuesday at 10 works.") });
  await x.settled(await x.tx((y) => createTask(y, { title: "A request", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: p.id, ask: a.id } })));
  const served = x.served(agent)[0] ?? [];
  expect(served).toContain("svc__slots");
  expect(served).not.toContain("svc__book");
}, 60_000);

test("a bound run's computer volume is its policy's own, never the task's owner-context volume", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await offer(agent);
  const p = await policy(agent, { conversation: "slack|T1|C2|1.0" });
  const a = await ask({ text: "hi", conversation: "slack|T1|C2|1.0", policy: p.id });
  x.replyAs(agent, { events: answer("Hello.") });
  const task = await x.tx((y) => createTask(y, { title: "A request", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: p.id, ask: a.id } }));
  await x.settled(task);
  // The owner follows up on the task from the Board: an owner-context run.
  x.replyAs(agent, { events: answer("Noted.") });
  await x.tx((y) => comment(y, task, { body: "what did they want?", by: x.owner }));
  await x.settled(task, 2);
  // The asker follows up: a bound run again.
  const b = await ask({ text: "and Friday?", conversation: "slack|T1|C2|1.0", policy: p.id });
  x.replyAs(agent, { events: answer("Friday works.") });
  await x.tx((y) => comment(y, task, { body: "and Friday?", by: { kind: "connector", connection: "slack", externalId: "U-asker", attestedOwner: false }, provenance: { policy: p.id, ask: b.id } }));
  await x.settled(task, 3);
  const runs = await x.q("select s.volume, a.policy_id from core.sandboxes s join core.attempts a on a.id = s.launched_by where s.task_id = $1 and s.spec->>'mode' = 'agent' order by s.created_at", [task]);
  // Every run on the task answers under the policy, on its one volume, never the task's owner-context volume.
  expect(runs.map((r) => r.policy_id)).toEqual([p.id, p.id, p.id]);
  expect(new Set(runs.map((r) => String(r.volume))).size).toBe(1);
  const ownerVolume = `ws-${createHash("sha256").update(`${x.ws}:${agent}:${task}`).digest("hex").slice(0, 12)}`;
  expect(String(runs[0]?.volume)).not.toBe(ownerVolume);
}, 60_000);

test("a bound run's lines are its own policy's, up to the ask it answers: asker holds its asks, conversation also the lines its claim holds", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await offer(agent);
  const mine = await policy(agent, { context: "asker" });
  const theirs = await policy(agent, { principal: who("U-other"), budget: { sender: `${ISSUER}:U-other`, conversation: "slack|T1|C1|1.0" } });
  const first = await ask({ text: "my question", policy: mine.id });
  // Someone else's words in the thread, held on this policy's claim.
  const held = await line("some context from a colleague", "U-colleague");
  await x.q("insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, state, events, policy_id, principal) values ($1, 'slack', 'slack|T1|C1|1.0', 'm', $2, 'filed', $3, $4, 'slack:T1:U-asker')", [x.ws, agent, [held.toString()], mine.id]);
  const claimHolds = (p: bigint) => x.q("update core.summon_claims set events = events || $2::bigint where policy_id = $1", [mine.id, p.toString()]);
  // Another principal's admitted ask, in the same conversation, under its own policy, and its edit held on this claim.
  const foreign = await ask({ text: "their question", principal: who("U-other"), policy: theirs.id });
  const message = String((await x.q("select message from core.asks where id = $1", [foreign.id]))[0]?.message);
  const edit = await line("their edited question", "U-other", message);
  // A line nobody admitted.
  await ask({ text: "an unadmitted line" });
  await claimHolds(edit);
  const later = await ask({ text: "my later question", policy: mine.id });
  const lines = (p: RequestPolicy, at: string | null) => x.tx(async (y) => (await loadOutsiderContext(y.tx, y.ws, p, { now: new Date(), ask: at })).lines.map((l) => l.text).join("\n"));
  const asker = await lines(mine, later.id);
  expect(asker).toContain("my question");
  expect(asker).toContain("my later question");
  expect(asker).not.toContain("some context from a colleague");
  const all = await lines({ ...mine, context: "conversation" }, later.id);
  expect(all).toContain("some context from a colleague");
  for (const t of [asker, all]) {
    expect(t).not.toContain("their question");
    expect(t).not.toContain("their edited question");
    expect(t).not.toContain("an unadmitted line");
  }
  // Every line is fenced as data.
  expect(all).toMatch(/MESSAGE/);
  // As of the ask it answers: a later one of the same policy is not yet there.
  const asOfFirst = await lines(mine, first.id);
  expect(asOfFirst).toContain("my question");
  expect(asOfFirst).not.toContain("my later question");
  // With no ask to answer, as of the context's own time: nothing logged after it, held lines included.
  expect((await x.tx((y) => loadOutsiderContext(y.tx, y.ws, { ...mine, context: "conversation" }, { now: new Date(0), ask: null }))).lines).toEqual([]);
}, 60_000);

test("an offer the agent no longer declares at the policy's version stops the bound run's context", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await offer(agent, { version: 2 });
  const p = await policy(agent);
  await expect(x.tx((y) => loadOutsiderContext(y.tx, y.ws, p, { now: new Date() }))).rejects.toThrow(/version 2/);
}, 60_000);

test("a requester_only capability is refused in a group and offered in a verified one-to-one; a team capability needs a team floor", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await offer(agent);
  const uses = [cap("svc.slots"), cap("svchttp.lookup", { release: "requester_only" }), cap("svc.book", { tier: "team" })];
  const group = await policy(agent, { uses, conversation: "slack|T1|G1|1.0" });
  const ga = await ask({ text: "in a group", conversation: "slack|T1|G1|1.0", policy: group.id });
  const dm = await policy(agent, { uses, conversation: "slack|T1|D1|1.0" });
  // The identity source verified the asker: only then is a direct message a one-to-one with them.
  await verified("U-asker");
  await ask({ text: "in a DM", conversation: "slack|T1|D1|1.0", policy: dm.id, direct: true });
  const tools = (p: RequestPolicy) => x.tx(async (y) => (await loadOutsiderContext(y.tx, y.ws, p, { now: new Date() })).tools);
  expect(await tools(group)).toEqual(["svc.slots", "core.task_close", "core.task_create", "core.task_block"]);
  expect(await tools(dm)).toEqual(["svc.slots", "svchttp.lookup", "core.task_close", "core.task_create", "core.task_block"]);
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, group))).toEqual({ floor: "anyone", oneToOne: false });
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, dm))).toEqual({ floor: "anyone", oneToOne: true });
  // A verification long past is no verification: the one-to-one lapses until the identity source looks again.
  await verified("U-asker", new Date(Date.now() - 365 * 86_400_000));
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, dm))).toEqual({ floor: "anyone", oneToOne: false });
  await verified("U-asker");
  // An unverified asker (mail) is never a one-to-one.
  const mail = await policy(agent, { uses, conversation: "mail|D2", principal: who("a@x.com", false), budget: { sender: "mail:a@x.com", conversation: "mail|D2" } });
  await ask({ text: "by mail", conversation: "mail|D2", principal: who("a@x.com", false), policy: mail.id, direct: true });
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, mail))).toEqual({ floor: "anyone", oneToOne: false });
  // The snapshot, when there is one, is the audience: the group's two people are both anyone.
  await members(group, ga.id, ["U-asker", "U-guest"], { whole: false });
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, group))).toEqual({ floor: "anyone", oneToOne: false });
  // A snapshot of the asker alone that does not say it is the whole readership (a public channel) is never a one-to-one.
  const lone = await policy(agent, { uses, conversation: "slack|T1|P1|1.0" });
  const la = await ask({ text: "in a public channel", conversation: "slack|T1|P1|1.0", policy: lone.id });
  await members(lone, la.id, ["U-asker"], { whole: false });
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, lone))).toEqual({ floor: "anyone", oneToOne: false });
  // The identity source saying the asker alone is the whole readership (a private conversation) makes it one.
  await x.q("update core.ask_audiences set whole = true where ask_id = $1", [la.id]);
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, lone))).toEqual({ floor: "anyone", oneToOne: true });
}, 60_000);

test("delivery needs a fresh members snapshot", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  const p = await policy(agent);
  const a = await ask({ text: "q", policy: p.id });
  expect((await deliver(p, reply({ ask: a.id }))).ok).toBe(false);
  await members(p, a.id, ["U-asker"], { at: new Date(Date.now() - AUDIENCE_FRESH_MS - 60_000) });
  expect(await deliver(p, reply({ ask: a.id }))).toMatchObject({ ok: false, why: expect.stringContaining("too long ago") });
  await x.q("update core.ask_audiences set fetched_at = now() where ask_id = $1", [a.id]);
  expect(await deliver(p, reply({ ask: a.id }))).toEqual({ ok: true });
}, 60_000);

test("a release from an earlier attempt of the same policy and one from a child are checked at delivery", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  const p = await policy(agent);
  const a = await ask({ text: "q", policy: p.id });
  await members(p, a.id, ["U-asker"]);
  await release(p, "anyone-1");
  expect(await deliver(p, reply({ ask: a.id }))).toEqual({ ok: true });
  // In a public channel the readers it does not list may read the reply: a release for named people never goes there.
  const pub = await policy(agent, { conversation: "slack|T1|P2|1.0" });
  const pa = await ask({ text: "q", conversation: "slack|T1|P2|1.0", policy: pub.id });
  await members(pub, pa.id, ["U-asker"], { whole: false });
  await release(pub, "pub-mine", { recipients: [`${ISSUER}:U-asker`] });
  expect((await deliver(pub, reply({ ask: pa.id }))).ok).toBe(false);
  // A team release an earlier attempt of this policy saw (a resumed session holds it): nobody here is verified team.
  await release(p, "team-earlier", { tier: "team", attempt: "earlier-attempt" });
  expect(await deliver(p, reply({ ask: a.id }))).toMatchObject({ ok: false, why: expect.stringContaining("for the team") });
  await x.q("delete from core.request_releases where id = 'team-earlier'");
  const child = await policy(agent, {}, p);
  await release(child, "team-child", { tier: "team" });
  expect(await deliver(p, reply({ ask: a.id }))).toMatchObject({ ok: false });
}, 60_000);

test("a recipient outside a release's named recipients refuses the reply, and a guest added before the claim refuses it", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  const p = await policy(agent);
  const a = await ask({ text: "what's on my calendar?", policy: p.id });
  await members(p, a.id, ["U-asker"]);
  await release(p, "mine", { recipients: [`${ISSUER}:U-asker`] });
  expect(await deliver(p, reply({ ask: a.id }))).toEqual({ ok: true });
  // Someone joined the conversation before the reply was claimed: the snapshot taken then names them.
  const later = await ask({ text: "and mine?", policy: p.id });
  await members(p, later.id, ["U-asker", "U-guest"]);
  // The reply to the first ask, still fresh on its own snapshot, is checked against the conversation as it is now.
  expect(await deliver(p, reply({ ask: a.id }))).toMatchObject({ ok: false, why: expect.stringContaining("U-guest") });
  expect((await deliver(p, reply({ ask: later.id }))).ok).toBe(false);
}, 60_000);

test("a mail reply's prepared recipients beyond the ask's are refused", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await x.q("insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, sends) values ($1, 'mailx', 'reply', 'destructive', false, 'reply', '{}', $2)", [x.ws, { verify: { format: "mime", recipient: [{ arg: "to", at: "To" }, { arg: "cc", at: "Cc" }] } }]);
  const p = await policy(agent, { conversation: "mail|T9", principal: who("a@x.com", false), budget: { sender: "mail:a@x.com", conversation: "mail|T9" } });
  const a = await ask({ text: "hello", conversation: "mail|T9", principal: who("a@x.com", false), policy: p.id });
  await members(p, a.id, ["a@x.com", "b@x.com"]);
  const mail = (args: unknown) => reply({ connection: "mailx", tool: "reply", ask: a.id, args });
  expect(await deliver(p, mail({ to: ["A@x.com"], cc: "b@x.com" }))).toEqual({ ok: true });
  expect(await deliver(p, mail({ to: ["a@x.com"], cc: ["evil@y.com"] }))).toMatchObject({ ok: false, why: expect.stringContaining("beyond") });
  // A release for the asker alone refuses the reply that also copies b@x.com, and passes one to the asker only.
  await release(p, "only-a", { recipients: [`${ISSUER}:a@x.com`] });
  expect((await deliver(p, mail({ to: ["a@x.com"], cc: ["b@x.com"] }))).ok).toBe(false);
  expect(await deliver(p, mail({ to: ["a@x.com"] }))).toEqual({ ok: true });
  // Before its preparation names the recipients, the reply may reach any of the ask's people: b@x.com refuses it.
  expect((await deliver(p, mail({ text: "hi" }))).ok).toBe(false);
}, 60_000);

test("an admitted outsider's mail reply, its audience read from the summoned mail, goes to exactly the ask's people", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await x.q("insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, sends) values ($1, 'google_workspace', 'gmail_summon_reply', 'destructive', false, 'reply', '{}', $2) on conflict do nothing", [x.ws, { verify: { format: "mime", recipient: [{ arg: "to", at: "To" }, { arg: "cc", at: "Cc" }] } }]);
  const conversation = "google_workspace|work|work@corp.com:ada@aidenhq.example|t1|gmail:work@corp.com:ada@aidenhq.example";
  const dana: Principal = { subject: { issuer: "google_workspace:work", id: "dana@ext.com" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
  const p = await policy(agent, { conversation, principal: dana, budget: { sender: "google_workspace:work:dana@ext.com", conversation } });
  const a = await ask({ text: "when can we meet?", conversation, principal: dana, policy: p.id });
  // What gmail_summon_audience answers for the summoning mail: its sender and Cc, people of mail only, never the whole readership.
  const person = (subject: string) => ({ subject, agent: false, member: false, guest: false, org: null, email: null, ns: "work" });
  const read = async (ref: string) => (ref === "google_workspace.gmail_summon_audience" ? { members: [person("dana@ext.com"), person("lee@ext.com")], complete: true, whole: false } : undefined);
  const deps = { store: x.core.store, now: () => new Date(), identityOf: () => undefined, audienceOf: (c: string) => (c === "google_workspace" ? "google_workspace.gmail_summon_audience" : undefined), read };
  expect(await refreshAudience(deps, x.ws, p, a.id)).toBe(true);
  const mail = (args: unknown) => reply({ connection: "google_workspace", tool: "gmail_summon_reply", ask: a.id, args });
  expect(await deliver(p, mail({ to: ["dana@ext.com"], cc: ["lee@ext.com"] }))).toEqual({ ok: true });
  expect(await deliver(p, mail({ to: ["dana@ext.com"], cc: ["zed@ext.com"] }))).toMatchObject({ ok: false, why: expect.stringContaining("beyond") });
}, 60_000);

test("a bound run is handed mid-run only inputs of its own policy's root: one with no policy waits", async () => {
  // The world's stub launcher leaves the box launching, its attempt waiting on it.
  const x = await start({ manualBoxes: true });
  const agent = await x.agent("helper");
  await offer(agent);
  const p = await policy(agent);
  const a = await ask({ text: "q", policy: p.id });
  const task = await x.tx((y) => createTask(y, { title: "A request", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: p.id, ask: a.id } }));
  const row = await until("the box waits", async () => (await x.q("select s.id, s.gen from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const caller = async () => {
    const c = await x.core.store.tx((tx) => sandboxCaller(tx, { id: SandboxId.parse(row.id), gen: Number(row.gen) }));
    if (!c?.ref) throw new Error("the box has no live attempt");
    return { ...c, ref: c.ref };
  };
  const inbox = x.core.agentInbox;
  if (!inbox) throw new Error("the core serves no agent inbox");
  const by = (id: string) => ({ kind: "connector" as const, connection: "slack", externalId: id, attestedOwner: false });
  const own = await x.tx((y) => comment(y, task, { body: "a follow-up", by: by("U-asker"), provenance: { policy: p.id, ask: null } }));
  // The owner's words carry no policy: they wait for the next run.
  await x.tx((y) => comment(y, task, { body: "the owner's words", by: x.owner }));
  await x.tx((y) => comment(y, task, { body: "a second follow-up", by: by("U-asker"), provenance: { policy: p.id, ask: null } }));
  const got = await inbox.next(await caller());
  expect(got?.map((c) => c.id)).toEqual([own]);
  // Handed as data, with nothing of the owner's (not even their name).
  expect(got?.[0]?.text).toContain("a follow-up");
  expect(got?.[0]?.text).not.toContain("Owner");
}, 60_000);

test("snapshots recorded at the same instant are read as one: the wider audience holds", async () => {
  const x = await start();
  const agent = await x.agent("helper");
  await offer(agent);
  await verified("U-asker");
  const uses = [cap("svchttp.lookup", { release: "requester_only" })];
  const p = await policy(agent, { uses });
  const theirs = await policy(agent, { principal: who("U-other"), budget: { sender: `${ISSUER}:U-other`, conversation: "slack|T1|C1|1.0" } });
  const a = await ask({ text: "mine", policy: p.id, direct: true });
  const b = await ask({ text: "theirs", principal: who("U-other"), policy: theirs.id });
  const at = new Date();
  await members(p, a.id, ["U-asker"], { at });
  await members(theirs, b.id, ["U-asker", "U-other"], { at });
  expect(await x.tx((y) => audienceFacts(y.tx, y.ws, p))).toEqual({ floor: "anyone", oneToOne: false });
  await release(p, "mine-only", { recipients: [`${ISSUER}:U-asker`] });
  expect((await deliver(p, reply({ ask: a.id }))).ok).toBe(false);
}, 60_000);
