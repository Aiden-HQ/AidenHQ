// Open Loops on the real kernel and Postgres: a `waiting-on` task becomes an obligation row, code schedules it, hands the due
// ones to the agent under a claim, and the agent's judgment moves the schedule or closes the task by key; a loop that cannot be
// chased says why; a missed event is repaired from the open tasks.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PassCut, type HostApi } from "@aidenhq/core-sdk";
import type pg from "pg";
import { append } from "../../../src/events/index.ts";
import { AgentId, type TaskId } from "../../../src/kinds/index.ts";
import { consumerGate } from "../../../src/runtime/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import { attachFiling, attachFilingToTask, close, comment, createTask, fleetStatus, reopen } from "../../../src/work/index.ts";
import { holdModule, type HostWorld } from "../../../test/modhost-world.ts";
import { moduleDb, strictModuleApi } from "../../../test/module-strict.ts";
import { until } from "../../../test/until.ts";
import { handle } from "../src/subscriber.ts";
import { loopsWorld, rows, scriptLoops } from "./world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

type Dict = Record<string, unknown>;
const ORIGIN = { connection: "slack", account: "", conversation: "slack:C1:1700000000.000100", thread: "1700000000.000100", at: "2026-12-01T09:00:00Z" };
const GMAIL_ORIGIN = { connection: "google_workspace", account: "owner@example.test", conversation: "gmail:t-1", thread: "t-1", at: "2026-12-01T09:00:00Z" };
const filing = (n: string, evidence: Dict = { origin: ORIGIN, counterparty: { name: "Sam", address: "u-sam" } }) => ({ key: `test:${n}`, filer: "test", evidence });
const waitingOn = (x: HostWorld, n: string, evidence?: Dict) =>
  x.tx((w) => createTask(w, { title: `Sam: quote ${n}`, assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", labels: ["waiting-on"], file: filing(n, evidence) }));
const tick = (x: HostWorld, slot: string) => x.tx((w) => append(w.tx, w.ws, { source: "open-loops", sourceId: `tick:work:${slot}`, kind: "open-loops.tick", actor: { kind: "system" }, body: { name: "work", slot } }));
let itemPos = 900_000;
/** An item event handed to `on_item`, then the work pass its `open-loops.due` asks for (the live kernel delivers that pass). */
async function deliveredItem(x: HostWorld, e: Record<string, unknown>): Promise<void> {
  const first = await x.host.workers.invoke("open-loops", "subscriber:open-loops.on_item", { events: [{ ...e, position: String(itemPos++) }] }, 20_000);
  if (!("ok" in first)) throw new Error(first.why);
  const effects = Array.isArray(first.value) ? first.value : [];
  const asksAgain = (out: unknown[]) => out.some((o) => typeof o === "object" && o !== null && "kind" in o && o.kind === "emit");
  if (!asksAgain(effects)) return;
  // A pass out of time (a busy machine) asks for another, which the kernel gives it; so does one that left the item to another pass.
  await until("the item is worked", async () => {
    const due = await x.host.workers.invoke("open-loops", "subscriber:open-loops.own", { events: [{ position: String(itemPos++), source: "open-loops", kind: "open-loops.due", actor: { kind: "system" }, body: {} }] }, 20_000);
    if (!("ok" in due)) throw new Error(due.why);
    return !asksAgain(Array.isArray(due.value) ? due.value : []) && !(await rows(x, "select 1 from mod_open_loops.inbox limit 1")).length;
  });
}
const settled = (x: HostWorld, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });
const obligation = async (x: HostWorld, key: string) => (await rows(x, "select * from mod_open_loops.obligations where key = $1", [key]))[0];
/** The loop once a pass has claimed it: the kernel's own pass may be the one that does, and commit after `deliveredItem` returns. */
const claimed = (x: HostWorld, key: string) =>
  until(`${key} is claimed`, async () => {
    const row = await obligation(x, key);
    return row?.claim ? row : undefined;
  });
const laterIso = () => new Date(Date.now() + 60_000).toISOString();
const futureOrigin = () => ({ ...ORIGIN, at: new Date(Date.now() + 30 * 86_400_000).toISOString() });

let step = 0;
async function asAgent(x: HostWorld, calls: { tool: string; args: unknown; connection?: string }[]): Promise<Dict[]> {
  const agent = AgentId.parse((await x.q("select id from core.agents where workspace_id = $1 and key = 'open-loops'", [x.ws]))[0]?.id);
  let out: ToolResult[] | undefined;
  const mine = Promise.withResolvers<TaskId>();
  scriptLoops(x, async (a) => {
    if (a.task !== (await mine.promise)) return {};
    const got: ToolResult[] = [];
    for (const c of calls) got.push(await a.tool(`${c.tool}#${step++}`, { connection: c.connection ?? "open-loops", tool: c.tool, args: c.args }));
    out = got;
    return {};
  });
  mine.resolve(await x.task(agent));
  const results = await until("the agent's calls to answer", async () => out, 30_000);
  return results.map((r) => {
    if (r.kind !== "ok") throw new Error(`${r.kind}: ${JSON.stringify(r)}`);
    return (typeof r.result === "string" ? JSON.parse(r.result) : r.result) as Dict;
  });
}

/** Makes the loop due, runs the dispatcher and returns the claim it handed the agent. */
async function handOff(x: HostWorld, key: string, slot: string): Promise<string> {
  await rows(x, "update mod_open_loops.obligations set next_at = now() where key = $1", [key]);
  await tick(x, slot);
  await settled(x, "the dispatcher hands the loop over", async () => Boolean((await obligation(x, key))?.claim));
  return String((await obligation(x, key)).claim);
}

test("a waiting-on task is a loop; its due check hands the agent the claim, the thread code read and the way to chase", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "a");
  await settled(x, "the task becomes a row", async () => Boolean(await obligation(x, "test:a")));
  const claim = await handOff(x, "test:a", "1");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(loop).toMatchObject({ key: "test:a", chase_with: "slack_send_message_draft", counterparty: { name: "Sam" } });
  expect(JSON.stringify(loop.thread)).toContain("sending the quote tomorrow");
  // The agent judges: a reply that is not the thing is `waiting`, which schedules the next check in code.
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:a", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
  const after = await obligation(x, "test:a");
  expect(after.claim).toBeNull();
  expect(new Date(after.next_at).getTime()).toBeGreaterThan(Date.now());
}, 180_000);

test("a claimed loop waits for its lease before becoming owed again, and the detector does not count it while claimed", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "claim", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:claim")));
  const claim = await handOff(x, "test:claim", "claim-1");
  const row = await obligation(x, "test:claim");
  expect(row.claim).toBe(claim);
  // A live attempt is not a failed ask: the claim leaves the counter at zero.
  expect(Number(row.fails)).toBe(0);
  const claimUntil = Date.parse(String(row.claim_until));
  expect(Date.parse(String(row.next_at))).toBeGreaterThanOrEqual(claimUntil);
  const stale = async (now: Date) =>
    (await x.tx((w) => fleetStatus(w.tx, w.ws, now, 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  // Twenty minutes into the claim the old one-minute retry would be past its grace; the live lease must keep it out.
  expect(await stale(new Date(claimUntil - 10 * 60_000))).toBeUndefined();
  // Once next_at and the detector's ten-minute grace have passed, the row is owed again.
  expect(await stale(new Date(claimUntil + 11 * 60_000))).toMatchObject({ module: "open-loops", table: "obligations", owed: 1, failing: 0 });
}, 180_000);

test("the stale worklist flags a loop after five failed asks even while its next check is in the future", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "failing", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:failing")));
  await rows(x, "update mod_open_loops.obligations set fails = 5, next_at = now() + interval '1 hour', claim = null, claim_until = null where key = $1", ["test:failing"]);
  const item = (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  expect(item).toMatchObject({ module: "open-loops", table: "obligations", owed: 0, failing: 1 });
}, 180_000);

test("the worklist counts an ask as failed only after its claim has expired, not while the attempt is live", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "fifth", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:fifth")));
  // Four earlier attempts expired without a judgment; the fifth is due to be claimed now.
  await rows(x, "update mod_open_loops.obligations set fails = 4, next_at = now(), claim = null, claim_until = null where key = $1", ["test:fifth"]);
  await tick(x, "five-1");
  await settled(x, "the fifth attempt is claimed", async () => Boolean((await obligation(x, "test:fifth"))?.claim));
  expect(Number((await obligation(x, "test:fifth")).fails)).toBe(4);
  const stale = async () => (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  // While the fifth attempt runs, the loop is not owed (its next check is the lease) and not failing: it may still succeed.
  expect(await stale()).toBeUndefined();
  // The claim expires without a judgment: the next claim counts that failed ask.
  await rows(x, "update mod_open_loops.obligations set claim_until = now() - interval '1 minute', next_at = now() where key = $1", ["test:fifth"]);
  await tick(x, "five-2");
  await settled(x, "the expired attempt is counted when the row is claimed again", async () => Number((await obligation(x, "test:fifth")).fails) === 5);
  expect(await stale()).toMatchObject({ module: "open-loops", table: "obligations", owed: 0, failing: 1 });
}, 180_000);

test("a claim with a missing lease is reclaimed on the next tick as a failed ask, and a future row's stale claim is cleared", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "stuck", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await waitingOn(x, "stuck-future", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "both loop rows exist", async () => Boolean(await obligation(x, "test:stuck")) && Boolean(await obligation(x, "test:stuck-future")));
  // One row is due and carries a claim whose lease is missing; the other keeps one while not yet due.
  await rows(x, "update mod_open_loops.obligations set next_at = now() - interval '1 hour', claim = 'stuck-wake', claim_until = null, fails = 0 where key = $1", ["test:stuck"]);
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 hours', claim = 'stale-wake', claim_until = null, fails = 0 where key = $1", ["test:stuck-future"]);
  const stale = async () => (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  // Before the tick the due row reads as owed with no failure: the reported shape.
  expect(await stale()).toMatchObject({ module: "open-loops", table: "obligations", owed: 1, failing: 0 });
  await tick(x, "stuck-1");
  await settled(x, "the missing-lease claim is reclaimed as a failed ask", async () => {
    const row = await obligation(x, "test:stuck");
    return row.claim != null && row.claim !== "stuck-wake" && Number(row.fails) === 1;
  });
  const row = await obligation(x, "test:stuck");
  expect(Date.parse(String(row.claim_until))).toBeGreaterThan(Date.now());
  expect(Date.parse(String(row.next_at))).toBeGreaterThanOrEqual(Date.parse(String(row.claim_until)));
  expect((await obligation(x, "test:stuck-future")).claim).toBeNull();
  expect(await stale()).toBeUndefined();
  // The fresh claim is judged, draining the row.
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(row.claim) } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(row.claim), rev: loop.rev, key: "test:stuck", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
  expect((await obligation(x, "test:stuck")).claim).toBeNull();
  expect(await stale()).toBeUndefined();
}, 180_000);

test("new evidence on a claimed row clears its claim, so the next tick reclaims and judges it without counting it owed", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "evidence");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:evidence")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:evidence"]);
  const first = await handOff(x, "test:evidence", "evidence-1");
  const stale = async () => (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  // A live claim keeps the row out of owed.
  expect(await stale()).toBeUndefined();
  await deliveredItem(x, { source: "slack", connection: "slack", kind: "message", at: laterIso(), body: { resource: "C1", id: "C1:1700000000.000700", thread: "1700000000.000100", author: "u-sam", text: "Sending it now." } });
  const after = await obligation(x, "test:evidence");
  expect(Number(after.rev)).toBe(1);
  expect(after.evidence).toEqual([expect.objectContaining({ kind: "reply", item: "C1:1700000000.000700" })]);
  expect(after.claim).toBeTruthy();
  expect(after.claim).not.toBe(first);
  expect(Date.parse(String(after.next_at))).toBeGreaterThanOrEqual(Date.parse(String(after.claim_until)));
  expect(await stale()).toBeUndefined();
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(after.claim) } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(loop).toMatchObject({ key: "test:evidence", new_evidence: [expect.objectContaining({ kind: "reply" })] });
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(after.claim), rev: loop.rev, key: "test:evidence", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
  const judged = await obligation(x, "test:evidence");
  expect(judged.claim).toBeNull();
  expect(Date.parse(String(judged.next_at))).toBeGreaterThan(Date.now());
  expect(await stale()).toBeUndefined();
}, 180_000);

