import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId, UserId, WorkspaceId, type Actor, type AttemptRef, type Authority } from "../../src/kinds/index.ts";
import { admit, authorityOf, authorize, authorizeAgent, isOwnerPrincipal, lowest, recordPolicy, revokePolicies, type NewPolicy } from "../../src/policy/index.ts";
import type { Store } from "../../src/store/index.ts";
import { withDb } from "../harness.ts";
import { until } from "../until.ts";

const ownerId = UserId.parse(randomUUID());
const attempts = new Map<string, Authority>([["delegated-owner", "owner"], ["delegated-external", "external"]]);
const ctx = {
  userRole: (u: UserId) => (u === ownerId ? ("owner" as const) : ("member" as const)),
  attests: (c: string) => c === "attesting",
  attemptAuthority: (a: AttemptId) => attempts.get(a) ?? "external",
  scheduleAuthority: "owner" as const,
};
const connector = (connection: string): Actor => ({ kind: "connector", connection, externalId: "U1", attestedOwner: true });
const agent = (attempt: string): Actor => ({ kind: "agent", agent: AgentId.parse(randomUUID()), attempt: AttemptId.parse(attempt) });

test("external reply carries no owner authority", () => {
  expect(authorityOf(connector("slack"), ctx)).toBe("external");
  expect(isOwnerPrincipal(connector("slack"), ctx)).toBe(false);
  expect(authorityOf(connector("attesting"), ctx)).toBe("owner");
  expect(authorityOf({ kind: "user", user: UserId.parse(randomUUID()) }, ctx)).toBe("external");
  expect(authorityOf({ kind: "user", user: ownerId }, ctx)).toBe("owner");
  expect(isOwnerPrincipal(agent("delegated-owner"), ctx)).toBe(false);
  // The kernel's own actions carry no owner authority.
  expect(authorityOf({ kind: "system" }, ctx)).toBe("external");
});

test("mixed batch runs with the lowest authority", () => {
  expect(lowest(["owner", "external"])).toBe("external");
  expect(lowest(["owner", "owner"])).toBe("owner");
  expect(lowest([])).toBe("external");
});

test("delegation carries the delegator's authority", () => {
  expect(authorityOf(agent("delegated-owner"), ctx)).toBe("owner");
  expect(authorityOf(agent("delegated-external"), ctx)).toBe("external");
  const a = AgentId.parse(randomUUID());
  expect(admit({ task: { assignee: a, status: "open" }, agent: a, enabled: true })).toEqual({ kind: "admit" });
  for (const bad of [{ assignee: AgentId.parse(randomUUID()), status: "open" }, { assignee: a, status: "done" }])
    expect(admit({ task: bad, agent: a, enabled: true })).toMatchObject({ code: "stale_authority" });
  // A turned-off agent's input stays owed for when it is back: its own refusal says so.
  expect(admit({ task: { assignee: a, status: "open" }, agent: a, enabled: false })).toMatchObject({ code: "agent_off" });
});

const limits = { dayUsd: 1, monthUsd: 100 };
const uuid = () => randomUUID();

// A workspace with one agent running one attempt on its own open task, holding a grant on `chat.send`.
async function fixture(store: Store, o: { authority?: Authority; tool?: { access: string; needsOwner?: boolean } } = {}) {
  const ws = WorkspaceId.parse(uuid());
  const agent = AgentId.parse(uuid());
  const other = AgentId.parse(uuid());
  const task = TaskId.parse(uuid());
  const attempt = AttemptId.parse(uuid());
  const item = `work:${agent}:${task}:1`;
  await store.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    await tx.query("insert into core.agents (workspace_id, id, key, name, model) values ($1, $2, 'a', 'A', 'm'), ($1, $3, 'b', 'B', 'm')", [ws, agent, other]);
    await tx.query(
      `insert into core.tasks (workspace_id, id, number, title, assignee_agent_id, created_by, created_authority)
       values ($1, $2, 1, 't', $3, '{"kind":"system"}', 'owner')`,
      [ws, task, agent],
    );
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [ws, item, agent, task]);
    await tx.query(
      "insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 'k', $5, $6, 1)",
      [ws, attempt, agent, task, item, o.authority ?? "owner"],
    );
    await tx.query("insert into core.tools (workspace_id, connection, tool, access, needs_owner) values ($1, 'chat', 'send', $2, $3)", [ws, o.tool?.access ?? "write", o.tool?.needsOwner ?? false]);
    await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [ws, agent]);
  });
  const ref: AttemptRef = { ws, agent, task, attempt, fence: 1, authority: "owner" };
  return { ws, agent, other, task, attempt, item, ref };
}

const send = { connection: "chat", tool: "send" };
test("an owner-only tool needs owner authority, whatever the caller claims", async () => {
  const db = await withDb();
  try {
    const authorized = (f: Awaited<ReturnType<typeof fixture>>, ref: AttemptRef = f.ref) => db.store.tx((tx) => authorize(tx, ref, send, limits));
    expect(await authorized(await fixture(db.store, { authority: "external", tool: { access: "write", needsOwner: true } }))).toMatchObject({ kind: "refused", code: "needs_owner_authority" });
    const owned = await fixture(db.store, { authority: "owner", tool: { access: "write", needsOwner: true } });
    expect(await authorized(owned)).toEqual(expect.objectContaining({ kind: "allow", review: "none" }));
    // A disabled agent acts with no authority at all, even on the owner's own request.
    await db.store.tx((tx) => tx.query("update core.agents set enabled = false where workspace_id = $1 and id = $2", [owned.ws, owned.agent]));
    expect(await authorized(owned)).toMatchObject({ kind: "refused", code: "stale_authority" });
    // The attempt's stored authority is what holds: the caller's copy can never raise it.
    const f = await fixture(db.store, { authority: "external", tool: { access: "write", needsOwner: true } });
    expect(await authorized(f, { ...f.ref, authority: "owner" })).toMatchObject({ kind: "refused", code: "needs_owner_authority" });
  } finally {
    await db.drop();
  }
});

