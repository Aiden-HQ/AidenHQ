import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { loadConfig } from "../../src/config/index.ts";
import { AgentId, AttemptId, TaskId, UserId, WorkspaceId, type Actor, type AttemptRef, type Authority } from "../../src/kinds/index.ts";
import { admit, authorityOf, authorize, check, isOwnerPrincipal, lowest, modelStep, PolicyRefused, type ModelAttempt, type PolicyInput } from "../../src/policy/index.ts";
import { openStore, type Store } from "../../src/store/index.ts";
import { withDb } from "../harness.ts";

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
  expect(admit({ assignee: a, agent: a, taskStatus: "open", enabled: true })).toEqual({ kind: "admit" });
  for (const bad of [{ assignee: AgentId.parse(randomUUID()) }, { taskStatus: "done" }])
    expect(admit({ assignee: a, agent: a, taskStatus: "open", enabled: true, ...bad })).toMatchObject({ code: "stale_authority" });
  // A turned-off agent's input stays owed for when it is back: its own refusal says so.
  expect(admit({ assignee: a, agent: a, taskStatus: "open", enabled: false })).toMatchObject({ code: "agent_off" });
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
const base: PolicyInput = {
  attempt: { state: "running", fence: 1, storedFence: 1 },
  task: { status: "open", assignee: AgentId.parse("00000000-0000-4000-8000-000000000001") },
  agent: AgentId.parse("00000000-0000-4000-8000-000000000001"),
  enabled: true,
  granted: true,
  tool: { access: "write", needsOwner: true },
  authority: "owner",
  spend: { spentDay: 0, spentMonth: 0, limitDay: 1, limitMonth: 100 },
};

test("an owner-only tool needs owner authority, whatever the caller claims", async () => {
  expect(check({ ...base, authority: "external" })).toMatchObject({ kind: "refused", code: "needs_owner_authority" });
  expect(check({ ...base, authority: "owner" })).toEqual({ kind: "allow", review: "none" });
  // A disabled agent acts with no authority at all, even on the owner's own request.
  expect(check({ ...base, enabled: false })).toMatchObject({ kind: "refused", code: "stale_authority" });
  const db = await withDb();
  try {
    // The attempt's stored authority is what holds: the caller's copy can never raise it.
    const f = await fixture(db.store, { authority: "external", tool: { access: "write", needsOwner: true } });
    const v = await db.store.tx((tx) => authorize(tx, { ...f.ref, authority: "owner" }, send, limits));
    expect(v).toMatchObject({ kind: "refused", code: "needs_owner_authority" });
  } finally {
    await db.drop();
  }
});