test("a thread read that finishes after its claim was invalidated leaves the row's read result alone", async () => {
  h = await loopsWorld();
  const x = h;
  const party = { name: "Sam", address: "u-sam" };
  // Holds the row while loops_due reads its thread, so the read's result update waits until the row changes underneath it.
  const raceRead = async (key: string, claim: string, change: (c: pg.PoolClient) => Promise<void>) => {
    const c = await x.db.owner.pool.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from mod_open_loops.obligations where key = $1 for update", [key]);
      const due = asAgent(x, [{ tool: "loops_due", args: { claim } }]);
      await until("the read result to wait on the held row", async () =>
        (await rows(x, "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%update obligations set unaddressable%'")).length > 0 || undefined,
      );
      await change(c);
      await c.query("commit");
      await due;
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
  };

  // A failing read from the old claim must not stick: it would block the newer run's judgment.
  await waitingOn(x, "stale-fail", { origin: { ...ORIGIN, conversation: "slack:CFAIL:1700000000.000100", thread: "1700000000.000100" }, counterparty: party });
  await settled(x, "the failing-read row exists", async () => Boolean(await obligation(x, "test:stale-fail")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:stale-fail"]);
  const failedClaim = await handOff(x, "test:stale-fail", "stale-fail-1");
  const beforeFail = await obligation(x, "test:stale-fail");
  await raceRead("test:stale-fail", failedClaim, async (c) => {
    // A reply arrives while the read is in flight: the claim is cleared and the revision moves before the result lands.
    // Not due yet, or the live dispatcher may claim the row again before it is read below.
    await c.query(
      "update mod_open_loops.obligations set evidence = evidence || $2::jsonb, rev = rev + 1, decision = null, next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1",
      ["test:stale-fail", JSON.stringify([{ at: new Date().toISOString(), by: "u-sam", kind: "reply", item: "C1:1700000000.000800" }])],
    );
  });
  const afterFail = await obligation(x, "test:stale-fail");
  expect(Number(afterFail.rev)).toBe(Number(beforeFail.rev) + 1);
  expect(afterFail.claim).toBeNull();
  expect(afterFail.read_failed).toBeNull();
  expect(afterFail.unaddressable).toBeNull();
  expect(afterFail.evidence).toEqual([expect.objectContaining({ kind: "reply", item: "C1:1700000000.000800" })]);

  // A late successful read does not erase the newer run's read failure on the same row either.
  await waitingOn(x, "stale-ok", { origin: ORIGIN, counterparty: party });
  await settled(x, "the succeeding-read row exists", async () => Boolean(await obligation(x, "test:stale-ok")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:stale-ok"]);
  const okClaim = await handOff(x, "test:stale-ok", "stale-ok-1");
  const beforeOk = await obligation(x, "test:stale-ok");
  await raceRead("test:stale-ok", okClaim, async (c) => {
    // The row was re-claimed and read with a failure while the older successful read was still in flight.
    await c.query(
      "update mod_open_loops.obligations set rev = rev + 1, claim = 'newer-claim', claim_until = now() + interval '30 minutes', read_failed = 'channel_not_found', next_at = now() + interval '1 day' where key = $1",
      ["test:stale-ok"],
    );
  });
  const afterOk = await obligation(x, "test:stale-ok");
  expect(Number(afterOk.rev)).toBe(Number(beforeOk.rev) + 1);
  expect(afterOk.claim).toBe("newer-claim");
  expect(afterOk.read_failed).toBe("channel_not_found");
  expect(Date.parse(String(afterOk.next_at))).toBeGreaterThan(Date.now());
}, 180_000);

test("a row whose claim keeps expiring reaches failing >= 5 and stays out of owed while claimed", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "expire", { origin: futureOrigin(), counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:expire")));
  await rows(x, "update mod_open_loops.obligations set next_at = now(), claim = null, claim_until = null, fails = 0 where key = $1", ["test:expire"]);
  const stale = async () => (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  for (let attempt = 1; attempt <= 5; attempt++) {
    await tick(x, `expire-${attempt}`);
    await settled(x, `attempt ${attempt} is claimed`, async () => Boolean((await obligation(x, "test:expire"))?.claim));
    expect(Number((await obligation(x, "test:expire")).fails)).toBe(attempt - 1);
    expect(await stale()).toBeUndefined();
    await rows(x, "update mod_open_loops.obligations set claim_until = now() - interval '1 minute', next_at = now() where key = $1", ["test:expire"]);
  }
  await tick(x, "expire-6");
  await settled(x, "the failed asks reach five", async () => Number((await obligation(x, "test:expire")).fails) === 5);
  expect(await stale()).toMatchObject({ module: "open-loops", table: "obligations", owed: 0, failing: 1 });
}, 180_000);

test("a closed row with leftover next_at, claim and decision is cleared by the tick and leaves the worklist", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "closed-leftover");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:closed-leftover")));
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  await settled(x, "the task closes the row", async () => Boolean((await obligation(x, "test:closed-leftover")).closed_at));
  // Leftovers an older close or missed event could leave on a closed row.
  await rows(x, "update mod_open_loops.obligations set next_at = now() - interval '15 minutes', claim = 'leftover', claim_until = now() + interval '1 hour', decision = '{\"outcome\":\"delivered\"}'::jsonb, fails = 5 where key = $1", ["test:closed-leftover"]);
  const stale = async () => (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  expect(await stale()).toMatchObject({ module: "open-loops", table: "obligations", owed: 1, failing: 1 });
  await tick(x, "closed-leftover-1");
  await settled(x, "the tick clears the closed row", async () => {
    const row = await obligation(x, "test:closed-leftover");
    return row.closed_at != null && row.next_at == null && row.claim == null && row.claim_until == null && row.decision == null;
  });
  expect(await stale()).toBeUndefined();
}, 180_000);

test("reopening a closed row clears its claim and schedules from now, or from a due date still ahead", async () => {
  h = await loopsWorld();
  const x = h;
  const party = { name: "Sam", address: "u-sam" };
  // A reopened loop with a due date still ahead waits for that date rather than the old ask.
  const dueDay = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const dueIso = `${dueDay}T00:00:00.000Z`;
  const dueId = await waitingOn(x, "reopen-due", { origin: { ...ORIGIN, at: "2026-12-01T09:00:00Z" }, counterparty: party, due: dueDay });
  await settled(x, "the future-due row exists", async () => Boolean(await obligation(x, "test:reopen-due")));
  await x.tx((w) => close(w, dueId, "done", { kind: "system" }));
  await settled(x, "the future-due loop closes", async () => Boolean((await obligation(x, "test:reopen-due")).closed_at));
  await rows(x, "update mod_open_loops.obligations set fails = 3, claim = 'leftover', claim_until = now() + interval '1 hour', decision = '{\"outcome\":\"delivered\"}'::jsonb where key = $1", ["test:reopen-due"]);
  await x.tx((w) => reopen(w, dueId, { by: x.owner, authority: "owner" }));
  await settled(x, "the future-due loop reopens after its deadline", async () => {
    const row = await obligation(x, "test:reopen-due");
    return row.closed_at == null && Number(row.fails) === 0;
  });
  const future = await obligation(x, "test:reopen-due");
  expect(new Date(future.due_at).toISOString()).toBe(dueIso);
  expect(new Date(future.next_at).toISOString()).toBe(dueIso);
  expect(future.claim).toBeNull();
  expect(future.claim_until).toBeNull();
  expect(future.decision).toBeNull();

  // A reopened loop whose ask is old and has no deadline is not left on the old ask date.
  await waitingOn(x, "reopen-now", { origin: { ...ORIGIN, at: "2026-12-01T09:00:00Z" }, counterparty: party });
  await settled(x, "the old-ask row exists", async () => Boolean(await obligation(x, "test:reopen-now")));
  // The task stays open while its row is closed, so repair reopens the row on the tick.
  await rows(x, "update mod_open_loops.obligations set closed_at = now(), fails = 3, claim = 'leftover', claim_until = now() + interval '1 hour', decision = '{\"outcome\":\"delivered\"}'::jsonb, next_at = now() - interval '1 hour' where key = $1", ["test:reopen-now"]);
  await tick(x, "reopen-now-1");
  await settled(x, "the old-ask row reopens", async () => {
    const row = await obligation(x, "test:reopen-now");
    return row.closed_at == null && Number(row.fails) === 0;
  });
  const reopened = await obligation(x, "test:reopen-now");
  expect(reopened.claim).toBeTruthy();
  expect(reopened.claim).not.toBe("leftover");
  expect(Date.parse(String(reopened.next_at))).toBeGreaterThan(Date.now());
  expect(Date.parse(String(reopened.next_at))).toBeLessThan(Date.now() + 2 * 60 * 60_000);
  // The reopened row was claimed by the tick and the agent judges it.
  const claim = String((await obligation(x, "test:reopen-now")).claim);
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:reopen-now", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
  expect((await obligation(x, "test:reopen-now")).claim).toBeNull();

  // A reopened loop whose deadline has passed is due now, even if its old quiet period would still be ahead.
  const overdueDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await waitingOn(x, "reopen-overdue", {
    origin: { ...ORIGIN, at: new Date(Date.now() - 86_400_000).toISOString() },
    counterparty: party,
    due: overdueDay,
  });
  await settled(x, "the overdue-deadline row exists", async () => Boolean(await obligation(x, "test:reopen-overdue")));
  await rows(x, "update mod_open_loops.obligations set closed_at = now(), next_at = now() + interval '2 days', fails = 2, claim = 'leftover', claim_until = now() + interval '1 hour', decision = '{\"outcome\":\"delivered\"}'::jsonb where key = $1", ["test:reopen-overdue"]);
  await tick(x, "reopen-overdue-1");
  await settled(x, "the overdue-deadline row reopens", async () => {
    const row = await obligation(x, "test:reopen-overdue");
    return row.closed_at == null && Number(row.fails) === 0;
  });
  const overdue = await obligation(x, "test:reopen-overdue");
  expect(overdue.claim).toBeTruthy();
  expect(overdue.claim).not.toBe("leftover");

  // A reopened loop with a future deadline and an earlier future quiet-period end keeps the quiet-period check.
  const quietDay = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const quietId = await waitingOn(x, "reopen-quiet", { origin: { ...ORIGIN, at: new Date().toISOString() }, counterparty: party, due: quietDay });
  await settled(x, "the quiet-period row exists", async () => Boolean(await obligation(x, "test:reopen-quiet")));
  const quietBefore = await obligation(x, "test:reopen-quiet");
  expect(Date.parse(String(quietBefore.next_at))).toBeLessThan(Date.parse(String(quietBefore.due_at)));
  await x.tx((w) => close(w, quietId, "done", { kind: "system" }));
  await settled(x, "the quiet-period loop closes", async () => Boolean((await obligation(x, "test:reopen-quiet")).closed_at));
  await x.tx((w) => reopen(w, quietId, { by: x.owner, authority: "owner" }));
  await settled(x, "the quiet-period loop reopens", async () => {
    const row = await obligation(x, "test:reopen-quiet");
    return row.closed_at == null && Number(row.fails) === 0;
  });
  const quietReopened = await obligation(x, "test:reopen-quiet");
  expect(new Date(quietReopened.next_at).getTime()).toBe(new Date(quietBefore.next_at).getTime());
}, 180_000);

test("reopening a closed loop resets its failures, while refiling an open loop keeps them", async () => {
  h = await loopsWorld();
  const x = h;
  const origin = futureOrigin();
  const party = { name: "Sam", address: "u-sam" };
  const id = await waitingOn(x, "reopen", { origin, counterparty: party });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:reopen")));
  await rows(x, "update mod_open_loops.obligations set fails = 5 where key = $1", ["test:reopen"]);
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  await settled(x, "the closed task closes the loop", async () => Boolean((await obligation(x, "test:reopen")).closed_at));
  await x.tx((w) => reopen(w, id, { by: x.owner, authority: "owner" }));
  await settled(x, "the reopened row starts again at zero failures", async () => {
    const row = await obligation(x, "test:reopen");
    return row.closed_at == null && Number(row.fails) === 0;
  });
  const reopened = await obligation(x, "test:reopen");
  await rows(x, "update mod_open_loops.obligations set fails = 4, claim = 'held', claim_until = now() + interval '1 hour', decision = '{\"outcome\":\"waiting\"}'::jsonb where key = $1", ["test:reopen"]);
  const held = await obligation(x, "test:reopen");
  const refile = (evidence: Dict) =>
    x.tx((w) =>
      createTask(w, {
        title: "Sam: quote reopen",
        assignee: { user: x.ownerId },
        by: { kind: "system" },
        authority: "external",
        labels: ["waiting-on"],
        file: { key: "test:reopen", filer: "test", closed: true, reconcile: true, evidence },
      }),
    );
  expect(await refile({ origin, counterparty: party, due: "2026-12-02" })).toBe(id);
  await settled(x, "the open row's deadline refreshes", async () => new Date((await obligation(x, "test:reopen")).due_at).toISOString() === "2026-12-02T00:00:00.000Z");
  const after = await obligation(x, "test:reopen");
  expect(after.fails).toBe(4);
  expect(after.claim).toBe(held.claim);
  expect(after.claim_until).toEqual(held.claim_until);
  expect(after.decision).toEqual(held.decision);
  expect(new Date(after.next_at).getTime()).toBe(new Date(reopened.next_at).getTime());
}, 180_000);

test("a chased loop keeps its draft reference through new evidence, exposes delete only where contributed, and a newer chase replaces it", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "draft-gmail", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "draft-slack");
  await settled(x, "both loop rows exist", async () => Boolean(await obligation(x, "test:draft-gmail")) && Boolean(await obligation(x, "test:draft-slack")));
  // Keep both off the dispatcher until each is handed over on its own.
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key in ('test:draft-gmail', 'test:draft-slack')");
  expect(await rows(x, "select 1 from core.grants g join core.agents a on a.id = g.agent_id where a.workspace_id = $1 and a.key = 'open-loops' and g.connection = 'google_workspace' and g.tool = 'gmail_draft_delete'", [x.ws])).toHaveLength(1);

  // Gmail contributes a delete tool, so the loop names both its draft and delete tools.
  const gmailClaim = await handOff(x, "test:draft-gmail", "draft-g1");
  const [gmailDue] = await asAgent(x, [{ tool: "loops_due", args: { claim: gmailClaim } }]);
  const gmailLoop = (gmailDue?.loops as Dict[])[0] as Dict;
  expect(gmailLoop).toMatchObject({ key: "test:draft-gmail", chase_with: "gmail_draft", draft: null });
  expect(gmailLoop.chase_delete_with).toBeUndefined();
  const [gmailChased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: gmailClaim, rev: gmailLoop.rev, key: "test:draft-gmail", outcome: "chased", draft: "d-gmail-1" } }]);
  expect(gmailChased?.settled).toBe(true);
  expect((await obligation(x, "test:draft-gmail")).draft).toBe("d-gmail-1");

  const later = new Date(Date.now() + 60_000).toISOString();
  await deliveredItem(x, { source: "google_workspace", connection: "google_workspace", kind: "message", at: later, body: { thread: "t-1", id: "m-2", author: "sam@example.test", text: "Sent it this morning." } });
  const gmailAfter = await claimed(x, "test:draft-gmail");
  expect(Number(gmailAfter.rev)).toBe(Number(gmailLoop.rev) + 1);
  const [gmailAgain] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(gmailAfter.claim) } }]);
  const reread = (gmailAgain?.loops as Dict[])[0] as Dict;
  expect(reread).toMatchObject({
    key: "test:draft-gmail",
    origin: { account: "owner@example.test" },
    draft: "d-gmail-1",
    chase_delete_with: "gmail_draft_delete",
    new_evidence: [expect.objectContaining({ kind: "reply", item: "m-2" })],
  });
  const [rechased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(gmailAfter.claim), rev: reread.rev, key: "test:draft-gmail", outcome: "chased", draft: "d-gmail-2" } }]);
  expect(rechased?.settled).toBe(true);
  expect((await obligation(x, "test:draft-gmail")).draft).toBe("d-gmail-2");

  // Slack contributes no delete tool; the stored draft still comes back with new evidence, and waiting stays unchanged.
  const slackClaim = await handOff(x, "test:draft-slack", "draft-s1");
  const [slackDue] = await asAgent(x, [{ tool: "loops_due", args: { claim: slackClaim } }]);
  const slackLoop = (slackDue?.loops as Dict[])[0] as Dict;
  expect(slackLoop).toMatchObject({ key: "test:draft-slack", chase_with: "slack_send_message_draft", draft: null });
  expect(slackLoop.chase_delete_with).toBeUndefined();
  const [slackChased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: slackClaim, rev: slackLoop.rev, key: "test:draft-slack", outcome: "chased", draft: "d-slack-1" } }]);
  expect(slackChased?.settled).toBe(true);
  await deliveredItem(x, { source: "slack", connection: "slack", kind: "message", at: later, body: { resource: "C1", id: "C1:1700000000.000900", thread: "1700000000.000100", author: "u-sam", text: "Sending it now." } });
  const slackAfter = await claimed(x, "test:draft-slack");
  const [slackAgain] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(slackAfter.claim) } }]);
  const slackReread = (slackAgain?.loops as Dict[])[0] as Dict;
  expect(slackReread).toMatchObject({ key: "test:draft-slack", draft: "d-slack-1", new_evidence: [expect.objectContaining({ kind: "reply" })] });
  expect(slackReread.chase_delete_with).toBeUndefined();
  const [waited] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(slackAfter.claim), rev: slackReread.rev, key: "test:draft-slack", outcome: "waiting" } }]);
  expect(waited?.settled).toBe(true);
  const slackWaiting = await obligation(x, "test:draft-slack");
  expect(slackWaiting.claim).toBeNull();
  expect(Date.parse(String(slackWaiting.next_at))).toBeGreaterThan(Date.now());
}, 180_000);