test("reversible writes need no review; a destructive one is reviewed", async () => {
  const db = await withDb();
  try {
    const authorized = (f: Awaited<ReturnType<typeof fixture>>) => db.store.tx((tx) => authorize(tx, f.ref, send, limits));
    expect(await authorized(await fixture(db.store, { tool: { access: "write", needsOwner: false } }))).toMatchObject({ kind: "allow", review: "none" });
    expect(await authorized(await fixture(db.store, { tool: { access: "destructive", needsOwner: false } }))).toMatchObject({ kind: "allow", review: "destructive" });
  } finally {
    await db.drop();
  }
});

test("authority to act is read fresh: fence, assignee, grant and unknown tools", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    const authorized = (ref: AttemptRef, call = send) => db.store.tx((tx) => authorize(tx, ref, call, limits));
    expect(await authorized(f.ref)).toMatchObject({ kind: "allow", review: "none", access: "write" });
    expect(await authorized({ ...f.ref, fence: 0 })).toMatchObject({ code: "stale_authority" });
    expect(await authorized({ ...f.ref, agent: f.other })).toMatchObject({ code: "stale_authority" });
    expect(await authorized(f.ref, { connection: "chat", tool: "delete_everything" })).toMatchObject({ code: "not_granted" });
    await db.store.tx((tx) => tx.query("delete from core.grants where workspace_id = $1", [f.ws]));
    expect(await authorized(f.ref)).toMatchObject({ code: "not_granted" });
    await db.store.tx((tx) => tx.query("update core.tasks set assignee_agent_id = $2 where workspace_id = $1", [f.ws, f.other]));
    expect(await authorized(f.ref)).toMatchObject({ code: "stale_authority" });
  } finally {
    await db.drop();
  }
});

test("a run checking its authority while its task is handed over waits for the hand-over and is refused, never deadlocked", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    let checked: Promise<unknown> | undefined;
    // A reassignment's order (the real one runs in the work flow's hand-over test): the task row, then the attempt it supersedes.
    await db.store.tx(async (tx) => {
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [f.ws, f.task]);
      // Settled at once, so a deadlock here is this test's failure, not an unhandled rejection.
      checked = db.store.tx((t) => authorize(t, f.ref, send, limits)).catch((err: unknown) => err);
      await until("the check waits on the hand-over", async () =>
        (await db.store.pool.query("select 1 from pg_locks l join pg_stat_activity s on s.pid = l.pid where s.datname = current_database() and not l.granted")).rowCount ? true : undefined,
      );
      await tx.query("update core.attempts set state = 'superseded' where workspace_id = $1 and id = $2", [f.ws, f.attempt]);
      await tx.query("update core.tasks set assignee_agent_id = $3 where workspace_id = $1 and id = $2", [f.ws, f.task, f.other]);
    });
    expect(await checked).toMatchObject({ kind: "refused", code: "stale_authority" });
  } finally {
    await db.drop();
  }
});

// The request step: no policy decides as before; under a bound policy only the bound reply passes (Lane 0's
// stub), a revoked one refuses, and a write's claim decides on the policy stored with the write, never the run's.
async function withPolicy(store: Store, f: Awaited<ReturnType<typeof fixture>>, kind: NewPolicy["kind"]) {
  return store.tx(async (tx) => {
    const p = await recordPolicy(tx, f.ws, { kind, provenance: kind === "background" ? "filing" : "claim", principal: { subject: { issuer: "slack:T1", id: "U9" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null }, agent: f.agent, offer: kind === "background" ? null : { name: "help", version: 1 }, uses: [], gate: "none", context: "conversation", conversation: `c:${kind}`, budget: { sender: "slack:T1:U9", conversation: `c:${kind}` } });
    await tx.query("update core.attempts set policy_id = $2 where workspace_id = $1 and id = $3", [f.ws, p.id, f.attempt]);
    return p;
  });
}

test("with no policy every check decides as before", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    const authorized = (call: { connection: string; tool: string; write?: { policy: string | null; ask: string | null; capabilityVersion: number | null } } = send) => db.store.tx((tx) => authorize(tx, f.ref, call, limits));
    expect(await authorized()).toMatchObject({ kind: "allow", review: "none", access: "write" });
    expect(await db.store.tx((tx) => authorizeAgent(tx, f.ws, { module: "m", agent: "a", of: ["1"] }, send, "owner", limits))).toMatchObject({ code: "not_granted" });
    // Background work keeps today's rules (Lane 0); a bound run is offered nothing but its reply.
    const bg = await withPolicy(db.store, f, "background");
    expect(await authorized()).toMatchObject({ kind: "allow" });
    const bound = await withPolicy(db.store, f, "service");
    expect(await authorized()).toMatchObject({ kind: "refused", code: "not_offered" });
    // A write's claim reads the policy stored with the write: one recorded under background work still holds.
    expect(await authorized({ ...send, write: { policy: bg.id, ask: null, capabilityVersion: null } })).toMatchObject({ kind: "allow" });
    expect(await authorized({ ...send, write: { policy: null, ask: null, capabilityVersion: null } })).toMatchObject({ kind: "allow" });
    // Revoked between intent and claim: the claim refuses.
    await db.store.tx((tx) => revokePolicies(tx, f.ws, { agent: f.agent }));
    expect(await authorized({ ...send, write: { policy: bound.id, ask: null, capabilityVersion: null } })).toMatchObject({ kind: "refused", code: "request_revoked" });
  } finally {
    await db.drop();
  }
});
