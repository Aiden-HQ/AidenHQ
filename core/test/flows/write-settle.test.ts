import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { WriteId, type AttemptRef } from "../../src/kinds/index.ts";
import { armFactWait, assign, close, conversationKey, stop, type AttemptCtx } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { CORE_DECLS } from "../../src/tool-rows/index.ts";
import { world, type World } from "../fixture.ts";
import { answer, calls, fnCall, loopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// An agent settles an unknown write its checks could not confirm ([R:core.delivery-unknown]): `delivered` only with a read-back
// its own run made, else `unverifiable`, which asks the owner; a write no agent still owes reaches Needs you.

let w: World;
// Every held settling run is let go before its world closes, so a failed check never leaves a run hanging.
const holding: (() => void)[] = [];
afterEach(async () => {
  for (const r of holding.splice(0)) r();
  await w?.close();
});

const SENT = "the quarterly numbers are attached for review";
const kindOf = (i: { body: unknown }) => z.looseObject({ kind: z.string().optional() }).safeParse(i.body).data?.kind;

// A world whose agent sends once (the vendor's answer is lost and the module cannot prove it), so its checks end at once and the
// agent is woken to settle it. The settling run waits on `release` and exposes its attempt as `held`.
async function settling(o: { destination?: string; status?: Executor["status"]; visibility?: string } = {}) {
  const executor: Executor = { execute: async () => ({ outcome: "unknown", why: "the answer was lost" }), status: o.status ?? (async () => "unsupported") };
  w = await world({ executor });
  const agent = await w.agent("mailer");
  // The tool signs its `text`: that field is the write's own words a quote is checked against.
  await w.q("insert into core.tools (workspace_id, connection, tool, access, signs, visibility) values ($1, 'chat', 'send', 'write', 'text', $2)", [w.ws, o.visibility ?? null]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const held: AttemptRef[] = [];
  let release = () => {};
  w.bodies.set(agent, async (a: AttemptCtx) => {
    if (a.inputs.some((i) => kindOf(i) === "write.unresolved")) {
      held.push({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });
      await new Promise<void>((r) => holding.push((release = r)));
      return {};
    }
    await a.tool("send", { connection: "chat", tool: "send", args: { text: SENT, ...(o.destination ? { thread: o.destination.split("|")[3] ?? "" } : {}) }, ...(o.destination ? { destination: o.destination } : {}) });
    return {};
  });
  const task = await w.task(agent, { title: "Send the numbers" });
  const write = WriteId.parse((await until("an exhausted write", async () => (await w.q("select id from core.writes where task_id = $1 and state = 'unknown' and proof_ended_at is not null", [task]))[0]))?.id);
  return { agent, task, write, held, release: () => release() };
}

let seq = 0;
// One call a box of `attempt` made, journaled as codex-tools journals it.
async function journal(attempt: string, c: { text: string; connection?: string; access?: string; isError?: boolean; account?: string | null; at?: string; args?: unknown }) {
  const sandbox = `sbx-${attempt}`;
  await w.q(
    "insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, state, spec) select $1, $2, 'session', (select id from core.work_items where workspace_id = $1 limit 1), $3, 'exited', '{}' on conflict do nothing",
    [w.ws, sandbox, attempt],
  );
  seq++;
  await w.q(
    `insert into core.tool_calls (workspace_id, sandbox, seq, gen, work_item, connection, tool, args, text, digest, is_error, access, account, at)
     values ($1, $2, $3, 1, (select work_item from core.sandboxes where workspace_id = $1 and id = $2), $4, 'history', $5, $6, $7, $8, $9, $10, coalesce($11::timestamptz, now()))`,
    [w.ws, sandbox, seq, c.connection ?? "chat", JSON.stringify(c.args ?? {}), c.text, createHash("sha256").update(c.text).digest("hex"), c.isError ?? false, c.access ?? "read", c.account === undefined ? "default" : c.account, c.at ?? null],
  );
}
// Every input on the task was taken by a run that has ended.
const acked = (task: string) => until("the settling run to be acked", async () => (await w.q("select 1 from core.pending p where p.task_id = $1 and p.live_run is null and p.acked >= (select max(revision) from core.inputs i where i.task_id = $1)", [task]))[0]);
const nowTs = () => (Date.now() / 1000).toFixed(6);
const settle = (ref: AttemptRef, write: WriteId, outcome: "delivered" | "unverifiable", quote?: string) => w.core.writes.settleByAgent(ref, write, outcome, quote === undefined ? undefined : { quote });
const stateOf = async (id: string) => z.object({ state: z.string(), owner_needed_at: z.date().nullable() }).parse((await w.q("select state, owner_needed_at from core.writes where id = $1", [id]))[0]);

test("a delivered settle needs this run's own successful read, on the write's connection and account, after it became unknown", async () => {
  const s = await settling();
  const ref = await until("the settling run", async () => s.held[0]);
  const msg = (text: string, ts = nowTs()) => JSON.stringify({ messages: [{ ts, text }] });
  const refused = async (code: string, quote?: string) => {
    expect(await settle(ref, s.write, "delivered", quote)).toMatchObject({ kind: "refused", code });
    expect((await stateOf(s.write)).state).toBe("unknown");
  };
  await refused("no_readback");
  // A quote of only spaces shows none of the write's words.
  await refused("bad_args", "          ");
  // A write call, an errored call, another connection, another attempt's box, a call before the write became unknown and
  // another account all show the quote, and none counts.
  await journal(ref.attempt, { text: msg(SENT), access: "write" });
  await journal(ref.attempt, { text: msg(SENT), isError: true });
  await journal(ref.attempt, { text: msg(SENT), connection: "mail" });
  await journal(randomUUID(), { text: msg(SENT) });
  await journal(ref.attempt, { text: msg(SENT), at: "2000-01-01T00:00:00Z" });
  await journal(ref.attempt, { text: msg(SENT), account: "secondary" });
  await journal(ref.attempt, { text: msg(SENT), account: null });
  await refused("no_readback", SENT);
  // A quote that is not in the journaled result, or not from this write's own text.
  await journal(ref.attempt, { text: msg("something else entirely") });
  await refused("quote_not_sent", "something else entirely");
  await refused("no_readback", "quarterly numbers are attached");
  // An agent never records not_delivered: the tool's schema refuses it.
  expect(CORE_DECLS.write_settle.schema.safeParse({ write: s.write, outcome: "not_delivered", evidence: { quote: SENT } }).success).toBe(false);
  // A read naming the account's mailbox address went as the write's own account, so it counts; the quote's spacing is collapsed.
  await journal(ref.attempt, { text: msg(SENT), args: { account: "ann@example.test" } });
  expect(await settle(ref, s.write, "delivered", "the  quarterly\nnumbers")).toEqual({ outcome: "delivered" });
  expect(await w.q("select state, outcome from core.writes where id = $1", [s.write])).toEqual([{ state: "delivered", outcome: { resolvedBy: "agent", evidence: "the quarterly numbers" } }]);
  const resolved = await w.q("select actor from events.log where kind = 'delivery.resolved' and source_id = $1", [`delivery.resolved:${s.write}`]);
  expect(resolved).toEqual([{ actor: { kind: "agent", agent: ref.agent, attempt: ref.attempt } }]);
  s.release();
});

test("a read from another box of the same attempt counts, and armed waiters wake once", async () => {
  const s = await settling();
  const ref = await until("the settling run", async () => s.held[0]);
  const other = await w.agent("watcher");
  w.bodies.set(other, async () => ({}));
  const waiting = await w.task(other, { title: "Waits on the send" });
  await w.settled(waiting);
  await w.tx((x) => armFactWait(x, waiting, { source: "core:writes", key: `write:${s.write}`, label: "the send" }));
  await w.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, state, spec) select $1, 'sbx-first', 'session', (select id from core.work_items where workspace_id = $1 limit 1), $2, 'exited', '{}'", [w.ws, ref.attempt]);
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(ref, s.write, "delivered", SENT)).toEqual({ outcome: "delivered" });
  expect(await settle(ref, s.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "not_unknown" });
  expect(await w.q("select key from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [waiting])).toHaveLength(1);
  s.release();
});

test("a read-back is bound to the write's own thread, its own text and a message sent at or after it", async () => {
  const dest = conversationKey("chat", "default", "C123", "1700000000.0001");
  const s = await settling({ destination: dest });
  const ref = await until("the settling run", async () => s.held[0]);
  const ok = (r: unknown) => expect(r).toEqual({ outcome: "delivered" });
  const no = (r: unknown, code: string) => expect(r).toMatchObject({ kind: "refused", code });
  const later = nowTs();
  // An empty search, and a result where the thread is only in the call's arguments.
  await journal(ref.attempt, { text: JSON.stringify({ messages: [] }), args: { thread: "1700000000.0001" } });
  no(await settle(ref, s.write, "delivered", SENT), "no_readback");
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: later, text: SENT }] }), args: { thread: "1700000000.0001" } });
  no(await settle(ref, s.write, "delivered", SENT), "readback_off_target");
  // The thread only inside a longer token.
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: later, thread_ts: "1700000000.00012", text: SENT }] }) });
  no(await settle(ref, s.write, "delivered", SENT), "readback_off_target");
  // An older identical message in the thread (a recurring update) is not this write.
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: "1700000000.0001", thread_ts: "1700000000.0001", text: SENT }, { ts: later, thread_ts: "1700000000.0001", text: "a later reply" }] }) });
  no(await settle(ref, s.write, "delivered", SENT), "readback_not_fresh");
  // A target id the write names is not its words: a fresh record naming the thread cannot stand in for the message.
  no(await settle(ref, s.write, "delivered", "1700000000.0001"), "quote_not_sent");
  // A different message in the same thread, and the vendor's reformatted text, are not this write's words.
  no(await settle(ref, s.write, "delivered", "a later reply"), "quote_not_sent");
  // A message dated before the write was claimed for sending (its intent waited on review meanwhile) is not this write.
  const claimed = (await w.q("select sending_at from core.writes where id = $1", [s.write]))[0]?.sending_at;
  await w.q("update core.writes set sending_at = now() + interval '1 hour' where id = $1", [s.write]);
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), thread_ts: "1700000000.0001", text: SENT }] }) });
  no(await settle(ref, s.write, "delivered", SENT), "readback_not_fresh");
  await w.q("update core.writes set sending_at = $2 where id = $1", [s.write, claimed]);
  // The exact read-back: the thread and the quote in one record, sent after the write.
  await journal(ref.attempt, { text: JSON.stringify({ channel: "C123", messages: [{ ts: later, thread_ts: "1700000000.0001", text: `*${SENT}*` }] }) });
  ok(await settle(ref, s.write, "delivered", SENT));
  s.release();
});