test("withdrawing a chased loop's draft clears its stored reference only when told, so it is not handled twice", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "withdraw", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:withdraw")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:withdraw"]);

  const first = await handOff(x, "test:withdraw", "withdraw-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  expect(loop1).toMatchObject({ key: "test:withdraw", draft: null, chase_with: "gmail_draft" });
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key: "test:withdraw", outcome: "chased", draft: "d-w1" } }]);
  expect(chased?.settled).toBe(true);

  // New activity brings the loop back with the stored draft and the delete tool.
  const later = new Date(Date.now() + 60_000).toISOString();
  await deliveredItem(x, { source: "google_workspace", connection: "google_workspace", kind: "message", at: later, body: { thread: "t-1", id: "m-withdraw-1", author: "sam@example.test", text: "Sending it now." } });
  const before = await claimed(x, "test:withdraw");
  const [due2] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(before.claim) } }]);
  const loop2 = (due2?.loops as Dict[])[0] as Dict;
  expect(loop2).toMatchObject({ key: "test:withdraw", draft: "d-w1", chase_delete_with: "gmail_draft_delete" });

  // A still-valid draft stays stored when the decision does not say it was withdrawn.
  const [kept] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(before.claim), rev: loop2.rev, key: "test:withdraw", outcome: "waiting" } }]);
  expect(kept?.settled).toBe(true);
  expect(await obligation(x, "test:withdraw")).toMatchObject({ draft: "d-w1" });
  expect((await obligation(x, "test:withdraw")).chased_at).toBeTruthy();

  const second = await handOff(x, "test:withdraw", "withdraw-2");
  const [due3] = await asAgent(x, [{ tool: "loops_due", args: { claim: second } }]);
  const loop3 = (due3?.loops as Dict[])[0] as Dict;
  expect(loop3).toMatchObject({ key: "test:withdraw", draft: "d-w1", chase_delete_with: "gmail_draft_delete" });

  // Withdrawing clears the stored reference, so a later check does not present it again.
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: second, rev: loop3.rev, key: "test:withdraw", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:withdraw")).toMatchObject({ draft: null, chased_at: null });

  const third = await handOff(x, "test:withdraw", "withdraw-3");
  const [due4] = await asAgent(x, [{ tool: "loops_due", args: { claim: third } }]);
  const loop4 = (due4?.loops as Dict[])[0] as Dict;
  expect(loop4).toMatchObject({ key: "test:withdraw", draft: null });
  expect(loop4.chase_delete_with).toBeUndefined();
  expect(loop4.draft_untracked).toBeUndefined();
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim: third, rev: loop4.rev, key: "test:withdraw", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
}, 180_000);

