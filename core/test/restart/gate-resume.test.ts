import { afterEach, expect, test } from "bun:test";
import type { TaskId } from "../../src/kinds/index.ts";
import { SILENT, supervise } from "../../src/proc/index.ts";
import { until } from "../until.ts";
import { gateWaits } from "./gate-kit.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

const { ended, pendingDecision } = gateWaits(() => g);

// Absurd's lease timer shares the worker's event loop, so a synchronously blocked loop needs a watchdog in another
// process: the child pings over IPC (`pingParent`), and silence for two leases gets it killed and restarted.
function watchdog(cmd: string[], o: { leaseSeconds: number; env?: Record<string, string> }) {
  const kills: { at: number; pid: number }[] = [];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...o.env })) if (v !== undefined) env[k] = v;
  const sup = supervise({ name: "engine", argv: cmd, env, cwd: process.cwd(), livenessMs: o.leaseSeconds * 1000, backoff: { firstMs: 1000, maxMs: 30_000 }, ipc: "node" });
  let pid = sup.pid();
  sup.on("up", () => {
    pid = sup.pid();
  });
  sup.on("down", (why) => {
    if (why === SILENT && pid !== undefined) kills.push({ at: Date.now(), pid });
  });
  return { kills, pid: () => sup.pid(), stop: () => sup.stop() };
}

test("blocked loop is killed from outside the worker", async () => {
  g = await gate();
  const sup = watchdog(["bun", g.workerFile], { leaseSeconds: 2, env: g.workerEnv({ BLOCK_MS: "10000" }) });
  try {
    const task = await g.task("block once");
    await g.marker("in:block");
    const blockedAt = Date.now();
    const pid = sup.pid();
    await until("the watchdog's kill", async () => sup.kills.length > 0, 7_000);
    expect(sup.kills[0]?.at).toBeLessThan(blockedAt + 7_000);
    await until("a new worker", async () => sup.pid() !== pid);
    expect((await ended(task)).state).toBe("done");
    expect((await g.counts())["before-block"]).toBe(1);
    expect(await g.q("select 1 from core.tasks where title = 'after the block'")).toHaveLength(1);
  } finally {
    await sup.stop();
  }
}, 60_000);

test("healthy async work is never killed", async () => {
  g = await gate();
  const sup = watchdog(["bun", g.workerFile], { leaseSeconds: 3, env: g.workerEnv({ ASYNC_MS: "20000", LEASE_SECONDS: "3" }) });
  try {
    await until("the worker to start", async () => (await g?.q("select 1 from public.test_markers where name like 'ready:%'"))?.length === 1, 20_000);
    const pid = sup.pid();
    const task = await g.task("block slowly");
    expect((await ended(task, 90_000)).state).toBe("done");
    expect([sup.kills.length, sup.pid(), (await g.attempt(task)).length]).toEqual([0, pid, 1]);
  } finally {
    await sup.stop();
  }
}, 120_000);

// Process A parks; while no worker runs, the run is marked as spawned by an older contract, so B replaces it.
async function parkThenReplace(title: string, parked: (task: TaskId) => Promise<void>, meanwhile: (task: TaskId) => Promise<void>) {
  if (!g) throw new Error("no gate");
  const a = await g.start();
  const task = await g.task(title);
  await parked(task);
  await g.stop(a);
  await meanwhile(task);
  const [run] = await g.attempt(task);
  await g.db.owner.pool.query("update absurd.t_runs set params = jsonb_set(params, '{contract}', '0') where task_id = $1", [run.id]);
  const b = await g.start();
  await until("the successor to finish", async () => (await g?.attempt(task))?.some((r) => r.id !== run.id && r.state === "done") || undefined, 30_000);
  await g.stop(b);
  return { task, old: run.id };
}