test("a top-level send settles on its channel; a short numeric thread needs its channel too; a key naming nothing goes to the owner", async () => {
  const top = await settling({ destination: conversationKey("chat", "default", "C123") });
  const ref = await until("the settling run", async () => top.held[0]);
  // Another channel's message quoting the text and naming C123 in its words is not on target: prose names no conversation.
  await journal(ref.attempt, { text: JSON.stringify({ channel: "C999", messages: [{ ts: nowTs(), text: `${SENT} (also in C123)` }] }) });
  expect(await settle(ref, top.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "readback_off_target" });
  await journal(ref.attempt, { text: JSON.stringify({ channel: "C123", messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(ref, top.write, "delivered", SENT)).toEqual({ outcome: "delivered" });
  top.release();
  await w.close();

  const numeric = await settling({ destination: conversationKey("chat", "default", "C123", "482913") });
  const r2 = await until("the settling run", async () => numeric.held[0]);
  await journal(r2.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), id: "482913", text: SENT }] }) });
  expect(await settle(r2, numeric.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "readback_off_target" });
  numeric.release();
  await w.close();

  const none = await settling({ destination: conversationKey("chat", "default", "") });
  const r3 = await until("the settling run", async () => none.held[0]);
  await journal(r3.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(r3, none.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "readback_off_target" });
  expect(await settle(r3, none.write, "unverifiable")).toEqual({ outcome: "owner" });
  expect((await stateOf(none.write)).owner_needed_at).not.toBeNull();
  none.release();
});