test("withdrawing a shared draft clears and re-chases the other open loops in that conversation, leaving other conversations alone", async () => {
  h = await loopsWorld();
  const x = h;
  const shared = { ...GMAIL_ORIGIN, conversation: "gmail:t-shared", thread: "t-shared" };
  const other = { ...GMAIL_ORIGIN, conversation: "gmail:t-other", thread: "t-other" };
  const idA = await waitingOn(x, "shared-a", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "shared-b", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "shared-c", { origin: other, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "all three rows exist", async () => Boolean(await obligation(x, "test:shared-a")) && Boolean(await obligation(x, "test:shared-b")) && Boolean(await obligation(x, "test:shared-c")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key in ('test:shared-a', 'test:shared-b', 'test:shared-c')");

  // Each loop records the same draft reference; C is in another conversation so must be left alone.
  for (const [key, slot] of [["test:shared-a", "shared-1"], ["test:shared-b", "shared-2"], ["test:shared-c", "shared-3"]] as const) {
    const claim = await handOff(x, key, slot);
    const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
    const loop = (due?.loops as Dict[])[0] as Dict;
    const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key, outcome: "chased", draft: "d-shared" } }]);
    expect(done?.settled).toBe(true);
  }
  const beforeB = await obligation(x, "test:shared-b");
  const beforeC = await obligation(x, "test:shared-c");

  // Only A comes back (owner note on its task); B stays quiet with the shared reference.
  await x.tx((w) => comment(w, idA, { body: "Sam delivered it.", by: { kind: "user", user: x.ownerId } }));
  await settled(x, "the owner's note makes A due", async () => Number((await obligation(x, "test:shared-a")).rev) > 0);
  const aClaim = await handOff(x, "test:shared-a", "shared-a2");
  const [dueA] = await asAgent(x, [{ tool: "loops_due", args: { claim: aClaim } }]);
  const loopA = (dueA?.loops as Dict[])[0] as Dict;
  expect(loopA).toMatchObject({ key: "test:shared-a", draft: "d-shared", chase_delete_with: "gmail_draft_delete" });
  const [delivered] = await asAgent(x, [{ tool: "loop_decide", args: { claim: aClaim, rev: loopA.rev, key: "test:shared-a", outcome: "delivered", note: "https://example.test/delivered", draft_withdrawn: true } }]);
  expect(delivered?.settled).toBe(true);

  const bAfter = await obligation(x, "test:shared-b");
  expect(bAfter).toMatchObject({ draft: null, chased_at: null, decision: null });
  expect(Number(bAfter.rev)).toBe(Number(beforeB.rev) + 1);
  expect((await rows(x, "select claim is not null or next_at <= now() as due from mod_open_loops.obligations where key = 'test:shared-b'"))[0]?.due).toBe(true);
  const cAfter = await obligation(x, "test:shared-c");
  expect(cAfter).toMatchObject({ draft: "d-shared", rev: beforeC.rev });
  expect(cAfter.chased_at).toBeTruthy();

  // B comes back with no stored draft and is chased afresh.
  const bClaim = await handOff(x, "test:shared-b", "shared-b2");
  const [dueB] = await asAgent(x, [{ tool: "loops_due", args: { claim: bClaim } }]);
  const loopB = (dueB?.loops as Dict[])[0] as Dict;
  expect(loopB).toMatchObject({ key: "test:shared-b", draft: null });
  expect(loopB.chase_delete_with).toBeUndefined();
  const [rechased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: bClaim, rev: loopB.rev, key: "test:shared-b", outcome: "chased", draft: "d-shared-b" } }]);
  expect(rechased?.settled).toBe(true);
  expect((await obligation(x, "test:shared-b")).draft).toBe("d-shared-b");

  // Two loops in one claim share the draft: the sibling keeps its rev so this run can still decide it.
  const same = { ...GMAIL_ORIGIN, conversation: "gmail:t-same", thread: "t-same" };
  await waitingOn(x, "same-a", { origin: same, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "same-b", { origin: same, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the same-claim rows exist", async () => Boolean(await obligation(x, "test:same-a")) && Boolean(await obligation(x, "test:same-b")));
  await rows(x, "update mod_open_loops.obligations set next_at = now(), claim = null, claim_until = null where key in ('test:same-a', 'test:same-b')");
  await tick(x, "same-1");
  await settled(x, "both loops share one claim", async () => Boolean((await obligation(x, "test:same-a")).claim) && (await obligation(x, "test:same-a")).claim === (await obligation(x, "test:same-b")).claim);
  const sameClaim = String((await obligation(x, "test:same-a")).claim);
  const [sameDue] = await asAgent(x, [{ tool: "loops_due", args: { claim: sameClaim } }]);
  const chaseLoops = (sameDue?.loops as Dict[]).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  for (const loop of chaseLoops) {
    const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim: sameClaim, rev: loop.rev, key: loop.key, outcome: "chased", draft: "d-same" } }]);
    expect(done?.settled).toBe(true);
  }
  await holdModule(x, "open-loops");
  await deliveredItem(x, { source: "google_workspace", connection: "google_workspace", kind: "message", at: laterIso(), body: { thread: "t-same", id: "m-same-1", author: "sam@example.test", text: "Sending it now." } });
  const claimAgain = String((await claimed(x, "test:same-a")).claim);
  expect((await obligation(x, "test:same-b")).claim).toBe(claimAgain);
  const [sameAgain] = await asAgent(x, [{ tool: "loops_due", args: { claim: claimAgain } }]);
  const rereadLoops = (sameAgain?.loops as Dict[]).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const rereadA = rereadLoops[0] as Dict;
  const rereadB = rereadLoops[1] as Dict;
  expect(rereadA).toMatchObject({ key: "test:same-a", draft: "d-same" });
  const [sameDelivered] = await asAgent(x, [{ tool: "loop_decide", args: { claim: claimAgain, rev: rereadA.rev, key: "test:same-a", outcome: "delivered", note: "https://example.test/delivered", draft_withdrawn: true } }]);
  expect(sameDelivered?.settled).toBe(true);
  const bSame = await obligation(x, "test:same-b");
  expect(bSame).toMatchObject({ draft: null, chased_at: null, rev: rereadB.rev, claim: claimAgain });
  expect(Date.parse(String(bSame.next_at))).toBe(Date.parse(String(bSame.claim_until)));
  const [sameWaited] = await asAgent(x, [{ tool: "loop_decide", args: { claim: claimAgain, rev: rereadB.rev, key: "test:same-b", outcome: "waiting" } }]);
  expect(sameWaited?.settled).toBe(true);
}, 180_000);

test("an upgraded loop chased before draft references were stored reports its draft as untracked until handled", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "legacy", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:legacy")));
  // Before 0003_draft.sql there was no draft column: an existing chased row comes across with chased_at set and no reference.
  await rows(x, "alter table mod_open_loops.obligations drop column draft");
  const migration = readFileSync(new URL("../migrations/0003_draft.sql", import.meta.url), "utf8");
  const client = await x.db.owner.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local search_path = mod_open_loops");
    await client.query(migration);
    await client.query("commit");
  } finally {
    client.release();
  }
  await rows(x, "update mod_open_loops.obligations set chased_at = now() - interval '3 days', draft = null, next_at = now(), claim = null, claim_until = null where key = 'test:legacy'");

  const claim = await handOff(x, "test:legacy", "legacy-1");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(loop).toMatchObject({ key: "test:legacy", draft: null, draft_untracked: true });
  expect(loop.chase_delete_with).toBeUndefined();
  expect(loop.chased_at).toBeTruthy();

  // A still-valid untracked draft keeps the warning for the next check.
  const [waiting] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:legacy", outcome: "waiting" } }]);
  expect(waiting?.settled).toBe(true);
  expect((await obligation(x, "test:legacy")).chased_at).toBeTruthy();

  const second = await handOff(x, "test:legacy", "legacy-2");
  const [again] = await asAgent(x, [{ tool: "loops_due", args: { claim: second } }]);
  const reread = (again?.loops as Dict[])[0] as Dict;
  expect(reread.draft_untracked).toBe(true);

  // Flagging the untracked draft clears the warning.
  const [handled] = await asAgent(x, [{ tool: "loop_decide", args: { claim: second, rev: reread.rev, key: "test:legacy", outcome: "waiting", draft_withdrawn: true } }]);
  expect(handled?.settled).toBe(true);
  expect(await obligation(x, "test:legacy")).toMatchObject({ draft: null, chased_at: null });

  const third = await handOff(x, "test:legacy", "legacy-3");
  const [clear] = await asAgent(x, [{ tool: "loops_due", args: { claim: third } }]);
  const loop3 = (clear?.loops as Dict[])[0] as Dict;
  expect(loop3.draft_untracked).toBeUndefined();
  expect(loop3.draft).toBeNull();
  const [finish] = await asAgent(x, [{ tool: "loop_decide", args: { claim: third, rev: loop3.rev, key: "test:legacy", outcome: "waiting" } }]);
  expect(finish?.settled).toBe(true);
}, 180_000);