test("old approval survives incompatible deployment", async () => {
  g = await gate();
  for (const decision of ["approve", "reject"] as const) {
    await g.q("truncate public.test_counts, public.vendor_calls");
    const { task, old } = await parkThenReplace(`drop ${decision}`, async (t) => void (await pendingDecision(t)), async (t) => {
      const dec = (await g!.q("select * from core.decisions where task_id = $1", [t]))[0];
      expect(await g!.tx((w) => g!.writes.decide(w.tx, w.ws, dec.id, { digest: dec.digest, decision, by: { user: g!.ownerId }, via: "board" }))).toMatchObject({ id: dec.id });
    });
    const runs = await g.q("select completed_payload from absurd.t_runs where task_id = $1", [old]);
    expect(runs[0]?.completed_payload).toMatchObject({ incompatible: true });
    expect([decision, (await g.q("select 1 from core.decisions where task_id = $1", [task])).length, (await g.q("select 1 from core.writes where task_id = $1", [task])).length]).toEqual([decision, 1, 1]);
    expect([decision, await g.vendorCalls(), (await g.counts())["after-send"]]).toEqual([decision, decision === "approve" ? 1 : 0, 1]);
  }
  // A delivered write and an owner reply whose engine event was pruned both carry over to the successor's fresh journal.
  await g.q("truncate public.test_counts, public.vendor_calls");
  const { comment } = await import("../../src/work/index.ts");
  const { task } = await parkThenReplace("sendask carried", async (t) => {
    await until("the reply wait", async () => (await g?.q("select 1 from core.tasks where id = $1 and waiting_on->>'kind' = 'reply'", [t]))?.length === 1, 30_000);
  }, async (t) => {
    await g!.tx((w) => comment(w, t, { body: "the first one", by: g!.owner }));
    await g!.db.owner.pool.query("delete from absurd.e_runs");
  });
  expect([await g.vendorCalls(), (await g.counts())["after-ask"]]).toEqual([1, 1]);
  expect(await g.q("select body from core.comments where task_id = $1 and body like '%the first one%' and author->>'kind' = 'agent'", [task])).toHaveLength(1);
}, 120_000);

test("captured slack message survives a kill", async () => {
  g = await gate();
  const intakeTask = await g.task("intake inbox");
  await g.q("insert into core.subscriptions (workspace_id, agent_id, task_id, sources) values ($1, $2, $3, '{slack}')", [g.ws, g.agent, intakeTask]);
  const fixture = (await import("../fixtures/slack-message.json", { with: { type: "json" } })).default;
  // The child task's insert is the seam: a trigger holds it, uncommitted, until the worker is killed.
  await g.db.owner.pool.query(`create function public.hold_insert() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:createTask')); perform pg_advisory_unlock(hashtext('latch:w:createTask')); return new; end $$;
    create trigger hold_insert before insert on core.tasks for each row when (new.title <> 'intake inbox') execute function public.hold_insert()`);
  const first = await g.start();
  await ended(intakeTask);
  const release = await g.hold("w:createTask");
  const { append } = await import("../../src/events/index.ts");
  const { Actor } = await import("../../src/kinds/index.ts");
  const e = fixture.input;
  await g.tx((w) => append(w.tx, w.ws, { source: e.source, sourceId: e.sourceId, kind: e.kind, actor: Actor.parse(e.actor), body: e.body }));
  await g.waitingOn("w:createTask");
  await g.kill(first);
  await release();
  await g.start();
  await until("Intake's second attempt", async () => (await g?.q("select 1 from core.attempts where task_id = $1 and state = 'done'", [intakeTask]))?.length === 2, 30_000);
  expect(await g.q("select 1 from core.tasks where title = $1", [e.body.text])).toHaveLength(1);
  expect(await g.q("select 1 from events.log where kind = 'attempt.done' and task_id = $1", [intakeTask])).toHaveLength(2);
  expect(await g.q("select 1 from core.inputs where task_id = $1 and key like 'event:%'", [intakeTask])).toHaveLength(1);
  const [sub] = await g.q("select position from core.subscriptions where owner_kind = 'agent'");
  const [ev] = await g.q("select position from events.log where source = $1", [e.source]);
  expect(BigInt(sub.position)).toBeGreaterThanOrEqual(BigInt(ev.position));
}, 60_000);