test("an agent never settles a write still being checked or one being resumed", async () => {
  const s = await settling();
  const ref = await until("the settling run", async () => s.held[0]);
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  await w.q("update core.writes set claimed_by = 'resume:x', updated_at = now() where id = $1", [s.write]);
  expect(await settle(ref, s.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "in_flight" });
  await w.q("update core.writes set claimed_by = null, proof_ended_at = null where id = $1", [s.write]);
  expect(await settle(ref, s.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "not_exhausted" });
  s.release();
});

test("the owner's word, the agent's settle and a late proof race to one outcome", async () => {
  const s = await settling();
  const ref = await until("the settling run", async () => s.held[0]);
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  const results = await Promise.all([
    w.tx((x) => w.core.writes.resolveUnknown(x.tx, x.ws, s.write, "failed", { user: w.ownerId })),
    settle(ref, s.write, "delivered", SENT),
    w.tx((x) => w.core.writes.settleUnknown(x.tx, x.ws, s.write, "delivered", "proof")),
  ]);
  expect(results.filter((r) => "kind" in r && r.kind === "refused")).toHaveLength(2);
  expect(results.filter((r) => "kind" in r && r.kind === "refused").every((r) => "code" in r && r.code === "not_unknown")).toBe(true);
  expect(await w.q("select 1 from events.log where kind = 'delivery.resolved' and source_id = $1", [`delivery.resolved:${s.write}`])).toHaveLength(1);
  s.release();
});