test("a Slack DM loop is read with message_ts: the thread comes back and the judgment is accepted", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "l", { origin: { connection: "slack", account: "", resource: "D0123456", thread: "1700000000.000100", at: "2026-12-01T09:00:00Z" }, counterparty: { name: "Sam" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:l")));
  expect(await obligation(x, "test:l")).toMatchObject({ resource: "D0123456", conv: "slack:D0123456:1700000000.000100" });
  const claim = await handOff(x, "test:l", "1b");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(loop.read_failed).toBeUndefined();
  expect(JSON.stringify(loop.thread)).toContain("(D0123456:1700000000.000100)");
  const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:l", outcome: "waiting" } }]);
  expect(done?.settled).toBe(true);
}, 180_000);

test("a task done with a stored draft hands the closed loop back to withdraw it before clearing the reference", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "done-draft", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:done-draft")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:done-draft"]);
  const first = await handOff(x, "test:done-draft", "done-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key: "test:done-draft", outcome: "chased", draft: "d-done-1" } }]);
  expect(chased?.settled).toBe(true);

  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  const closed = await claimed(x, "test:done-draft");
  expect(closed.closed_at).toBeTruthy();
  expect(closed.draft).toBe("d-done-1");
  const [afterClose] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (afterClose?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:done-draft", closed: true, draft: "d-done-1", chase_delete_with: "gmail_draft_delete" });
  expect(handing.chase_with).toBeUndefined();

  // The closed loop is not settled until the agent confirms the draft was withdrawn.
  const [refused] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:done-draft", outcome: "waiting" } }]);
  expect(String(refused?.refused)).toContain("draft_withdrawn");
  expect((await obligation(x, "test:done-draft")).draft).toBe("d-done-1");

  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:done-draft", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  const done = await obligation(x, "test:done-draft");
  expect(done).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
  expect(done.closed_at).toBeTruthy();
  expect((await x.q("select status from core.tasks where id = $1", [id]))[0]?.status).toBe("done");
}, 180_000);

test("a task cancelled with a stored draft hands the closed loop back to withdraw it without a delete tool", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "cancel-draft");
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:cancel-draft")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:cancel-draft"]);
  const first = await handOff(x, "test:cancel-draft", "cancel-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key: "test:cancel-draft", outcome: "chased", draft: "d-cancel-1" } }]);
  expect(chased?.settled).toBe(true);

  await x.tx((w) => close(w, id, "cancelled", { kind: "system" }));
  const closed = await claimed(x, "test:cancel-draft");
  expect(closed.closed_at).toBeTruthy();
  const [afterClose] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (afterClose?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:cancel-draft", closed: true, draft: "d-cancel-1" });
  expect(handing.chase_delete_with).toBeUndefined();
  expect(handing.draft_untracked).toBeUndefined();

  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:cancel-draft", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:cancel-draft")).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
  expect((await x.q("select status from core.tasks where id = $1", [id]))[0]?.status).toBe("cancelled");
}, 180_000);

test("repair() closing a gone task with a stored draft keeps the draft and hands it back to withdraw", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "repair-draft", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:repair-draft")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:repair-draft"]);
  const first = await handOff(x, "test:repair-draft", "repair-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key: "test:repair-draft", outcome: "chased", draft: "d-repair-1" } }]);
  expect(chased?.settled).toBe(true);

  // The task closes while the module misses the event: its row still says open and is not due.
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  await settled(x, "the close event settles the row", async () => Boolean((await obligation(x, "test:repair-draft")).closed_at));
  await rows(x, "update mod_open_loops.obligations set closed_at = null, next_at = now() + interval '2 days', claim = null, claim_until = null, decision = null where key = $1", ["test:repair-draft"]);
  await tick(x, "repair-2");
  const closed = await claimed(x, "test:repair-draft");
  expect(closed.closed_at).toBeTruthy();
  expect(closed.draft).toBe("d-repair-1");
  const [afterRepair] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (afterRepair?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:repair-draft", closed: true, draft: "d-repair-1", chase_delete_with: "gmail_draft_delete" });
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:repair-draft", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:repair-draft")).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
}, 180_000);

test("a task done with an untracked chase hands the closed loop back with the one-time warning", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "legacy-closed", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:legacy-closed")));
  // A chase from before draft references were stored: chased_at set, no draft reference.
  await rows(x, "update mod_open_loops.obligations set chased_at = now() - interval '3 days', draft = null, next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:legacy-closed"]);
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  const closed = await claimed(x, "test:legacy-closed");
  expect(closed.closed_at).toBeTruthy();
  const [afterClose] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (afterClose?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:legacy-closed", closed: true, draft: null, draft_untracked: true });
  expect(handing.chase_delete_with).toBeUndefined();
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:legacy-closed", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:legacy-closed")).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
}, 180_000);

test("delivered without draft_withdrawn keeps the draft reference and hands it back for withdrawal", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "delivered-draft", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:delivered-draft")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:delivered-draft"]);
  const first = await handOff(x, "test:delivered-draft", "deliver-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key: "test:delivered-draft", outcome: "chased", draft: "d-deliver-1" } }]);
  expect(chased?.settled).toBe(true);

  // The owner says it arrived: the loop comes due again to be judged.
  await x.tx((w) => comment(w, id, { body: "Sam sent it.", by: { kind: "user", user: x.ownerId } }));
  const second = await claimed(x, "test:delivered-draft");
  const [due2] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(second.claim) } }]);
  const loop2 = (due2?.loops as Dict[])[0] as Dict;
  expect(loop2).toMatchObject({ key: "test:delivered-draft", draft: "d-deliver-1", chase_delete_with: "gmail_draft_delete" });

  const [delivered] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(second.claim), rev: loop2.rev, key: "test:delivered-draft", outcome: "delivered", note: "https://example.test/delivered" } }]);
  expect(delivered?.settled).toBe(true);
  const kept = await obligation(x, "test:delivered-draft");
  expect(kept).toMatchObject({ draft: "d-deliver-1", decision: { outcome: "delivered" } });
  expect(kept.chased_at).toBeTruthy();
  expect(kept.closed_at).toBeNull();

  // The dispatcher closes the task; the closed loop comes back with the same draft to withdraw.
  await tick(x, "deliver-2");
  const closed = await claimed(x, "test:delivered-draft");
  expect(closed.closed_at).toBeTruthy();
  expect(closed.draft).toBe("d-deliver-1");
  const [afterClose] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (afterClose?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:delivered-draft", closed: true, draft: "d-deliver-1", chase_delete_with: "gmail_draft_delete" });
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:delivered-draft", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:delivered-draft")).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
  expect((await x.q("select status from core.tasks where id = $1", [id]))[0]?.status).toBe("done");
}, 180_000);

test("the 90-day prune keeps a closed loop until its pending draft is withdrawn, then drops it", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "prune-draft", { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "the loop row exists", async () => Boolean(await obligation(x, "test:prune-draft")));
  await x.tx((w) => close(w, id, "done", { kind: "system" }));
  await settled(x, "the task close closes the loop", async () => Boolean((await obligation(x, "test:prune-draft")).closed_at));
  // An old closed row whose draft was never withdrawn stays reachable and is not pruned.
  await rows(x, "update mod_open_loops.obligations set closed_at = now() - interval '100 days', draft = 'd-prune', chased_at = now(), next_at = now(), claim = null, claim_until = null, decision = null where key = $1", ["test:prune-draft"]);
  await tick(x, "prune-1");
  const closed = await claimed(x, "test:prune-draft");
  expect(closed.draft).toBe("d-prune");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closed.claim) } }]);
  const handing = (due?.loops as Dict[])[0] as Dict;
  expect(handing).toMatchObject({ key: "test:prune-draft", closed: true, draft: "d-prune", chase_delete_with: "gmail_draft_delete" });
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closed.claim), rev: handing.rev, key: "test:prune-draft", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  await tick(x, "prune-2");
  await settled(x, "the withdrawn row is pruned", async () => !(await obligation(x, "test:prune-draft")));
}, 180_000);

test("withdrawing a shared draft clears it from a sibling already marked delivered", async () => {
  h = await loopsWorld();
  const x = h;
  const shared = { ...GMAIL_ORIGIN, conversation: "gmail:t-shared-delivered", thread: "t-shared-delivered" };
  await waitingOn(x, "deliv-shared-a", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "deliv-shared-b", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "both loop rows exist", async () => Boolean(await obligation(x, "test:deliv-shared-a")) && Boolean(await obligation(x, "test:deliv-shared-b")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key in ('test:deliv-shared-a', 'test:deliv-shared-b')");
  for (const [key, slot] of [["test:deliv-shared-a", "deliv-shared-1"], ["test:deliv-shared-b", "deliv-shared-2"]] as const) {
    const claim = await handOff(x, key, slot);
    const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
    const loop = (due?.loops as Dict[])[0] as Dict;
    const [done] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key, outcome: "chased", draft: "d-shared-deliv" } }]);
    expect(done?.settled).toBe(true);
  }

  // Hold the dispatcher so A can stay open with its delivered decision while B withdraws the shared draft.
  await holdModule(x, "open-loops");
  await rows(x, "update mod_open_loops.obligations set next_at = now(), claim = 'shared-a-claim', claim_until = now() + interval '30 minutes' where key = 'test:deliv-shared-a'");
  const [dueA] = await asAgent(x, [{ tool: "loops_due", args: { claim: "shared-a-claim" } }]);
  const loopA = (dueA?.loops as Dict[])[0] as Dict;
  const [delivered] = await asAgent(x, [{ tool: "loop_decide", args: { claim: "shared-a-claim", rev: loopA.rev, key: "test:deliv-shared-a", outcome: "delivered", note: "https://example.test/delivered" } }]);
  expect(delivered?.settled).toBe(true);
  expect((await obligation(x, "test:deliv-shared-a")).draft).toBe("d-shared-deliv");

  await rows(x, "update mod_open_loops.obligations set next_at = now(), claim = 'shared-b-claim', claim_until = now() + interval '30 minutes' where key = 'test:deliv-shared-b'");
  const [dueB] = await asAgent(x, [{ tool: "loops_due", args: { claim: "shared-b-claim" } }]);
  const loopB = (dueB?.loops as Dict[])[0] as Dict;
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: "shared-b-claim", rev: loopB.rev, key: "test:deliv-shared-b", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:deliv-shared-a")).toMatchObject({ draft: null, chased_at: null, decision: { outcome: "delivered" }, closed_at: null });
}, 180_000);

