import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cutoverPart, githubDoubtFacts, importObligations, openGate, pgDumpSchema, postReport, settleDoubts, type DoubtFacts, type PullFact, type PullState, type StepCtx } from "../../src/cutover/index.ts";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { assign, block } from "../../src/work/index.ts";
import type { Executor, ReviewHook, ToolPorts } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

setDefaultTimeout(30_000);
const KERNEL = "data/kernel/kernel.db";
const NOTIFY = "data/modules/owner-channel/notify/notify.sqlite";
const BOARD = "data/board/board.sqlite";
const LANE = "data/modules/chat-lane/lane/lane.sqlite";
const SIGNED = "hello\n\nSent by ada from [AidenHQ](https://aidenhq.ai)";

type Setup = { w: World; mini: LegacyMini; ctx: StepCtx; ada: AgentId; task: TaskId; calls: unknown[]; reopen(): Promise<void> };
let open: Setup | undefined;
afterEach(async () => {
  open?.mini.close();
  await open?.w.close();
  open = undefined;
});

// A held core with one agent that may send through `chat.send`, one legacy task, and synthetic legacy stores.
async function setup(o: { ports?: ToolPorts; review?: ReviewHook } = {}): Promise<Setup> {
  const calls: unknown[] = [];
  const executor: Executor = { execute: async (c) => (calls.push(c.args), { outcome: "delivered", result: { id: "m1" } }) };
  let opened = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w = await world({ parts: { cutover: cutoverPart }, reopen: { whenOpen: () => gate, isOpen: () => opened }, executor, review: o.review ?? (async () => ({ decision: "approve", reason: "fine" })), ...(o.ports ? { tools: o.ports } : {}) });
  const ada = await w.agent("ada");
  await w.q("insert into core.tools (workspace_id, connection, tool, access, signs) values ($1, 'chat', 'send', 'write', 'text')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, ada]);
  // The core's own bot post: the tool a legacy `slack.post` record stands for.
  await w.q("insert into core.tools (workspace_id, connection, tool, access, signs) values ($1, 'slack_bot', 'slack_post', 'write', 'text')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_bot', 'slack_post')", [w.ws, ada]);
  const task = await w.task(ada, { title: "legacy task" });
  await w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2), ($1, 'agent', 'pc-ada', $3)", [w.ws, task, ada]);
  const mini = buildLegacyMini({ stores: [KERNEL, BOARD, LANE, NOTIFY] });
  const ctx: StepCtx = {
    store: w.core.store,
    owner: w.db.owner,
    ws: w.ws,
    src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: w.db.url },
    stage: "tail",
    now: () => new Date(),
    dumpSchema: pgDumpSchema,
    settings: createSettings(w.core.store, NO_MODULES),
    work: { engine: w.core.engine, now: () => new Date(), attests: () => false },
    writes: w.core.writes,
  };
  const reopen = async () => {
    opened = true;
    release();
    await until("the core opens", async () => (await w.core.pass(), true));
  };
  open = { w, mini, ctx, ada, task, calls, reopen };
  return open;
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
type Rec = { id: string; state: string; kind?: string; args?: unknown; account?: string; requester?: object; decided_by?: string; created?: string; task?: string; outcome?: string };
const rec = (s: Setup, r: Rec) =>
  s.mini.insert(KERNEL, "records", {
    id: r.id, kind: r.kind ?? "chat.send", module: "chat", args: JSON.stringify(r.args ?? { text: SIGNED }), targets: JSON.stringify(r.account ? { account: r.account } : {}), executor: "{}", policy: "p", digest: "d", tier: 1, panel: 0, card: "{}",
    requester: JSON.stringify(r.requester ?? { kind: "run", agent: "pc-ada", key: "ada" }), task: r.task ?? "pc-task", state: r.state, outcome: r.outcome === undefined ? null : JSON.stringify({ ok: false, text: r.outcome }), decided_by: r.decided_by ?? null, via: r.state === "approved" ? "board" : null,
    created_at: r.created ?? ago(1), updated_at: r.created ?? ago(1),
  });
const writeOf = async (s: Setup, id: string) => (await s.w.q("select * from core.writes where origin->>'legacy' = $1", [id]))[0];
const settleUnknowns = (s: Setup, facts: DoubtFacts = {}) => settleDoubts({ store: s.w.core.store, writes: s.w.core.writes, work: s.ctx.work!, facts });
const itemsOf = (s: Setup) => s.w.q("select t.id, t.body, t.status from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id join cutover.obligations o on o.workspace_id = t.workspace_id and o.task_id = t.id and o.disposition = 'imported' and o.key like 'import:uncertain-task%' where m.marker = 'import:uncertain' order by t.number");