test("a run that ends without settling, a Stop or a reassignment hands the write to the owner; a carried input or a live run keeps it", async () => {
  // The run ends without settling: the input was acked, so the owner is asked on the next pass.
  const s = await settling();
  await until("the settling run", async () => s.held[0]);
  s.release();
  await acked(s.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(s.write)).owner_needed_at).not.toBeNull();
  expect(await w.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${s.write}:owner`])).toHaveLength(1);
  await w.core.writes.proveUnknowns();
  expect(await w.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${s.write}:owner`])).toHaveLength(1);
  await w.close();

  // A live run holding the input keeps it owed past the idle bound, and its settle succeeds.
  const live = await settling();
  const ref = await until("the settling run", async () => live.held[0]);
  await w.q("update core.inputs set at = now() - interval '2 hours' where body->>'kind' = 'write.unresolved'");
  await w.core.writes.proveUnknowns();
  expect((await stateOf(live.write)).owner_needed_at).toBeNull();
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(ref, live.write, "delivered", SENT)).toEqual({ outcome: "delivered" });
  live.release();
  await w.close();

  // The owner's Stop acks the input with no run live: the owner is asked.
  const stopped = await settling();
  await until("the settling run", async () => stopped.held[0]);
  await w.tx((x) => stop(x, stopped.task, { kind: "user", user: w.ownerId }));
  stopped.release();
  await w.settled(stopped.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(stopped.write)).owner_needed_at).not.toBeNull();
  await w.close();

  // Reassigned between the input and the settle: the old agent's settle is refused; the input is carried (re-keyed) to the new
  // assignee, so a pass before its run leaves the owner out, and the new assignee's settle succeeds.
  const moved = await settling();
  const old = await until("the settling run", async () => moved.held[0]);
  const next = await w.agent("helper");
  const nextHeld: AttemptRef[] = [];
  w.bodies.set(next, async (a: AttemptCtx) => {
    nextHeld.push({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });
    await new Promise<void>((r) => holding.push(r));
    return {};
  });
  await w.tx((x) => assign(x, moved.task, { to: { agent: next }, by: { kind: "user", user: w.ownerId }, authority: "owner" }));
  moved.release();
  await journal(old.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(old, moved.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "stale_authority" });
  expect(await w.q("select key from core.inputs where agent_id = $1 and body->>'kind' = 'write.unresolved' and body->>'write' = $2", [next, moved.write])).toEqual([{ key: expect.stringMatching(/^carried:/) }]);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(moved.write)).owner_needed_at).toBeNull();
  const nref = await until("the new assignee's run", async () => nextHeld[0]);
  await journal(nref.attempt, { text: JSON.stringify({ messages: [{ ts: nowTs(), text: SENT }] }) });
  expect(await settle(nref, moved.write, "delivered", SENT)).toEqual({ outcome: "delivered" });
});