test("reversible writes need no review", () => {
  expect(check({ ...base, tool: { access: "write", needsOwner: false } })).toEqual({ kind: "allow", review: "none" });
  expect(check({ ...base, tool: { access: "destructive", needsOwner: false } })).toEqual({ kind: "allow", review: "destructive" });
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

// A journal like the engine's: a completed step returns its stored result, a thrown one is retried.
function journal() {
  const done = new Map<string, unknown>();
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    if (done.has(name)) return z.custom<T>().parse(done.get(name));
    const v = await fn();
    done.set(name, v);
    return v;
  };
  return step;
}
const attemptOf = (f: Awaited<ReturnType<typeof fixture>>, step: ModelAttempt["step"]): ModelAttempt => ({
  ref: f.ref,
  item: f.item,
  step,
  effectKey: (name) => `${f.item}:${name}`,
});
const Out = z.object({ say: z.string() });
const ledger = async (store: Store, ws: WorkspaceId) => {
  const { rows } = await store.tx((tx) => tx.query("select status, usd::float8 as usd from core.ledger where workspace_id = $1 order by try", [ws]));
  return rows;
};

test("interrupted model call never leaves phantom spend", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    const step = journal();
    let calls = 0;
    const model = modelStep(db.store, attemptOf(f, step), { limits: () => limits });
    const call = async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      return { value: { say: "hi" }, receipt: { model: "m", costUsd: 0.05, tokens: {} } };
    };
    await expect(model("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toThrow("connection reset");
    expect(await model("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
    expect(await ledger(db.store, f.ws)).toEqual([{ status: "estimated", usd: 0.1 }, { status: "settled", usd: 0.05 }]);
    expect(await model("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
    // A fresh journal (a retry of the same work item) replays the stored output: no call, no reservation.
    expect(await modelStep(db.store, attemptOf(f, journal()), { limits: () => limits })("model#1", { schema: Out, estimateUsd: 0.1, call })).toEqual({ say: "hi" });
    expect(calls).toBe(2);
    expect(await ledger(db.store, f.ws)).toHaveLength(2);
  } finally {
    await db.drop();
  }
});

test("only an attempt that holds its task may spend", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    let calls = 0;
    const call = async () => (calls++, { value: { say: "hi" }, receipt: { model: "m", tokens: {} } });
    const stale = modelStep(db.store, { ...attemptOf(f, journal()), ref: { ...f.ref, fence: 0 } }, { limits: () => limits });
    await expect(stale("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toMatchObject({ code: "stale_authority" });
    const fresh = modelStep(db.store, attemptOf(f, journal()), { limits: () => limits });
    await expect(fresh("model#1", { schema: Out, estimateUsd: -5, call })).rejects.toThrow("estimate");
    expect(calls).toBe(0);
  } finally {
    await db.drop();
  }
});

test("the limit is exact to the cent, and an invalid output still pays", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    await db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.1)", [f.ws]));
    const model = modelStep(db.store, attemptOf(f, journal()), { limits: () => ({ dayUsd: 0.3, monthUsd: 100 }) });
    const call = async () => ({ value: { say: "" }, receipt: { model: "m", costUsd: 0.2, tokens: {} } });
    await expect(model("model#1", { schema: z.object({ say: z.string().min(1) }), estimateUsd: 0.2, call })).rejects.toThrow();
    expect((await ledger(db.store, f.ws)).filter((r) => r.status === "settled").map((r) => r.usd)).toEqual([0.1, 0.2]);
  } finally {
    await db.drop();
  }
});

test("spend limit refuses before the call", async () => {
  const db = await withDb();
  try {
    const f = await fixture(db.store);
    await db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.95)", [f.ws]));
    let calls = 0;
    const model = modelStep(db.store, attemptOf(f, journal()), { limits: () => limits });
    const call = async () => {
      calls += 1;
      return { value: { say: "hi" }, receipt: { model: "m", tokens: {} } };
    };
    await expect(model("model#1", { schema: Out, estimateUsd: 0.1, call })).rejects.toBeInstanceOf(PolicyRefused);
    expect(calls).toBe(0);
    expect(await db.store.tx((tx) => authorize(tx, f.ref, send, { dayUsd: 0.95, monthUsd: 100 }))).toMatchObject({ code: "spend_limit" });
  } finally {
    await db.drop();
  }
});

test("two reservations racing for the last spend overshoot by at most one call (ADR 0032)", async () => {
  const db = await withDb();
  const a = openStore(loadConfig({ DATABASE_URL: db.url }));
  const b = openStore(loadConfig({ DATABASE_URL: db.url }));
  try {
    const f = await fixture(db.store);
    await db.store.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 0.7)", [f.ws]));
    let calls = 0;
    let open = () => {};
    const barrier = new Promise<void>((r) => (open = r));
    const race = (store: Store, name: string) =>
      barrier.then(() =>
        modelStep(store, attemptOf(f, journal()), { limits: () => limits })(name, {
          schema: Out,
          estimateUsd: 0.2,
          call: async () => {
            calls += 1;
            return { value: { say: name }, receipt: { model: "m", costUsd: 0.2, tokens: {} } };
          },
        }),
      );
    const both = Promise.allSettled([race(a, "model#a"), race(b, "model#b")]);
    open();
    const out = await both;
    // No lock orders them: one or both pass, and a refused one is refused by the limit.
    expect(calls).toBeGreaterThanOrEqual(1);
    for (const o of out) if (o.status === "rejected") expect(o.reason).toBeInstanceOf(PolicyRefused);
    const total = (await ledger(db.store, f.ws)).reduce((s, r) => s + z.number().parse(r.usd), 0);
    expect(total).toBeLessThanOrEqual(1 + 0.2 + 1e-9);
  } finally {
    await Promise.all([a.close(), b.close()]);
    await db.drop();
  }
});