describe("cutover effects", () => {
  test("claimed legacy writes import unknown, are never resent, and one settlement pass makes one owner item", async () => {
    const s = await setup();
    rec(s, { id: "r1", state: "claimed", kind: "github.pr", args: { repo: "acme/app", number: 7 } });
    for (const id of ["r2", "r3"]) rec(s, { id, state: "claimed" });
    rec(s, { id: "r4", state: "unknown" });
    await importObligations(s.ctx);
    for (const id of ["r1", "r2", "r3", "r4"]) {
      const w = await writeOf(s, id);
      expect([w.state, w.wait_task]).toEqual(["unknown", null]);
    }
    // One owner item lists every uncertain write; no `Confirm whether` self-task exists for any of them.
    expect(await s.w.q("select 1 from core.tasks where title like 'Confirm whether%'")).toEqual([]);
    // The import itself files none: only what no proof settles reaches the owner.
    expect(await itemsOf(s)).toEqual([]);
    // A marker an agent set on its own task is not the kernel's summary.
    const agentTask = await s.w.task(s.ada, { title: "Agent's own uncertain marker" });
    await s.w.q("update core.tasks set body = 'Agent note' where id = $1", [agentTask]);
    await s.w.q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'import:uncertain', $2)", [s.w.ws, agentTask]);
    expect(await settleUnknowns(s)).toEqual({ settled: 0, kept: 4 });
    const owner = await s.w.q("select t.id, t.status, t.assignee_user_id, t.labels from core.tasks t join core.task_markers m on m.task_id = t.id join cutover.obligations o on o.workspace_id = t.workspace_id and o.task_id = t.id and o.disposition = 'imported' and o.key like 'import:uncertain-task%' where m.marker = 'import:uncertain'");
    expect(owner).toHaveLength(1);
    expect(owner[0]).toMatchObject({ status: "open", assignee_user_id: s.w.ownerId, labels: ["needs-response"] });
    const [item] = await itemsOf(s);
    for (const id of ["r1", "r2", "r3", "r4"]) {
      expect(item.body).toContain(`legacy record ${id}`);
      // Each entry opens its exact stored request (and its owner-only resolve) whatever its place in Decisions.
      expect(item.body).toContain(`#/approvals/${(await writeOf(s, id)).id}`);
    }
    // The request itself stays on the owner-only card: it is never copied into a task any agent can read.
    expect(item.body).not.toContain("acme/app");
    expect(await s.w.q("select status, body from core.tasks where id = $1", [agentTask])).toEqual([{ status: "open", body: "Agent note" }]);
    // An owner's note outside the generated list survives a refresh.
    await s.w.q("update core.tasks set body = body || '\n\nOwner note: checked on Monday' where id = $1", [owner[0].id]);
    // A second settlement pass reuses the open item and lists each record once.
    expect(await settleUnknowns(s)).toEqual({ settled: 0, kept: 4 });
    expect(await itemsOf(s)).toHaveLength(1);
    expect((await itemsOf(s))[0]?.body).toContain("Owner note: checked on Monday");
    expect(await s.w.q("select 1 from core.tasks where title like 'Confirm whether%'")).toEqual([]);
    await s.reopen();
    await s.w.core.pass();
    expect(s.calls).toEqual([]);
    // A single record's outcome is still the owner's to settle; the write stays unknown until then and sends nothing.
    const w = await writeOf(s, "r1");
    await s.w.tx((x) => s.w.core.writes.resolveUnknown(x.tx, x.ws, w.id, "failed", { user: s.w.ownerId }));
    expect((await writeOf(s, "r1")).state).toBe("failed");
    const [report] = await s.w.q("select body from core.comments where task_id = $1 and kind = 'notice' order by at desc limit 1", [s.task]);
    expect(report.body).toContain("It was not sent");
    expect(report.body).toContain(`${w.connection}.${w.tool}`);
    expect(s.calls).toEqual([]);
  });

  test("a record the reviewer had not decided is reviewed by the AI on resume", async () => {
    const s = await setup();
    rec(s, { id: "rv", state: "review" });
    await importObligations(s.ctx);
    const w = await writeOf(s, "rv");
    expect(w.state).toBe("intent");
    expect(await s.w.q("select 1 from core.decisions where write_id = $1", [w.id])).toEqual([]);
    await s.reopen();
    await until("sent after the AI approved", async () => (await writeOf(s, "rv")).state === "delivered");
    expect(s.calls).toHaveLength(1);
  });

  test("a review that escalates asks the owner, and a rejection sends nothing", async () => {
    const s = await setup({ review: async (r) => (r.write.args as { text: string }).text.includes("no") ? { decision: "reject", reason: "no" } : { decision: "escalate", reason: "unsure" } });
    rec(s, { id: "e", state: "review" });
    rec(s, { id: "n", state: "review", args: { text: `no\n\nSent by ada from [AidenHQ](https://aidenhq.ai)` } });
    await importObligations(s.ctx);
    await s.reopen();
    await until("asked and rejected", async () => (await writeOf(s, "e")).state === "awaiting_decision" && (await writeOf(s, "n")).state === "refused");
    expect((await s.w.q("select state from core.decisions where write_id = $1", [(await writeOf(s, "e")).id]))[0].state).toBe("pending");
    expect(s.calls).toEqual([]);
  });

  test("pending card stays the owner's", async () => {
    const s = await setup();
    rec(s, { id: "r2", state: "owner" });
    await importObligations(s.ctx);
    const w = await writeOf(s, "r2");
    const [dec] = await s.w.q("select id, state, digest from core.decisions where write_id = $1", [w.id]);
    expect([w.state, dec.state]).toEqual(["awaiting_decision", "pending"]);
    await s.reopen();
    const decide = (digest: string) => s.w.tx((x) => s.w.core.writes.decide(x.tx, x.ws, dec.id, { digest, decision: "approve", by: { user: s.w.ownerId }, via: "board" }));
    expect(await decide("wrong")).toMatchObject({ kind: "refused", code: "digest_mismatch" });
    expect(s.calls).toEqual([]);
    expect(await decide(dec.digest)).toMatchObject({ state: "approved" });
    await until("one send", async () => s.calls.length === 1);
    await until("delivered", async () => (await writeOf(s, "r2")).state === "delivered");
  });

  test("approved record sends once on reopen", async () => {
    const s = await setup();
    rec(s, { id: "r3", state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    await importObligations(s.ctx);
    expect(s.calls).toEqual([]);
    expect((await s.w.q("select count(*)::int n from core.writes where origin->>'legacy' = 'r3'"))[0].n).toBe(1);
    await s.reopen();
    await until("delivered", async () => (await writeOf(s, "r3")).state === "delivered");
    await importObligations(s.ctx);
    await s.reopen();
    expect(s.calls).toHaveLength(1);
  });

  test("changed request needs a fresh decision", async () => {
    // The ports rewrite the arguments, as a changed tool would; an account and an expiry differ in the other cases.
    const s = await setup({ ports: { prepare: async (_ref, c) => ({ args: { text: `${(c.args as { text: string }).text} (edited)` } }), read: async () => ({ kind: "failed", error: "none" }) } });
    rec(s, { id: "a", state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    for (const id of ["a"]) {
      const w = await writeOf(s, id);
      const [dec] = await s.w.q("select state from core.decisions where write_id = $1", [w.id]);
      expect([id, w.state, dec.state]).toEqual([id, "awaiting_decision", "pending"]);
      expect(w.origin.request.carried !== true).toBe(true);
    }
    await s.reopen();
    expect(s.calls).toEqual([]);
  });

  test("a card past its legacy week is not revived", async () => {
    const s = await setup();
    rec(s, { id: "old", state: "review", created: ago(9) });
    await importObligations(s.ctx);
    expect(await s.w.q("select 1 from core.writes where origin->>'legacy' = 'old'")).toEqual([]);
  });

  test("carried approval expires at the claim", async () => {
    const s = await setup();
    rec(s, { id: "e1", state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    expect((await writeOf(s, "e1")).state).toBe("intent");
    // The deadline passes after the import and before the claim.
    await s.w.q("update core.decisions set expires_at = now() - interval '1 second' where write_id = $1", [(await writeOf(s, "e1")).id]);
    await s.reopen();
    await until("the owner is asked again", async () => (await writeOf(s, "e1")).state === "awaiting_decision");
    expect(s.calls).toEqual([]);
    expect((await s.w.q("select state from core.decisions where write_id = $1", [(await writeOf(s, "e1")).id]))[0].state).toBe("pending");
  });

  test("an ordinary connection write is unwrapped, and a bound revision needs a fresh decision", async () => {
    const s = await setup();
    const env = (extra: object) => ({ connection: "chat", tool: "send", arguments: { text: SIGNED }, ...extra });
    rec(s, { id: "c1", kind: "conn.tool", args: env({}), state: "approved", decided_by: "account:owner" });
    rec(s, { id: "c2", kind: "conn.tool", args: env({ revision: "r7" }), state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    expect([(await writeOf(s, "c1")).connection, (await writeOf(s, "c1")).tool, (await writeOf(s, "c1")).state]).toEqual(["chat", "send", "intent"]);
    expect((await writeOf(s, "c2")).state).toBe("awaiting_decision");
  });

  test("a legacy write kind lands on the core tool it stands for, and an owner card stays asked", async () => {
    const s = await setup();
    rec(s, { id: "k1", kind: "slack.post", state: "owner", args: { channel: "C0123456", text: SIGNED, agent: "ada" } });
    // The same call filed as an ordinary connection write names the legacy connection the core moved.
    rec(s, { id: "k2", kind: "conn.tool", state: "approved", decided_by: "account:owner", args: { connection: "slack_live", tool: "slack_post", arguments: { text: SIGNED } } });
    await importObligations(s.ctx);
    expect([(await writeOf(s, "k1")).connection, (await writeOf(s, "k1")).tool, (await writeOf(s, "k1")).state]).toEqual(["slack_bot", "slack_post", "awaiting_decision"]);
    expect([(await writeOf(s, "k2")).connection, (await writeOf(s, "k2")).tool, (await writeOf(s, "k2")).state]).toEqual(["slack_bot", "slack_post", "intent"]);
    expect((await writeOf(s, "k2")).origin.request.carried).toBe(true);
    // The planner's own `agent` field is not the tool's argument.
    expect((await writeOf(s, "k1")).args).toEqual({ channel: "C0123456", text: SIGNED });
  });

  test("a fleet operation or Slack note still waiting is asked for again, not resumed", async () => {
    const s = await setup();
    rec(s, { id: "f1", kind: "kernel.fleet_op", state: "owner", args: { op: "restart_service", target: "x", reason: "r" } });
    rec(s, { id: "f2", kind: "slack.memory", state: "review", args: { channel: "C0123456", note: "n", agent: "ada" } });
    await importObligations(s.ctx);
    expect(await writeOf(s, "f1")).toBeUndefined();
    expect(await writeOf(s, "f2")).toBeUndefined();
    const notices = await s.w.q("select body from events.log where source = 'import' and source_id in ('write:f1', 'write:f2')");
    expect(JSON.stringify(notices)).toContain("again");
  });

  test("a send that may have gone out keeps its legacy arguments for the owner to read", async () => {
    const s = await setup();
    const args = { action: "send", chat_id: "-100123", text: SIGNED, agent: "ada", chat_title: "Ops" };
    rec(s, { id: "d1", kind: "telegram.send", state: "claimed", args });
    await importObligations(s.ctx);
    const w = await writeOf(s, "d1");
    expect([w.connection, w.tool, w.state, w.args]).toEqual(["telegram_account", "telegram_send", "unknown", args]);
  });

  test("a kind left behind is dropped with its reason told to the owner, and a finished one is still history", async () => {
    const s = await setup();
    rec(s, { id: "g1", kind: "github.push", state: "owner" });
    rec(s, { id: "g2", kind: "github.push", state: "done" });
    await importObligations(s.ctx);
    expect(await writeOf(s, "g1")).toBeUndefined();
    const notices = await s.w.q("select body from events.log where source = 'import' and source_id = 'write:g1'");
    expect(JSON.stringify(notices)).toContain("bound to a legacy workspace");
    expect((await writeOf(s, "g2")).state).toBe("delivered");
  });

  test("a send legacy settled as failed with an unknown outcome imports unknown, never failed or resent", async () => {
    const s = await setup();
    rec(s, { id: "u1", state: "failed", outcome: "outcome unknown: chat didn't answer in time (it may have run; it is not sent again)" });
    rec(s, { id: "u2", state: "failed", outcome: "chat refused the message" });
    await importObligations(s.ctx);
    expect((await writeOf(s, "u1")).state).toBe("unknown");
    expect((await writeOf(s, "u2")).state).toBe("failed");
    expect(await itemsOf(s)).toEqual([]);
    expect(await settleUnknowns(s)).toEqual({ settled: 0, kept: 1 });
    // The uncertain one is listed on the one owner item, linked to a card that offers the owner-only resolution; no self-task waits.
    const w1 = await writeOf(s, "u1");
    expect(w1.wait_task).toBeNull();
    const [item] = await itemsOf(s);
    expect(item.body).toContain(`#/approvals/${w1.id}`);
    await s.reopen();
    await s.w.core.pass();
    expect(s.calls).toEqual([]);
    expect((await writeOf(s, "u1")).state).toBe("unknown");
    await s.w.tx((x) => s.w.core.writes.resolveUnknown(x.tx, x.ws, w1.id, "delivered", { user: s.w.ownerId }));
    expect((await writeOf(s, "u1")).state).toBe("delivered");
    const [report] = await s.w.q("select body from core.comments where task_id = $1 and kind = 'notice' order by at desc limit 1", [s.task]);
    expect(report.body).toContain("It was sent.");
  });

  test("an approval by the reviewer is reviewed again, and an uncertain delivery survives a vanished tool", async () => {
    const s = await setup();
    rec(s, { id: "rv2", state: "approved", decided_by: "reviewer:ai" });
    rec(s, { id: "gone", state: "claimed", kind: "old.thing" });
    await importObligations(s.ctx);
    const [dec] = await s.w.q("select 1 from core.decisions where write_id = $1", [(await writeOf(s, "rv2")).id]);
    expect(dec).toBeUndefined();
    expect((await writeOf(s, "rv2")).origin.request.plan).toBe("review");
    await s.reopen();
    // The AI reviews it (it approves in this world), and only then is it sent.
    await until("sent after review", async () => (await writeOf(s, "rv2")).state === "delivered");
    expect(s.calls).toHaveLength(1);
    expect((await writeOf(s, "gone")).state).toBe("unknown");
  });

  test("kernel records are never carried", async () => {
    const s = await setup();
    const kernel = { kind: "kernel", agent: "", key: "", name: "the release updater", roles: [] };
    rec(s, { id: "k1", state: "owner", requester: kernel });
    rec(s, { id: "k2", state: "unknown", requester: kernel });
    await importObligations(s.ctx);
    expect(await s.w.q("select 1 from core.writes where origin->>'legacy' in ('k1', 'k2')")).toEqual([]);
    expect(await s.w.q("select legacy_state, disposition from cutover.obligations where key like 'import:kernel:%' order by key")).toEqual([
      { legacy_state: "records.owner", disposition: "history" },
      { legacy_state: "records.unknown", disposition: "reconcile" },
    ]);
    expect((await s.w.q("select 1 from events.log where kind = 'notice.owner'")).length).toBe(1);
    // Claimed at the drain's end (an executor that died with the kernel, a fleet op queued behind the apply lock): reconciled as
    // unknown, but kept under its legacy state so the census and verification still agree.
    rec(s, { id: "k3", state: "claimed", requester: kernel });
    await importObligations(s.ctx);
    expect(await s.w.q("select legacy_state, disposition from cutover.obligations where key = 'import:kernel:k3'")).toEqual([{ legacy_state: "records.claimed", disposition: "reconcile" }]);
  });

  test("stale authority still refused", async () => {
    const s = await setup();
    rec(s, { id: "r5", state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    await s.w.q("update core.tasks set status = 'cancelled' where id = $1", [s.task]);
    await s.reopen();
    await until("the self-task finishes", async () => (await s.w.q("select 1 from core.attempts a join core.writes x on x.wait_task = a.task_id where x.origin->>'legacy' = 'r5' and a.state <> 'running'")).length > 0);
    expect(s.calls).toEqual([]);
    expect((await writeOf(s, "r5")).state).toBe("intent");
  });

  test("an approved imported write is never sent by another agent that holds its self-task", async () => {
    const s = await setup();
    const bob = await s.w.agent("bob");
    await s.w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [s.w.ws, bob]);
    rec(s, { id: "r6", state: "approved", decided_by: "account:owner" });
    await importObligations(s.ctx);
    const w = await writeOf(s, "r6");
    // The self-task changes hands before it runs: bob, who is granted the tool, would run it.
    await s.w.tx((t) => assign(t, w.wait_task, { to: { agent: bob }, by: s.w.owner, authority: "owner" }));
    await s.reopen();
    await until("the self-task's attempt ends", async () => (await s.w.q("select 1 from core.attempts a where a.task_id = $1 and a.agent_id = $2 and a.state <> 'running'", [w.wait_task, bob])).length > 0);
    // Bob's attempt reached the write and was refused for authority, not lost on the way.
    expect((await s.w.q("select state from core.attempts where task_id = $1 and agent_id = $2", [w.wait_task, bob])).map((r) => r.state)).toEqual(["done"]);
    expect((await s.w.q("select 1 from core.comments where task_id = $1 and kind = 'notice' and body like '%(stale_authority)%'", [w.task_id])).length).toBe(1);
    expect(s.calls).toEqual([]);
    expect((await writeOf(s, "r6")).state).toBe("intent");
  });

  test("owed wakes keep their time and every obligation has a disposition", async () => {
    const s = await setup();
    const at = Date.now();
    s.mini.insert(KERNEL, "wakes", { key: "w1", task: "pc-task", agent: "pc-ada", cause: "owner asked", at, state: "claimed", job: null, until: null });
    s.mini.insert(KERNEL, "wakes", { key: "w2", task: "pc-task", agent: "pc-ada", cause: "hold:pc-task", at, state: "open", until: at + 86_400_000 });
    s.mini.insert(KERNEL, "wakes", { key: "w3", task: "pc-task", agent: "pc-ada", cause: "done", at, state: "done" });
    s.mini.insert(KERNEL, "wait_holds", { task: "pc-task", agent: "pc-ada", until: at + 86_400_000, at });
    s.mini.insert(KERNEL, "owner_notify", { id: 1, msg: JSON.stringify({ kind: "alert", text: "heads up" }), at, taken: null });
    s.mini.insert(BOARD, "scheduled_moves", { issue_id: "pc-task", date: "2026-12-20", bucket: "today", position: "1", created_at: "x", parked: 1 });
    s.mini.insert(BOARD, "scheduled_moves", { issue_id: "pc-other", date: "2026-12-21", bucket: "backlog", position: "1", created_at: "x", parked: 1 });
    await importObligations(s.ctx);
    await importObligations(s.ctx);
    expect((await s.w.q("select why from cutover.report where kind = 'scheduled-move'")).length).toBe(0);
    const [timed] = await s.w.q("select due_at from core.wakes where key = 'import:wake:w2'");
    expect(timed.due_at.getTime()).toBeGreaterThan(Date.now() + 80_000_000);
    expect((await s.w.q("select 1 from core.wakes where key = 'import:wake:w1'")).length).toBe(1);
    expect((await s.w.q("select plan_on::text p from core.tasks where id = $1", [s.task]))[0].p).toBe("2026-12-20");
    const rows = await s.w.q("select disposition, legacy_state from cutover.obligations order by key");
    expect(rows.every((r) => r.disposition !== null)).toBe(true);
    expect(rows.map((r) => r.legacy_state).sort()).toEqual(["owner_notify.unsent", "scheduled_moves", "scheduled_moves", "wait_holds", "wakes.claimed", "wakes.open"]);
  });

  test("chat obligations become reminders on the chat, never early", async () => {
    const s = await setup();
    const chat = await s.w.task(s.ada, { title: "chat" });
    await channelChat(s.w.q, s.ada, chat);
    s.mini.insert(LANE, "lane_wakes", { agent: "ada", due_at: Date.now() + 86_400_000, note: "call back", task: null, created_at: 1, fired_at: null, done_at: null });
    s.mini.insert(LANE, "lane_owed", { agent: "ada", kind: "deliver", ask: "9am digest", due_at: Date.now() + 86_400_000, created_at: 1, done_at: null, task: null } as never);
    s.mini.insert(LANE, "lane_owed", { agent: "ada", kind: "deliver", ask: "already due", due_at: Date.now() - 1000, created_at: 1, done_at: null, task: null } as never);
    await importObligations(s.ctx);
    // A scheduled message keeps its time; one already due is told now.
    const [timed] = await s.w.q("select due_at from core.wakes where note like '%9am digest'");
    expect(timed.due_at.getTime()).toBeGreaterThan(Date.now() + 80_000_000);
    expect((await s.w.q("select 1 from events.log where kind = 'notice.owner' and body->>'text' = 'already due'")).length).toBe(1);
    const [self] = await s.w.q("select parent_id, due from (select t.parent_id, p.due_at due from core.tasks t join core.pending p on p.task_id = t.id where t.title like 'call back%') x");
    expect(self.parent_id).toBe(chat);
    expect(self.due.getTime()).toBeGreaterThan(Date.now() + 80_000_000);
  });

  test("messages still queued in the owner channel become owner notices, once", async () => {
    const s = await setup();
    s.mini.insert(KERNEL, "channel_outbox", { id: 7, channel: "slack", from_channel: "telegram", text: "from the other channel", at: "x" });
    s.mini.insert(NOTIFY, "waiting", { id: 3, msg: JSON.stringify({ m: { kind: "alert", text: "the build is red" }, to: "slack", at: 1 }) });
    s.mini.insert(NOTIFY, "waiting", { id: 4, msg: "plain words, not an envelope" });
    s.mini.insert(NOTIFY, "waiting", { id: 5, msg: JSON.stringify({ m: { kind: "decision", text: "Ship it?" } }) });
    s.mini.insert(NOTIFY, "kv", { k: "digest:queue", v: JSON.stringify(["Release notes are ready", { text: "Two PRs merged", kind: "done" }]) });
    s.mini.insert(NOTIFY, "kv", { k: "digest:last", v: "2026-12-06" });
    for (let i = 0; i < 2; i++) expect(await importObligations(s.ctx)).toMatchObject({ legacy: 6, imported: 6 });
    const told = (await s.w.q("select source_id, body->>'kind' kind, body->>'text' text from events.log where kind = 'notice.owner' order by source_id")).map((r) => [r.source_id, r.kind, r.text]);
    expect(told).toEqual([
      ["channel_outbox:7", "info", "from the other channel"],
      ["digest:0", "done", "Release notes are ready"],
      ["digest:1", "done", "Two PRs merged"],
      ["waiting:3", "alert", "the build is red"],
      ["waiting:4", "info", "plain words, not an envelope"],
      ["waiting:5", "decision", "Ship it?"],
    ]);
    expect((await s.w.q("select legacy_state, disposition from cutover.obligations order by key")).map((r) => [r.legacy_state, r.disposition])).toEqual([["channel_outbox", "imported"], ["digest", "imported"], ["digest", "imported"], ["waiting", "imported"], ["waiting", "imported"], ["waiting", "imported"]]);
  });
  test("a wake or reminder more than a week past is history and listed; one within the week still runs", async () => {
    const s = await setup();
    const chat = await s.w.task(s.ada, { title: "chat" });
    await channelChat(s.w.q, s.ada, chat);
    const days = (n: number) => Date.now() - n * 86_400_000;
    s.mini.insert(KERNEL, "wakes", { key: "old", task: "pc-task", agent: "pc-ada", cause: "check the deploy", at: days(21), state: "open", job: null, until: days(21) });
    s.mini.insert(KERNEL, "wakes", { key: "recent", task: "pc-task", agent: "pc-ada", cause: "check again", at: days(2), state: "open", job: null, until: days(2) });
    s.mini.insert(LANE, "lane_wakes", { agent: "ada", due_at: days(21), note: "day check old", task: null, created_at: 1, fired_at: null, done_at: null });
    s.mini.insert(LANE, "lane_wakes", { agent: "ada", due_at: days(1), note: "day check recent", task: null, created_at: 1, fired_at: null, done_at: null });
    // An answer still owed is never expired, however late.
    s.mini.insert(LANE, "lane_owed", { agent: "ada", kind: "continue", ask: "finish the summary", due_at: days(21), created_at: 1, done_at: null, task: null } as never);
    await importObligations(s.ctx);
    await importObligations(s.ctx);
    expect((await s.w.q("select title from core.tasks where title like 'finish the summary%'")).length).toBe(1);
    expect((await s.w.q("select key from core.wakes where key like 'import:wake:%' order by key")).map((r) => r.key)).toEqual(["import:wake:recent"]);
    expect((await s.w.q("select title from core.tasks where title like 'day check%'")).map((r) => r.title)).toEqual(["day check recent"]);
    const report = await s.w.q("select kind, ref, why from cutover.report where kind in ('wake', 'reminder') order by kind");
    expect(report.map((r) => r.kind)).toEqual(["reminder", "wake"]);
    expect(report[1].why).toContain("check the deploy: it was due");
    expect((await s.w.q("select disposition from cutover.obligations where key = 'import:wake:old' or key like 'import:lane-wake:%'")).map((r) => r.disposition).sort()).toEqual(["history", "history", "imported"]);
  });

  describe("an import's delivery doubts", () => {
    // A pull request's history here is its head and the commits named "<head>~" before it (`contains`).
    const facts = (pulls: Record<string, PullState | PullFact>): DoubtFacts => ({ pull: async (repo, q) => { const f = pulls["number" in q ? `${repo}#${q.number}` : `${repo}:${q.branch}`] ?? "none"; return typeof f === "string" ? { state: f } : f; }, contains: async (_repo, sha, head) => sha === head || head === `${sha}~` });
    const settle = (s: Setup, f: DoubtFacts) => settleUnknowns(s, f);
    const doubt = (s: Setup, id: string, kind: string, args: unknown) => rec(s, { id, state: "unknown", kind, args });
    const stateOf = async (s: Setup, id: string) => (await writeOf(s, id)).state;
    test("a pull request that exists, a merge that happened and a closed task settle by proof; the rest stays the owner's", async () => {
      const s = await setup();
      const only = (branch: string) => ({ only: [{ repo: "o/r", branch, sha: "a".repeat(40) }] });
      doubt(s, "opened", "github.pr", only("made"));
      doubt(s, "never", "github.pr", only("lost"));
      doubt(s, "merged", "github.merge", { prs: [{ repo: "o/r", number: 7, head: "b".repeat(40) }] });
      doubt(s, "open-pr", "github.merge", { prs: [{ repo: "o/r", number: 8, head: "b".repeat(40) }] });
      doubt(s, "finished", "paperclip_tasks.task_finish", { comment: "done" });
      doubt(s, "other", "paperclip_tasks.task_comment", { body: "x" });
      // Merged, but at another head than the one the write was bound to: not this write's effect.
      doubt(s, "moved", "github.merge", { prs: [{ repo: "o/r", number: 9, head: "b".repeat(40) }] });
      doubt(s, "other-issue", "paperclip_tasks.task_finish", { issue: "WOR-99999", comment: "done" });
      // A pull request already on the branch whose head lacks this publish's commit, and a task closed without this finish's summary: no proof.
      doubt(s, "republished", "github.pr", only("old"));
      doubt(s, "closed-other", "paperclip_tasks.task_finish", { comment: "a summary that was never posted" });
      await importObligations(s.ctx);
      // No per-write delivery self-task is filed, and proof settlement runs before any owner item exists.
      expect(await s.w.q("select 1 from core.tasks where waiting_on->>'kind' = 'delivery'")).toEqual([]);
      expect(await itemsOf(s)).toEqual([]);
      await s.w.q("update core.tasks set status = 'done' where id = $1", [s.task]);
      await s.w.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, '{\"kind\":\"system\"}', 'external', 'done')", [s.w.ws, s.task]);
      expect(await settle(s, facts({ "o/r:made": { state: "merged", head: `${"a".repeat(40)}~` }, "o/r#7": { state: "merged", head: "b".repeat(40) }, "o/r#8": "open", "o/r#9": { state: "merged", head: "c".repeat(40) }, "o/r:old": { state: "open", head: "d".repeat(40) } }))).toEqual({ settled: 4, kept: 6 });
      expect(await Promise.all(["opened", "never", "merged", "open-pr", "finished", "other", "other-issue", "moved", "republished", "closed-other"].map((id) => stateOf(s, id)))).toEqual(["delivered", "unknown", "delivered", "failed", "delivered", "unknown", "unknown", "unknown", "unknown", "unknown"]);
      // Proof only resolves the write; no self-task is closed or woken, and the item lists only what remains unproven (no pull
      // request proves nothing: the branch push comes first and may have landed).
      expect(await s.w.q("select 1 from core.tasks where waiting_on->>'kind' = 'delivery'")).toEqual([]);
      for (const id of ["opened", "merged", "open-pr", "finished"]) expect((await writeOf(s, id)).wait_task).toBeNull();
      const [item] = await itemsOf(s);
      for (const id of ["never", "other", "moved", "other-issue", "republished", "closed-other"]) expect(item.body).toContain(`legacy record ${id}`);
      for (const id of ["opened", "merged", "open-pr", "finished"]) expect(item.body).not.toContain(`legacy record ${id}`);
      await s.w.q("update core.tasks set body = body || '\n\nOwner note: one left to check' where id = $1", [item.id]);
      // The system's proof is the write's outcome, never sent again.
      expect((await writeOf(s, "opened")).outcome).toMatchObject({ resolvedBy: "proof" });
      expect(s.calls).toEqual([]);
      expect(await settle(s, facts({}))).toEqual({ settled: 1, kept: 5 });
      const [after] = await itemsOf(s);
      expect(after.body).toContain(`#/approvals/${(await writeOf(s, "never")).id}`);
      expect(after.body).not.toContain(`#/approvals/${(await writeOf(s, "moved")).id}`);
      expect(after.body).toContain("Owner note: one left to check");
    });

    test("a task the write set, commented on or delegated settles by what the imported tasks show", async () => {
      const s = await setup();
      const long = "key: WOR-7731 · missed-wake · a failed run left the task in progress with nobody woken";
      // An imported task keeps its legacy number: `WOR-<n>` is task n, unless the import dropped company WOR.
      const other = await s.w.task(s.ada, { title: "another legacy task" });
      await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-other', $2)", [s.w.ws, other]);
      const n = (await s.w.q("select number from core.tasks where id = $1", [other]))[0].number;
      await s.w.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'company', 'PER', 'dropped: archived company', 'final')", [s.w.ws]);
      await s.w.q("update core.tasks set status = 'done' where id = $1", [other]);
      await s.w.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, '{\"kind\":\"system\"}', 'external', $3)", [s.w.ws, other, `${long}\n\nmore`]);
      await s.w.task(s.ada, { title: "Fix the wake", parent: s.task });
      doubt(s, "set", "paperclip_tasks.task_set_status", { issue: `WOR-${n}`, status: "done" });
      doubt(s, "set-other", "paperclip_tasks.task_set_status", { issue: `WOR-${n}`, status: "in_progress" });
      doubt(s, "said", "paperclip_tasks.task_comment", { body: long });
      doubt(s, "said-there", "paperclip_tasks.task_comment", { issue: `WOR-${n}`, body: long });
      doubt(s, "short", "paperclip_tasks.task_comment", { body: "ok" });
      doubt(s, "handed", "paperclip_tasks.task_delegate", { agent: "ada", title: "Fix the wake", description: "d" });
      doubt(s, "nowhere", "paperclip_tasks.task_delegate", { agent: "ada", title: "Never filed", description: "d" });
      // The same title handed to another agent, and a comment that also reopens: no proof of this write's whole effect.
      doubt(s, "handed-other", "paperclip_tasks.task_delegate", { agent: "bob", title: "Fix the wake", description: "d" });
      doubt(s, "reopened", "paperclip_tasks.task_comment", { issue: `WOR-${n}`, body: long, reopen: true });
      // A delegation that also made its parent wait: the child alone does not prove the wait.
      doubt(s, "handed-wait", "paperclip_tasks.task_delegate", { agent: "ada", title: "Fix the wake", description: "d", wait: true });
      doubt(s, "unknown-issue", "paperclip_tasks.task_set_status", { issue: "WOR-99999", status: "done" });
      // A dropped company's identifier names no task here, whatever its number.
      doubt(s, "dropped", "paperclip_tasks.task_set_status", { issue: `PER-${n}`, status: "done" });
      await importObligations(s.ctx);
      expect(await settle(s, facts({}))).toEqual({ settled: 4, kept: 8 });
      expect(await Promise.all(["set", "set-other", "said", "said-there", "short", "handed", "nowhere", "unknown-issue", "dropped", "handed-other", "reopened", "handed-wait"].map((id) => stateOf(s, id)))).toEqual(["delivered", "unknown", "delivered", "delivered", "unknown", "delivered", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"]);
    });

    test("a vendor that cannot be read leaves the doubt for the next pass, and a pass without a code host asks nothing", async () => {
      const s = await setup();
      doubt(s, "p", "github.pr", { only: [{ repo: "o/r", branch: "b", sha: "a".repeat(40) }] });
      await importObligations(s.ctx);
      expect(await itemsOf(s)).toEqual([]);
      const down: DoubtFacts = { pull: async () => { throw new Error("GitHub said 502"); } };
      expect(await settle(s, down)).toEqual({ settled: 0, kept: 1 });
      expect((await itemsOf(s))[0]?.status).toBe("open");
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      expect(await stateOf(s, "p")).toBe("unknown");
      expect(await settle(s, facts({ "o/r:b": { state: "open", head: "a".repeat(40) } }))).toEqual({ settled: 1, kept: 0 });
      expect((await itemsOf(s))[0]?.status).toBe("done");
    });

    test("an import proof settles every write with no self-task, so no owner item is filed", async () => {
      const s = await setup();
      const only = (branch: string) => ({ only: [{ repo: "o/r", branch, sha: "a".repeat(40) }] });
      doubt(s, "one", "github.pr", only("made"));
      doubt(s, "two", "github.pr", only("also"));
      doubt(s, "resumed", "github.pr", only("later"));
      await importObligations(s.ctx);
      expect(await itemsOf(s)).toEqual([]);
      // An imported approval that resumed and timed out is a new send, with its own delivery task, not a cutover doubt.
      await s.w.q("update core.writes set origin = jsonb_set(origin, '{request,plan}', '\"resume\"') where origin->>'legacy' = 'resumed'");
      expect(await settle(s, facts({ "o/r:made": { state: "open", head: "a".repeat(40) }, "o/r:also": { state: "open", head: "a".repeat(40) } }))).toEqual({ settled: 2, kept: 0 });
      for (const id of ["one", "two"]) expect(await writeOf(s, id)).toMatchObject({ state: "delivered", wait_task: null });
      expect(await writeOf(s, "resumed")).toMatchObject({ state: "unknown", wait_task: null });
      expect(await itemsOf(s)).toEqual([]);
    });

    test("an item whose end marker the owner deleted keeps one generated list", async () => {
      const s = await setup();
      doubt(s, "one", "chat.send", { text: SIGNED });
      await importObligations(s.ctx);
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      const [first] = await itemsOf(s);
      await s.w.q("update core.tasks set body = replace(body, '<!-- import:uncertain:end -->', '') where id = $1", [first.id]);
      await settle(s, {});
      const body = (await itemsOf(s))[0]?.body ?? "";
      expect(body.match(/import:uncertain:begin/g) ?? []).toHaveLength(1);
      expect(body.match(/legacy record one/g) ?? []).toHaveLength(1);
    });

    test("a closed item followed by a new unproven write files a fresh one", async () => {
      const s = await setup();
      doubt(s, "first", "chat.send", { text: SIGNED });
      await importObligations(s.ctx);
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      const [first] = await itemsOf(s);
      expect(first.status).toBe("open");
      const w1 = await writeOf(s, "first");
      await s.w.tx((x) => s.w.core.writes.resolveUnknown(x.tx, x.ws, w1.id, "delivered", { user: s.w.ownerId }));
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 0 });
      expect((await itemsOf(s))[0]?.status).toBe("done");
      doubt(s, "second", "chat.send", { text: SIGNED });
      await importObligations(s.ctx);
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      const items = await itemsOf(s);
      expect(items).toHaveLength(2);
      const open = items.filter((i) => i.status === "open");
      expect(open).toHaveLength(1);
      expect(open[0]?.id).not.toBe(first.id);
      expect(open[0]?.body).toContain(`#/approvals/${(await writeOf(s, "second")).id}`);
      expect(open[0]?.body).not.toContain(`#/approvals/${w1.id}`);
    });

    test("an item the owner closes while a doubt remains is filed again", async () => {
      const s = await setup();
      doubt(s, "kept", "chat.send", { text: SIGNED });
      await importObligations(s.ctx);
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      const [first] = await itemsOf(s);
      expect(first.status).toBe("open");
      // The owner dismisses the summary while the write's outcome is still unknown.
      await s.w.q("update core.tasks set status = 'done' where id = $1", [first.id]);
      expect(await settle(s, {})).toEqual({ settled: 0, kept: 1 });
      const items = await itemsOf(s);
      expect(items).toHaveLength(2);
      const open = items.filter((i) => i.status === "open");
      expect(open).toHaveLength(1);
      expect(open[0]?.id).not.toBe(first.id);
      expect(open[0]?.body).toContain(`#/approvals/${(await writeOf(s, "kept")).id}`);
    });
  });

  test("the move's gate stays open until the report is posted, then frees the tasks blocked on it", async () => {
    const s = await setup();
    expect(await openGate(s.ctx)).toMatchObject({ imported: 0 });
    await openGate(s.ctx);
    const gates = await s.w.q("select id, status, assignee_user_id from core.tasks where title like 'The move to the new core is finishing'");
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ status: "open", assignee_user_id: s.w.ownerId });
    // An agent finds it by its label (task_list's `label`), to block on it.
    expect((await s.w.q("select labels from core.tasks where id = $1", [gates[0].id]))[0].labels).toEqual(["cutover"]);
    const waiting = await s.w.task(s.ada, { title: "waits for the move" });
    const blocked = await s.w.tx((x) => block({ ...s.ctx.work!, tx: x.tx, ws: x.ws }, waiting, [gates[0].id], { actor: { kind: "agent", agent: s.ada, attempt: "x" as never }, authority: "external" }));
    expect(blocked).toEqual({ ok: true });
    expect(await s.w.q("select 1 from core.task_blockers where task_id = $1", [waiting])).toHaveLength(1);
    await postReport(s.w.db.owner, s.ctx.work);
    expect((await s.w.q("select status from core.tasks where id = $1", [gates[0].id]))[0].status).toBe("done");
    expect(await s.w.q("select 1 from core.task_blockers where task_id = $1", [waiting])).toHaveLength(0);
    expect((await s.w.q("select body->>'kind' k from core.inputs where task_id = $1", [waiting])).map((r) => r.k)).toContain("unblocked");
  });
  describe("GitHub as the proof", () => {
    const answers = (routes: Record<string, [number, unknown]>) =>
      githubDoubtFacts({ credential: async () => "t", api: "https://gh.test", fetchImpl: (async (url: string) => {
        const [status, body] = routes[new URL(url).pathname + new URL(url).search] ?? [500, {}];
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch });

    test("reads a pull request's state, and finds a merged one by its branch after the branch is gone", async () => {
      const f = answers({
        "/repos/o/r": [200, {}],
        "/repos/o/r/pulls/7": [200, { number: 7, state: "closed", merged_at: "2026-11-01T00:00:00Z" }],
        "/repos/o/r/pulls/8": [404, {}],
        "/repos/o/r/pulls?state=all&per_page=5&head=o%3Agone": [200, [{ number: 3, state: "closed", merged_at: "x", head: { ref: "gone" } }]],
        "/repos/o/r/pulls?state=all&per_page=5&head=o%3Anever": [200, []],
      });
      expect(await Promise.all([f.pull?.("o/r", { number: 7 }), f.pull?.("o/r", { number: 8 }), f.pull?.("o/r", { branch: "gone" }), f.pull?.("o/r", { branch: "never" })])).toEqual([{ state: "merged" }, { state: "none" }, { state: "merged" }, { state: "none" }]);
    });

    test("a repository the credential cannot see is an error, never proof that a pull request is missing", async () => {
      const f = answers({ "/repos/o/priv": [404, {}], "/repos/o/priv/pulls/1": [404, {}] });
      await expect(f.pull?.("o/priv", { number: 1 })).rejects.toThrow("cannot be read");
    });
  });
});