test("replacing a chase draft leaves a closed sibling's old draft due for withdrawal", async () => {
  h = await loopsWorld();
  const x = h;
  const shared = { ...GMAIL_ORIGIN, conversation: "gmail:t-closed-replace", thread: "t-closed-replace" };
  const idA = await waitingOn(x, "closed-replace-a", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await waitingOn(x, "closed-replace-b", { origin: shared, counterparty: { name: "Sam", address: "sam@example.test" } });
  await settled(x, "both loop rows exist", async () => Boolean(await obligation(x, "test:closed-replace-a")) && Boolean(await obligation(x, "test:closed-replace-b")));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key in ('test:closed-replace-a', 'test:closed-replace-b')");
  for (const [key, slot] of [["test:closed-replace-a", "closed-replace-1"], ["test:closed-replace-b", "closed-replace-2"]] as const) {
    const claim = await handOff(x, key, slot);
    const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
    const loop = (due?.loops as Dict[])[0] as Dict;
    const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key, outcome: "chased", draft: "d-replace-old" } }]);
    expect(chased?.settled).toBe(true);
  }

  // A's task closes while the shared draft is pending, so A is handed back for withdrawal.
  await x.tx((w) => close(w, idA, "done", { kind: "system" }));
  const closedA = await claimed(x, "test:closed-replace-a");
  expect(closedA.closed_at).toBeTruthy();
  expect(closedA.draft).toBe("d-replace-old");

  // B chases with a new draft; creating it did not delete the old one, so A keeps its reference and stays due.
  const claimB = await handOff(x, "test:closed-replace-b", "closed-replace-3");
  const [dueB] = await asAgent(x, [{ tool: "loops_due", args: { claim: claimB } }]);
  const loopB = (dueB?.loops as Dict[])[0] as Dict;
  const [replaced] = await asAgent(x, [{ tool: "loop_decide", args: { claim: claimB, rev: loopB.rev, key: "test:closed-replace-b", outcome: "chased", draft: "d-replace-new" } }]);
  expect(replaced?.settled).toBe(true);
  const stillPending = await obligation(x, "test:closed-replace-a");
  expect(stillPending.draft).toBe("d-replace-old");
  expect(stillPending.chased_at).toBeTruthy();
  expect(stillPending.next_at).toBeTruthy();

  // The closed sibling still comes back to withdraw the old draft.
  const [dueA] = await asAgent(x, [{ tool: "loops_due", args: { claim: String(closedA.claim) } }]);
  const handing = ((dueA?.loops as Dict[]) ?? []).find((l) => l.key === "test:closed-replace-a") as Dict;
  expect(handing).toMatchObject({ closed: true, draft: "d-replace-old" });
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim: String(closedA.claim), rev: handing.rev, key: "test:closed-replace-a", outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect(await obligation(x, "test:closed-replace-a")).toMatchObject({ draft: null, chased_at: null, claim: null, next_at: null });
}, 180_000);

test("a closed loop and a new loop sharing a key are told apart by task when they share one claim", async () => {
  h = await loopsWorld();
  const x = h;
  const key = "test:shared-key";
  const evidence = { origin: GMAIL_ORIGIN, counterparty: { name: "Sam", address: "sam@example.test" } };
  const idA = await waitingOn(x, "shared-key", evidence);
  await settled(x, "the first loop row exists", async () => Boolean(await obligation(x, key)));
  await rows(x, "update mod_open_loops.obligations set next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", [key]);
  const first = await handOff(x, key, "shared-key-1");
  const [due1] = await asAgent(x, [{ tool: "loops_due", args: { claim: first } }]);
  const loop1 = (due1?.loops as Dict[])[0] as Dict;
  const [chased] = await asAgent(x, [{ tool: "loop_decide", args: { claim: first, rev: loop1.rev, key, outcome: "chased", draft: "d-shared-key" } }]);
  expect(chased?.settled).toBe(true);

  // The first task closes with the draft pending, then a new task files the same key.
  await x.tx((w) => close(w, idA, "done", { kind: "system" }));
  await settled(x, "the first task closes its loop", async () => Boolean((await obligation(x, key)).closed_at));
  const idB = await x.tx((w) => createTask(w, { title: "Sam: quote shared-key again", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", labels: ["waiting-on"], file: { key, filer: "test", evidence } }));
  await settled(x, "the second task becomes a row", async () => (await rows(x, "select 1 from mod_open_loops.obligations where key = $1", [key])).length === 2);
  await rows(x, "update mod_open_loops.obligations set next_at = now(), claim = null, claim_until = null where key = $1", [key]);
  await tick(x, "shared-key-2");
  await settled(x, "both rows share one claim", async () => {
    const rs = await rows(x, "select claim, rev from mod_open_loops.obligations where key = $1", [key]);
    return rs.length === 2 && Boolean(rs[0]?.claim) && rs[0]?.claim === rs[1]?.claim && Number(rs[0]?.rev) === Number(rs[1]?.rev);
  });
  const claimedRows = await rows(x, "select task_id, number, claim, rev, closed_at from mod_open_loops.obligations where key = $1 order by number", [key]);
  const closedRow = claimedRows.find((r) => r.closed_at != null);
  const openRow = claimedRows.find((r) => r.closed_at == null);
  expect(closedRow).toBeTruthy();
  expect(openRow).toBeTruthy();
  const claim = String(closedRow?.claim);
  const [dueBoth] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  expect((dueBoth?.loops as Dict[]).map((l) => l.task)).toEqual([Number(openRow?.number), Number(closedRow?.number)].sort((a, b) => a - b));

  // Without the task number the shared key is refused as ambiguous instead of deciding the wrong row.
  const [ambiguous] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: Number(closedRow?.rev), key, outcome: "waiting" } }]);
  expect(String(ambiguous?.refused)).toContain("more than one loop shares");
  const [withdrawn] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: Number(closedRow?.rev), key, task: Number(closedRow?.number), outcome: "waiting", draft_withdrawn: true } }]);
  expect(withdrawn?.settled).toBe(true);
  expect((await rows(x, "select draft, chased_at, closed_at from mod_open_loops.obligations where task_id = $1", [closedRow?.task_id]))[0]).toMatchObject({ draft: null, chased_at: null });
  const [openDone] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: Number(openRow?.rev), key, task: Number(openRow?.number), outcome: "waiting" } }]);
  expect(openDone?.settled).toBe(true);
  expect((await x.q("select status from core.tasks where id = $1", [idB]))[0]?.status).toBe("open");
}, 180_000);

test("new evidence invalidates an older run's answer, and a reply is never a close", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "b");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:b")));
  const claim = await handOff(x, "test:b", "2");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const rev = ((due?.loops as Dict[])[0] as Dict).rev;
  // The owner writes on the task while the run holds the claim: the row's rev moves.
  await x.tx((w) => comment(w, id, { body: "Sam says Friday", by: { kind: "user", user: x.ownerId } }));
  await settled(x, "the owner's words are evidence", async () => Number((await obligation(x, "test:b")).rev) > Number(rev));
  const changed = await obligation(x, "test:b");
  expect(Date.parse(String(changed.next_at))).toBeGreaterThan(Date.now() - 60_000);
  const detected = (await x.tx((w) => fleetStatus(w.tx, w.ws, new Date(), 0, { gate: consumerGate(x.host) }))).stale_worklist.items.find((i) => i.module === "open-loops");
  expect(detected).toBeUndefined();
  expect((await obligation(x, "test:b")).claim).not.toBe(claim);
  const [stale] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev, key: "test:b", outcome: "waiting" } }]);
  expect(String(stale?.refused)).toContain("stale");
  expect((await x.q("select status from core.tasks where id = $1", [id]))[0]?.status).toBe("open");
}, 180_000);

test("delivered closes the task by key; a closed task closes its row", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "c");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:c")));
  const claim = await handOff(x, "test:c", "3");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const rev = ((due?.loops as Dict[])[0] as Dict).rev;
  await asAgent(x, [{ tool: "loop_decide", args: { claim, rev, key: "test:c", outcome: "delivered", note: "https://example.test/quote" } }]);
  await tick(x, "3b");
  await settled(x, "the task is closed by the dispatcher", async () => (await x.q("select status from core.tasks where id = $1", [id]))[0]?.status === "done");
  await settled(x, "and its row is closed", async () => Boolean((await obligation(x, "test:c")).closed_at));
}, 180_000);