test("a disabled assignee, a wedged input and a closed task hand the write to the owner", async () => {
  const s = await settling();
  await until("the settling run", async () => s.held[0]);
  // Wedged: the input sits unacked with no run claiming it past the idle bound.
  await w.q("update core.pending set live_run = null, item = null where task_id = $1", [s.task]);
  await w.q("update core.inputs set at = now() - interval '2 hours' where body->>'kind' = 'write.unresolved'");
  await w.core.writes.proveUnknowns();
  expect((await stateOf(s.write)).owner_needed_at).not.toBeNull();
  s.release();
  await w.close();

  const off = await settling();
  await until("the settling run", async () => off.held[0]);
  await w.q("update core.agents set enabled = false where id = $1", [off.agent]);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(off.write)).owner_needed_at).not.toBeNull();
  off.release();
  await w.close();

  const closed = await settling();
  await until("the settling run", async () => closed.held[0]);
  closed.release();
  await w.settled(closed.task);
  await w.tx((x) => close(x, closed.task, "done", { kind: "user", user: w.ownerId }));
  await w.core.writes.proveUnknowns();
  expect((await stateOf(closed.write)).owner_needed_at).not.toBeNull();
});

test("a workspace write never asks the owner: unverifiable, an ended run, a disabled assignee and a closed task leave it unconfirmed", async () => {
  const ownerTold = (id: WriteId) => w.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${id}:owner`]);
  // The agent answers unverifiable: the write stays unknown, unconfirmed, and no owner event is written.
  const s = await settling({ visibility: "workspace" });
  const ref = await until("the settling run", async () => s.held[0]);
  expect(await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'write.unresolved' and body->>'write' = $2", [s.task, s.write])).toHaveLength(1);
  expect(await settle(ref, s.write, "unverifiable")).toEqual({ outcome: "unconfirmed" });
  expect(await w.q("select state, owner_needed_at from core.writes where id = $1", [s.write])).toEqual([{ state: "unknown", owner_needed_at: null }]);
  expect(await ownerTold(s.write)).toHaveLength(0);
  s.release();
  await acked(s.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(s.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(s.write)).toHaveLength(0);
  await w.close();

  // The run ends without settling: the next pass still leaves the owner out.
  const ended = await settling({ visibility: "workspace" });
  await until("the settling run", async () => ended.held[0]);
  ended.release();
  await acked(ended.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(ended.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(ended.write)).toHaveLength(0);
  await w.close();

  // A disabled assignee.
  const off = await settling({ visibility: "workspace" });
  await until("the settling run", async () => off.held[0]);
  await w.q("update core.agents set enabled = false where id = $1", [off.agent]);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(off.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(off.write)).toHaveLength(0);
  off.release();
  await w.close();

  // A closed task.
  const closed = await settling({ visibility: "workspace" });
  await until("the settling run", async () => closed.held[0]);
  closed.release();
  await w.settled(closed.task);
  await w.tx((x) => close(x, closed.task, "done", { kind: "user", user: w.ownerId }));
  await w.core.writes.proveUnknowns();
  expect((await stateOf(closed.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(closed.write)).toHaveLength(0);
});

test("a write keeps the visibility it was sent under when its tool row is reclassified or removed", async () => {
  const ownerTold = (id: WriteId) => w.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${id}:owner`]);

  // A workspace write whose tool row later says external still never asks the owner.
  const reclassified = await settling({ visibility: "workspace" });
  const reclassifiedRef = await until("the settling run", async () => reclassified.held[0]);
  await w.q("update core.tools set visibility = 'external' where connection = 'chat' and tool = 'send'");
  expect(await settle(reclassifiedRef, reclassified.write, "unverifiable")).toEqual({ outcome: "unconfirmed" });
  expect((await stateOf(reclassified.write)).owner_needed_at).toBeNull();
  reclassified.release();
  await acked(reclassified.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(reclassified.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(reclassified.write)).toHaveLength(0);
  await w.close();

  // A workspace write whose tool row is removed still never asks the owner.
  const removed = await settling({ visibility: "workspace" });
  await until("the settling run", async () => removed.held[0]);
  await w.q("delete from core.tools where connection = 'chat' and tool = 'send'");
  removed.release();
  await acked(removed.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(removed.write)).owner_needed_at).toBeNull();
  expect(await ownerTold(removed.write)).toHaveLength(0);
  await w.close();

  // An external write whose tool row later says workspace still reaches the owner.
  const external = await settling();
  await until("the settling run", async () => external.held[0]);
  await w.q("update core.tools set visibility = 'workspace' where connection = 'chat' and tool = 'send'");
  external.release();
  await acked(external.task);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(external.write)).owner_needed_at).not.toBeNull();
  expect(await ownerTold(external.write)).toHaveLength(1);
});

test("a settlement run that ended leaves the owner asked even while unrelated work runs on the task", async () => {
  const s = await settling();
  await until("the settling run", async () => s.held[0]);
  // The settling run ends without settling, and a new comment's run (not holding the input) is live.
  s.release();
  await acked(s.task);
  const item = randomUUID();
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) select workspace_id, $2, agent_id, task_id, acked, acked + 1, $2, 'open' from core.pending where task_id = $1", [s.task, item]);
  await w.q("update core.pending set live_run = 'run-other', item = $2, revision = acked + 1 where task_id = $1", [s.task, item]);
  await w.core.writes.proveUnknowns();
  expect((await stateOf(s.write)).owner_needed_at).not.toBeNull();
});

test("the exhaust racing a close and the owner's word ends in one outcome; a system receipt is in neither place", async () => {
  const executor: Executor = { execute: async () => ({ outcome: "unknown", why: "lost" }), status: async () => "unknown" };
  w = await world({ executor });
  const agent = await w.agent("mailer");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  w.bodies.set(agent, async (a: AttemptCtx) => (a.inputs.some((i) => kindOf(i) === "write.unresolved") ? {} : (await a.tool("send", { connection: "chat", tool: "send", args: { text: SENT } }), {})));
  const task = await w.task(agent);
  const write = WriteId.parse((await until("an unknown write", async () => (await w.q("select id from core.writes where task_id = $1 and state = 'unknown'", [task]))[0]))?.id);
  await w.settled(task);
  await w.q("update core.writes set unknown_at = now() - interval '8 days' where id = $1", [write]);
  await Promise.all([w.core.writes.proveUnknowns(), w.tx((x) => close(x, task, "done", { kind: "user", user: w.ownerId }))]);
  expect(await w.q("select 1 from events.log where kind = 'write.unresolved' and source_id = $1", [`write.unresolved:${write}`])).toHaveLength(1);
  expect((await w.q("select 1 from core.inputs where body->>'kind' = 'write.unresolved'")).length).toBeLessThanOrEqual(1);

  // A taskless (owner's) write racing its expiry and the owner's word: one terminal state, never both.
  expect(await w.core.writes.ownerWrite(w.ws, { connection: "chat", tool: "send", args: { text: "mine" }, user: w.ownerId, key: "own" })).toEqual({ kind: "unknown" });
  const own = WriteId.parse((await w.q("select id from core.writes where task_id is null and origin->>'kind' = 'owner'"))[0]?.id);
  await w.q("update core.writes set unknown_at = now() - interval '8 days' where id = $1", [own]);
  await Promise.all([w.core.writes.proveUnknowns(), w.tx((x) => w.core.writes.resolveUnknown(x.tx, x.ws, own, "delivered", { user: w.ownerId }))]);
  expect((await stateOf(own)).state).toBe("delivered");

  // A system receipt whose checks ended is nobody's to settle: not in Needs you.
  const sys = randomUUID();
  await w.q(
    `insert into core.writes (workspace_id, id, origin, connection, tool, args, digest, effect_key, authority, state, unknown_at, proof_ended_at)
     values ($1, $2, '{"kind":"system","run":"r"}', 'chat', 'send', '{}', 'd', $3, 'external', 'unknown', now(), now())`,
    [w.ws, sys, `sys-${sys}`],
  );
  await w.core.writes.proveUnknowns();
  expect((await stateOf(sys)).owner_needed_at).toBeNull();
});