test("a loop with no conversation (a meeting commitment) cannot be chased and says why, once, on its task", async () => {
  h = await loopsWorld();
  const x = h;
  const id = await waitingOn(x, "d", { origin: { connection: "meetings", account: "", conversation: "m1", at: "2026-12-01T09:00:00Z" }, counterparty: { name: "Dana" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:d")));
  const claim = await handOff(x, "test:d", "4");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(String(loop.cannot_chase)).toContain("offers no draft");
  const [refused] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:d", outcome: "chased", draft: "x" } }]);
  expect(String(refused?.refused)).toContain("cannot chase");
  await tick(x, "4b");
  await settled(x, "the reason is on the task", async () => (await x.q("select 1 from core.comments where task_id = $1 and body like '%cannot chase%'", [id])).length === 1);
  await tick(x, "4c");
  await x.core.pass();
  expect((await x.q("select 1 from core.comments where task_id = $1 and body like '%cannot chase%'", [id])).length).toBe(1);
}, 180_000);

test("a conversation that cannot be read keeps the loop owed, backs off for a day and forbids a chase", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "e", { origin: { ...ORIGIN, conversation: "slack:CFAIL:1700000000.000100", thread: "1700000000.000100" }, counterparty: { name: "Sam" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:e")));
  const claim = await handOff(x, "test:e", "5");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const loop = (due?.loops as Dict[])[0] as Dict;
  expect(String(loop.read_failed)).toContain("channel_not_found");
  const failed = await obligation(x, "test:e");
  expect(failed.read_failed).toContain("channel_not_found");
  // The failed read pushes the next look a day out instead of leaving the claim query's 30–60 minute cadence.
  expect(Date.parse(String(failed.next_at)) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  const [refused] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:e", outcome: "chased", draft: "x" } }]);
  expect(String(refused?.refused)).toContain("could not be read");
  // No outcome is accepted on a read that failed: not delivered, and not a wait that would postpone the retry.
  for (const outcome of ["delivered", "waiting"]) {
    const [r] = await asAgent(x, [{ tool: "loop_decide", args: { claim, rev: loop.rev, key: "test:e", outcome } }]);
    expect(String(r?.refused)).toContain("could not be read");
  }
  // The claim's 30-minute lease lapsing does not wake another run for the same failed read.
  await rows(x, "update mod_open_loops.obligations set claim_until = now() - interval '1 minute' where key = $1", ["test:e"]);
  await tick(x, "5b");
  const at = (await rows(x, "select position from events.log where source = 'open-loops' and source_id = $1", ["tick:work:5b"]))[0];
  expect(at?.position).toBeTruthy();
  await until("the dispatcher runs the tick", async () => {
    await x.core.pass();
    const own = (await rows(x, "select position from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = 'open-loops' and handler = 'own'", [x.ws]))[0];
    return own && at && Number(own.position) >= Number(at.position);
  }, 20_000);
  const waiting = await obligation(x, "test:e");
  expect(waiting.claim).toBe(claim);
  expect(waiting.fails).toBe(failed.fails);
  // Restore the lease so the reread keeps the row off the worklist while this run can still judge it.
  await rows(x, "update mod_open_loops.obligations set claim_until = now() + interval '30 minutes' where key = $1", ["test:e"]);
  // A successful reread under the same claim clears the failure and sets the next check at the claim's lease end.
  await rows(x, "update mod_open_loops.obligations set resource = 'C1' where key = $1", ["test:e"]);
  const [recovered] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const readable = (recovered?.loops as Dict[])[0] as Dict;
  expect(readable.read_failed).toBeUndefined();
  expect(JSON.stringify(readable.thread)).toContain("(C1:1700000000.000100)");
  const recoveredRow = await obligation(x, "test:e");
  expect(recoveredRow.read_failed).toBeNull();
  expect(Date.parse(String(recoveredRow.next_at))).toBe(Date.parse(String(recoveredRow.claim_until)));
  // A fresh claim after the lease then lets a normal judgment settle the loop and resume its schedule.
  await rows(x, "update mod_open_loops.obligations set claim = null, claim_until = null where key = $1", ["test:e"]);
  const retry = await handOff(x, "test:e", "5c");
  const [again] = await asAgent(x, [{ tool: "loops_due", args: { claim: retry } }]);
  const reread = (again?.loops as Dict[])[0] as Dict;
  expect(reread.read_failed).toBeUndefined();
  const [accepted] = await asAgent(x, [{ tool: "loop_decide", args: { claim: retry, rev: reread.rev, key: "test:e", outcome: "waiting" } }]);
  expect(accepted?.settled).toBe(true);
  const resumed = await obligation(x, "test:e");
  expect(resumed.claim).toBeNull();
  expect(resumed.read_failed).toBeNull();
  expect(Date.parse(String(resumed.next_at))).toBeGreaterThan(Date.now());
}, 180_000);

test("an ordinary message in the chat, with no thread root, is evidence for the open ask in that chat", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "h");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:h")));
  const item = (id: string, author: string, at: string) => ({ source: "slack", connection: "slack", kind: "message", at, body: { resource: "C1", id, object: id, author, text: "sent" } });
  // Someone else in the chat, or before the ask, changes nothing; the counterparty answering with a plain message does.
  await deliveredItem(x, item("C1:1700000900.000100", "u-other", "2026-12-02T09:00:00Z"));
  await deliveredItem(x, item("C1:1700000900.000200", "u-sam", "2026-11-01T09:00:00Z"));
  expect((await obligation(x, "test:h")).rev).toBe(0);
  await deliveredItem(x, item("C1:1700000900.000300", "u-sam", "2026-12-02T09:00:00Z"));
  const row = await obligation(x, "test:h");
  expect(row.rev).toBe(1);
  expect(row.evidence).toMatchObject([{ by: "u-sam", kind: "reply" }]);
}, 180_000);

test("a waiting-on task filed while Open Loops missed the event is adopted by the tick, and a closed one is dropped", async () => {
  h = await loopsWorld();
  const x = h;
  const kept = await waitingOn(x, "f");
  const gone = await waitingOn(x, "g");
  await settled(x, "both rows exist", async () => Boolean(await obligation(x, "test:f")) && Boolean(await obligation(x, "test:g")));
  // The module missed both events: its rows are gone for one task, and its row for the other still says open.
  await rows(x, "delete from mod_open_loops.obligations where key = 'test:f'");
  await x.tx((w) => close(w, gone, "done", { kind: "system" }));
  await rows(x, "update mod_open_loops.obligations set closed_at = null where key = 'test:g'");
  await tick(x, "6");
  await settled(x, "the open task is adopted and the closed one dropped", async () => Boolean(await obligation(x, "test:f")) && Boolean((await obligation(x, "test:g")).closed_at));
  expect(kept).toBeTruthy();
}, 180_000);

test("a waiting-on task nobody filed is adopted with an owner filing, then followed and closed by key", async () => {
  h = await loopsWorld();
  const x = h;
  // Made by a plain agent's task_create: a label, no filing.
  const id = await x.tx((w) => createTask(w, { title: "Sam owes the quote", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", labels: ["waiting-on"] }));
  const adopted = `open-loops:adopted:${id}`;
  await settled(x, "the tick files its own key on it", async () => {
    await tick(x, `7-${step++}`);
    return (await x.q("select role, filer from core.task_markers where task_id = $1 and marker = $2", [id, adopted])).length === 1;
  });
  expect((await x.q("select role, filer from core.task_markers where task_id = $1 and marker = $2", [id, adopted]))[0]).toMatchObject({ role: "owner", filer: "open-loops" });
  await settled(x, "the next look follows it", async () => {
    await tick(x, `7-${step++}`);
    return Boolean(await obligation(x, adopted));
  });
  const claim = await handOff(x, adopted, "7z");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  const rev = ((due?.loops as Dict[])[0] as Dict).rev;
  await asAgent(x, [{ tool: "loop_decide", args: { claim, rev, key: adopted, outcome: "delivered", note: "https://example.test/quote" } }]);
  await tick(x, "7y");
  await settled(x, "it is closed by key", async () => (await x.q("select status from core.tasks where id = $1", [id]))[0]?.status === "done");
}, 180_000);

test("an adoption is refused on a task without the label, a closed task, and a second adoption by the same module", async () => {
  h = await loopsWorld();
  const x = h;
  const mk = (labels: string[]) => x.tx((w) => createTask(w, { title: "t", assignee: { user: x.ownerId }, by: { kind: "system" }, authority: "external", labels }));
  const adopt = (task: TaskId, key: string) => x.tx(async (w) => {
    const r = await attachFilingToTask(w, task, { key, filer: "open-loops" }, { kind: "system" }, ["waiting-on"]);
    return typeof r === "object" ? r.why : "adopted";
  });
  expect(await adopt(await mk(["todo"]), "open-loops:adopted:a")).toMatch(/no label this module closes/);
  const done = await mk(["waiting-on"]);
  await x.tx((w) => close(w, done, "done", { kind: "system" }));
  expect(await adopt(done, "open-loops:adopted:b")).toMatch(/only an open task is adopted/);
  const open = await mk(["waiting-on"]);
  expect(await adopt(open, "open-loops:adopted:c")).toBe("adopted");
  expect(await adopt(open, "open-loops:adopted:c")).toBe("adopted");
  expect(await adopt(open, "open-loops:adopted:d")).toMatch(/already carries a filing of open-loops/);
}, 180_000);

test("the same promise restated elsewhere joins the loop: its origin is evidence and the loop is judged again", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "s");
  await settled(x, "the task becomes a row", async () => Boolean(await obligation(x, "test:s")));
  // Judged once: not due until the quiet days pass; drop any claim a background pass took right after adoption.
  await rows(x, "update mod_open_loops.obligations set judged_at = now(), next_at = now() + interval '2 days', claim = null, claim_until = null where key = $1", ["test:s"]);
  const before = await obligation(x, "test:s");
  // A producer's `same` decision: an evidence filing on the open obligation, with the later message's origin as the vendor gives it.
  const origin = { connection: "google_workspace", account: "owner@example.com", resource: "owner@example.com", thread: "t9", message: "owner@example.com:m9", url: "https://mail.example/t9", at: "2026-12-02T09:00:00Z" };
  const attach = () => x.tx((w) => attachFiling(w, "test:s", { key: "test:s:again", filer: "test", role: "evidence", evidence: { origin, counterparty: { address: "U-SAM" }, action: "Sam restated the quote by email." } }, { kind: "system" }));
  await attach();
  await settled(x, "the origin is evidence and the loop is handed over", async () => Boolean((await obligation(x, "test:s"))?.claim));
  const after = await obligation(x, "test:s");
  expect(after.rev).toBe(before.rev + 1);
  expect(after.evidence).toEqual([expect.objectContaining({ by: "u-sam", kind: "origin", item: "test:s:again", origin })]);
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim: after.claim } }]);
  expect((due?.loops as Dict[])[0]).toMatchObject({ key: "test:s", new_evidence: [expect.objectContaining({ kind: "origin", origin })] });
  // The same filing again adds nothing.
  await attach();
  await x.core.pass();
  expect((await obligation(x, "test:s")).evidence).toHaveLength(1);
  // Adopted later (Open Loops turned on after the second origin was filed): the origin is evidence from the start.
  await rows(x, "delete from mod_open_loops.obligations where key = $1", ["test:s"]);
  await tick(x, "readopt");
  await settled(x, "the task is adopted again", async () => Boolean(await obligation(x, "test:s")));
  expect((await obligation(x, "test:s")).evidence).toEqual([expect.objectContaining({ kind: "origin", item: "test:s:again" })]);
}, 180_000);

test("only a message answers an ask: a label change in its conversation does not make the loop due", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "i");
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:i")));
  const item = (kind: string, id: string) => ({ source: "slack", connection: "slack", kind, at: "2026-12-02T09:00:00Z", body: { resource: "C1", id, object: id, thread: "1700000000.000100", author: "u-sam", text: "x" } });
  await deliveredItem(x, item("label_added", "C1:1700000000.000100:label:1"));
  await deliveredItem(x, item("reaction_added", "C1:1700000000.000100:reaction:1"));
  expect((await obligation(x, "test:i")).rev).toBe(0);
  await deliveredItem(x, item("message", "C1:1700000000.000200"));
  expect((await obligation(x, "test:i")).rev).toBe(1);
}, 180_000);

test("a filing's raw origin (resource and thread, no conversation) is read first: the row keeps the source's own thread id and matches by the key Intake stores", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "j", { origin: { connection: "slack", account: "", resource: "C1", thread: "abc=def+1", at: "2026-12-01T09:00:00Z" }, counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:j")));
  expect(await obligation(x, "test:j")).toMatchObject({ thread: "abc=def+1", resource: "C1", conv: "slack:C1:abc-def-1" });
  await deliveredItem(x, { source: "slack", connection: "slack", kind: "message", at: "2026-12-02T09:00:00Z", body: { resource: "C1", id: "C1:1700000000.000200", thread: "abc=def+1", author: "u-sam", text: "x" } });
  expect((await obligation(x, "test:j")).rev).toBe(1);
}, 180_000);

test("a workspace-qualified Slack channel in the origin's conversation keeps its whole resource", async () => {
  h = await loopsWorld();
  const x = h;
  await waitingOn(x, "k", { origin: { connection: "slack", account: "", conversation: "slack:T1:C9:1700000000.000100", thread: "1700000000.000100", at: "2026-12-01T09:00:00Z" }, counterparty: { name: "Sam", address: "u-sam" } });
  await settled(x, "the row exists", async () => Boolean(await obligation(x, "test:k")));
  expect(await obligation(x, "test:k")).toMatchObject({ resource: "T1:C9", conv: "slack:T1:C9:1700000000.000100" });
  // The read names the channel alone, not the workspace in front of it.
  const claim = await handOff(x, "test:k", "8");
  const [due] = await asAgent(x, [{ tool: "loops_due", args: { claim } }]);
  expect(JSON.stringify((due?.loops as Dict[])[0]?.thread)).toContain("(C9:1700000000.000100)");
}, 180_000);

test("a date-only due date is that day on the owner's clock, an explicit offset keeps its instant", async () => {
  h = await loopsWorld();
  const x = h;
  await x.q("insert into core.settings (workspace_id, key, value) values ($1, 'timezone', to_jsonb($2::text)) on conflict (workspace_id, key) do update set value = excluded.value", [x.ws, "America/Los_Angeles"]);
  const origin = { ...ORIGIN, at: "2026-12-01T09:00:00Z" };
  await waitingOn(x, "dated", { origin, counterparty: { name: "Sam", address: "u-sam" }, due: "2026-12-02" });
  await waitingOn(x, "stamped", { origin, counterparty: { name: "Sam", address: "u-sam" }, due: "2026-12-02T09:00:00+04:00" });
  await settled(x, "both are rows", async () => Boolean((await obligation(x, "test:dated")) && (await obligation(x, "test:stamped"))));
  // Midnight of 2 December in Los Angeles is 08:00 UTC, not 00:00 UTC (the evening of the 1st there).
  expect(new Date((await obligation(x, "test:dated")).due_at).toISOString()).toBe("2026-12-02T08:00:00.000Z");
  expect(new Date((await obligation(x, "test:stamped")).due_at).toISOString()).toBe("2026-12-02T05:00:00.000Z");
}, 60_000);

test("re-filing a waiting-on task with a corrected deadline refreshes or clears the loop's due date", async () => {
  h = await loopsWorld();
  const x = h;
  const origin = { ...ORIGIN, at: "2026-12-01T09:00:00Z" };
  const party = { name: "Sam", address: "u-sam" };
  const task = await waitingOn(x, "due-fix", { origin, counterparty: party, due: "2026-12-02" });
  await settled(x, "the loop is adopted", async () => Boolean(await obligation(x, "test:due-fix")));
  expect(new Date((await obligation(x, "test:due-fix")).due_at).toISOString()).toBe("2026-12-02T00:00:00.000Z");
  const refile = (evidence: Dict) =>
    x.tx((w) =>
      createTask(w, {
        title: "Sam: quote due-fix",
        assignee: { user: x.ownerId },
        by: { kind: "system" },
        authority: "external",
        labels: ["waiting-on"],
        file: { key: "test:due-fix", filer: "test", closed: true, reconcile: true, evidence },
      }),
    );
  expect(await refile({ origin, counterparty: party, due: "2026-12-09" })).toBe(task);
  await settled(x, "the loop's due date refreshes", async () => {
    const due = (await obligation(x, "test:due-fix")).due_at;
    return due != null && new Date(due).toISOString() === "2026-12-09T00:00:00.000Z";
  });
  expect(await refile({ origin, counterparty: party })).toBe(task);
  await settled(x, "the loop's due date clears", async () => (await obligation(x, "test:due-fix")).due_at == null);
  expect(await rows(x, "select count(*)::int as n from mod_open_loops.obligations where key = 'test:due-fix'")).toEqual([{ n: 1 }]);
}, 180_000);

test("event handlers make no host calls: on_task and on_item queue the event and ask for the work pass", async () => {
  h = await loopsWorld();
  const x = h;
  const { ctx, hostCalls } = strictModuleApi(x, "open-loops", 5_000);
  const item = { position: "950000", source: "slack", connection: "slack", kind: "message", at: "2026-12-02T09:00:00Z", body: { resource: "C1", id: "C1:host-free", object: "C1:host-free", thread: "1700000000.000100", author: "u-sam", text: "x" } };
  expect(await handle("on_item", { events: [item] }, ctx)).toEqual([{ position: "950000", kind: "emit", event: "open-loops.due", body: {} }]);
  const task = { position: "950001", source: "core", kind: "task.created", taskId: "t-host-free", body: {} };
  expect(await handle("on_task", { events: [task] }, ctx)).toEqual([{ position: "950001", kind: "emit", event: "open-loops.due", body: {} }]);
  expect(hostCalls).toEqual([]);
  expect(await rows(x, "select handler from mod_open_loops.inbox order by position")).toEqual([{ handler: "on_item" }, { handler: "on_task" }]);
}, 60_000);

test("a work pass without room leaves its queued event and asks for the next pass", async () => {
  h = await loopsWorld();
  const x = h;
  const event = { position: "960001", source: "core", kind: "task.created", taskId: "t-roomless", body: {} };
  await rows(x, "insert into mod_open_loops.inbox (position, handler, event) values ('960001', 'on_task', $1)", [JSON.stringify(event)]);
  const r = await x.host.workers.invoke("open-loops", "subscriber:open-loops.own", { events: [{ position: "960002", source: "open-loops", kind: "open-loops.due", actor: { kind: "system" }, body: {} }] }, 4_500);
  if (!("ok" in r)) throw new Error(r.why);
  expect(r.value).toEqual([{ position: "960002", kind: "emit", event: "open-loops.due", body: {} }]);
  expect(await rows(x, "select position from mod_open_loops.inbox")).toEqual([{ position: "960001" }]);
}, 60_000);

test("a work pass cut mid-inbox commits the rows it settled, keeps their effects, and the next pass continues", async () => {
  h = await loopsWorld();
  const x = h;
  const first = { position: "970001", source: "core", kind: "task.filed", taskId: "t-loop-1", body: {} };
  const second = { position: "970002", source: "core", kind: "task.filed", taskId: "t-loop-2", body: {} };
  await rows(x, "insert into mod_open_loops.inbox (position, handler, event) values ('970001', 'on_task', $1), ('970002', 'on_task', $2)", [JSON.stringify(first), JSON.stringify(second)]);
  let cut = false;
  const host = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "points.read" || fn === "agents.directory") return [];
    if (fn === "settings.read") return { open_loops_quiet_days: { value: 2 }, timezone: { value: "UTC" } };
    if (fn === "tasks.find") {
      if (args["task"] === "t-loop-1") return { tasks: [{ task: "t-loop-1", number: 1, status: "open", labels: ["waiting-on"], filings: [], created_at: "2026-12-01T09:00:00Z" }] };
      if (!cut) {
        cut = true;
        throw new PassCut("the page cut");
      }
      return { tasks: [] };
    }
    throw new Error(`unexpected host call ${fn}`);
  };
  const ctx = {
    call: { id: "own-cut", signal: new AbortController().signal, deadline: () => Date.now() + 20_000 },
    db: moduleDb(x, "open-loops"),
    host,
    events: { append: () => Promise.reject(new Error("unexpected append")) },
    http: { fetch: () => Promise.reject(new Error("unexpected http")) },
    tools: { call: () => Promise.reject(new Error("unexpected tool")) },
  } as unknown as HostApi;
  const wake = (position: string) => handle("own", { events: [{ position, source: "open-loops", kind: "open-loops.due", actor: { kind: "system" }, body: {} }] }, ctx);
  const one = await wake("970100");
  // The adoption settled before the cut; its effect and a continuation survive, and the cut row waits.
  expect(one).toEqual([
    expect.objectContaining({ position: "970100", kind: "create_task", owner: true, key: "open-loops:adopted:t-loop-1" }),
    { position: "970100", kind: "emit", event: "open-loops.due", body: {} },
  ]);
  expect(await rows(x, "select position from mod_open_loops.inbox order by position::bigint")).toEqual([{ position: "970002" }]);
  expect(await rows(x, "select position from mod_open_loops.deliveries where position like 'own-inbox|%'")).toEqual([]);
  expect(await rows(x, "select position from mod_open_loops.deliveries where position = 'own|970100'")).toEqual([{ position: "own|970100" }]);
  // The next pass settles the rest.
  const two = await wake("970101");
  expect(two).toEqual([]);
  expect(await rows(x, "select position from mod_open_loops.inbox")).toEqual([]);
}, 60_000);