test("end to end: the woken agent is told why, reads its target, and settles the write from its own journaled read", async () => {
  const status = { now: "unknown" as "unknown" | "unsupported" };
  const l = await loopWorld({
    executor: { execute: async () => ({ outcome: "unknown", why: "the answer was lost" }), status: async () => status.now },
    reads: () => ({ kind: "ok", result: { messages: [{ ts: nowTs(), text: SENT }] }, account: "default" }),
  });
  w = l;
  const agent = await l.agent("mailer");
  await l.tool(agent, "chat", "send", { access: "write" });
  await l.tool(agent, "chat", "history", { access: "read" });
  l.replyAs(agent, { events: calls(fnCall("s1", "chat__send", JSON.stringify({ text: SENT }))) }, { events: answer("Sent; its delivery is unconfirmed.") });
  const task = await l.task(agent, { title: "Send the numbers" });
  const write = WriteId.parse((await until("an unknown write", async () => (await l.q("select id from core.writes where task_id = $1 and state = 'unknown'", [task]))[0]))?.id);
  await l.settled(task);
  // The module now says it cannot prove it: the next check ends the checks and wakes the agent to settle it.
  l.replyAs(
    agent,
    { events: calls(fnCall("r1", "chat__history", "{}")) },
    { events: calls(fnCall("s2", "core__write_settle", JSON.stringify({ write, outcome: "delivered", evidence: { quote: SENT } }))) },
    { events: answer("It arrived.") },
  );
  status.now = "unsupported";
  await l.q("update core.writes set proved_at = now() - interval '1 day' where id = $1", [write]);
  await l.core.writes.proveUnknowns();
  await until("the write settled by the agent", async () => (await l.q("select 1 from core.writes where id = $1 and state = 'delivered'", [write]))[0]);
  const specs = await l.specs(agent);
  expect(specs.at(-1)?.prompt).toContain("could not be confirmed automatically");
  expect(await l.q("select account from core.tool_calls where tool = 'history'")).toEqual([{ account: "default" }]);
});

test("a vendor that dates messages in whole seconds counts the second the send was claimed in", async () => {
  const s = await settling({ destination: conversationKey("chat", "default", "C123", "1700000000.0001") });
  const ref = await until("the settling run", async () => s.held[0]);
  const claimed = z.date().parse((await w.q("select sending_at from core.writes where id = $1", [s.write]))[0]?.sending_at);
  const second = Math.floor(claimed.getTime() / 1000);
  // A whole second before the claim's is still too early.
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: String(second - 1), thread_ts: "1700000000.0001", text: SENT }] }) });
  expect(await settle(ref, s.write, "delivered", SENT)).toMatchObject({ kind: "refused", code: "readback_not_fresh" });
  await journal(ref.attempt, { text: JSON.stringify({ messages: [{ ts: String(second), thread_ts: "1700000000.0001", text: SENT }] }) });
  expect(await settle(ref, s.write, "delivered", SENT)).toEqual({ outcome: "delivered" });
  s.release();
});
