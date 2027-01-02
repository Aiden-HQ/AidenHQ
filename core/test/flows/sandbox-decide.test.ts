import { afterAll, expect, test } from "bun:test";
import { z } from "zod";
import { SandboxId, type AgentId, type TaskId } from "../../src/kinds/index.ts";
import { sandboxIdOf, stopSandbox } from "../../src/sandbox/index.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// What the reconciler decides for a box from what the launcher shows of it: its views, its results and the work item's state, on
// the real reconciler and a launcher stub that answers as scripted. Each case is a box of its own in one shared world.

type View = { gen: number; state: "running" | "exited" | "missing"; exitCode?: number; oom?: boolean; hasResult?: boolean; top?: string[]; memoryMb?: number };
const stub = {
  views: new Map<string, View>(),
  results: new Map<string, unknown>(),
  puts: [] as { id: string; gen: number }[],
  deadlines: new Map<string, string | undefined>(),
  stops: [] as string[],
  // Whether a launch is taken: false, the launcher answers busy and the box stays launching. `held` boxes are always refused.
  accept: true,
  held: new Set<string>(),
  // The boxes whose context upload arrived, and what an upload waits on before it answers.
  contexts: [] as string[],
  contextGate: undefined as Promise<void> | undefined,
};
let rig: { l: LoopWorld; stop(): void } | undefined;
afterAll(async () => {
  await rig?.l.close();
  rig?.stop();
});

const viewOf = (id: string, v: View) => ({
  id,
  gen: v.gen,
  state: v.state,
  exitCode: v.exitCode ?? null,
  oom: v.oom ?? false,
  ...(v.top ? { topProcesses: v.top } : {}),
  hasResult: v.hasResult ?? false,
  startedAt: new Date().toISOString(),
  finishedAt: v.state === "exited" ? new Date().toISOString() : null,
});
async function world() {
  if (rig) return rig.l;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const id = /^\/runs\/([^/]+)/.exec(u.pathname)?.[1];
      if (u.pathname === "/runs") return Response.json([...stub.views].map(([k, v]) => viewOf(k, v)));
      if (!id) return new Response("{}", { status: 404 });
      if (u.pathname.endsWith("/progress")) return Response.json({ lines: [], next: Number(u.searchParams.get("after") ?? 0) });
      if (u.pathname.endsWith("/result")) {
        const v = stub.views.get(id);
        return Response.json({ result: stub.results.get(id) ?? null, ...(v?.memoryMb !== undefined ? { memoryMb: v.memoryMb } : {}) });
      }
      if (u.pathname.endsWith("/context")) {
        stub.contexts.push(id);
        await stub.contextGate;
        return Response.json({ ok: true });
      }
      if (req.method === "DELETE") {
        // The container goes with a stop; the removal of a box that ended leaves the views alone.
        if (!u.search.includes("remove") && !u.search.includes("purge")) {
          stub.stops.push(id);
          stub.views.delete(id);
        }
        return Response.json({ ok: true });
      }
      if (req.method === "PUT") {
        const { gen, spec } = z.object({ gen: z.number(), spec: z.looseObject({ sessionJson: z.looseObject({ deadlineAt: z.string() }).optional() }) }).parse(await req.json());
        stub.puts.push({ id, gen });
        stub.deadlines.set(id, spec.sessionJson?.deadlineAt);
        if (!stub.accept || stub.held.has(id)) return new Response("{}", { status: 503 });
        const v: View = { gen, state: "running" };
        stub.views.set(id, v);
        return Response.json(viewOf(id, v));
      }
      return new Response("{}", { status: 503 });
    },
  });
  const l = await loopWorld({
    manualBoxes: true,
    sandbox: { launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" }, backstopMs: 100, computersMax: () => 1000 },
  });
  rig = { l, stop: () => void server.stop(true) };
  return l;
}

// A new agent box on its own task, once its row exists: launching, or running once the launcher takes the launch.
let n = 0;
const agents: Record<string, AgentId> = {};
const agentOf = async (l: LoopWorld, key: string) => (agents[key] ??= await l.agent(key));
async function startBox(agent = "aiden") {
  const l = await world();
  const task: TaskId = await l.task(await agentOf(l, agent), { title: `box ${n++}` });
  const found = await until("the box exists", async () => (await l.q("select id from core.sandboxes where task_id = $1 and spec->>'mode' = 'agent' order by created_at desc limit 1", [task]))[0]);
  const id = SandboxId.parse(found.id);
  const row = async () => (await l.q("select state, gen, relaunches, stop_reason, result, spec from core.sandboxes where id = $1", [id]))[0];
  const putsOf = () => stub.puts.filter((p) => p.id === id);
  return { l, task, id, row, putsOf };
}
type Box = Awaited<ReturnType<typeof startBox>>;
// What the launcher shows changes without telling the reconciler: each look drives a pass first.
const driven = <T>(b: Box, what: string, fn: () => Promise<T | undefined>) =>
  until(what, async () => {
    await b.l.core.sandbox?.pass();
    return fn();
  });
const running = (b: Box, gen = 1) => driven(b, `generation ${gen} runs`, async () => ((await b.row())?.state === "running" && Number((await b.row())?.gen) === gen ? true : undefined));
const exited = async (b: Box) => {
  const r = await driven(b, "the box exits", async () => {
    const x = await b.row();
    return x?.state === "exited" || x?.state === "collected" ? x : undefined;
  });
  return r.result;
};
// A box the launcher keeps busy until the test lets it go: launching, its launch asked for once.
async function launching(): Promise<Box> {
  stub.accept = false;
  try {
    const b = await startBox();
    await until("the launcher is asked", async () => (b.putsOf().length ? true : undefined));
    stub.held.add(b.id);
    expect(await b.row()).toMatchObject({ state: "launching", gen: 1 });
    return b;
  } finally {
    stub.accept = true;
  }
}
const done = { exit: "done", final: "ok", harnessSession: null, steered: [] };
const checkSpec = { module: "m", recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "h" }, repo: "o/r", sha: "a".repeat(40), run: "r", judge: null, policy: null, spec: {} };

test("a box that went away is relaunched at most three times, then lost", async () => {
  const b = await startBox();
  await running(b);
  for (const gen of [2, 3, 4]) {
    stub.views.delete(b.id);
    await running(b, gen);
    expect(await b.row()).toMatchObject({ relaunches: gen - 1, spec: { replaced: true } });
  }
  stub.views.delete(b.id);
  expect(await exited(b)).toEqual({ exit: "lost", why: "missing" });
  expect(b.putsOf().map((p) => p.gen)).toEqual([1, 2, 3, 4]);
});

test("the sandbox id survives a retry", () => {
  expect(sandboxIdOf("item-1", "code:a")).toBe(sandboxIdOf("item-1", "code:a"));
  expect(sandboxIdOf("item-1", "code:a")).toMatch(/^sbx_[0-9a-f]{24}$/);
  expect(sandboxIdOf("item-1", "code:b")).not.toBe(sandboxIdOf("item-1", "code:a"));
});

const TOP = ["4242 4242 3145728 node /workspace/repo/build.js", "17 17 90000 bun test"];
// A running box whose view then becomes `view` (null: gone), with the runner's `result` if it wrote one: how it ends, with no second launch.
const observed: { title: string; view: View | null; result?: unknown; ends: object }[] = [
  { title: "a finished session whose container Docker removed is collected, not relaunched", view: null, result: done, ends: done },
  { title: "oom is a failure, not a relaunch", view: { gen: 1, state: "exited", exitCode: 137, oom: true }, ends: { exit: "harness_failed", why: "oom" } },
  { title: "an oom names the processes the runner sampled", view: { gen: 1, state: "exited", exitCode: 137, oom: true, top: TOP }, ends: { exit: "harness_failed", why: "oom", top: TOP } },
  {
    title: "an oom carries the box's memory limit beside the processes",
    view: { gen: 1, state: "exited", exitCode: 137, oom: true, top: TOP, memoryMb: 8192 },
    ends: { exit: "harness_failed", why: "oom", oom: true, top: TOP, memoryMb: 8192 },
  },
  {
    title: "an oom with no process sample still carries the box's memory limit",
    view: { gen: 1, state: "exited", exitCode: 137, oom: true, memoryMb: 8192 },
    ends: { exit: "harness_failed", why: "oom", oom: true, memoryMb: 8192 },
  },
  {
    title: "a runner that survived the kill keeps its result, with the memory limit and sampled processes beside its words",
    view: { gen: 1, state: "exited", oom: true, hasResult: true, top: ["4242 4242 3145728 node x.js"], memoryMb: 8192 },
    result: { ...done, exit: "harness_failed", why: "the harness failed" },
    ends: { ...done, exit: "harness_failed", why: expect.stringContaining("oom: the box was killed for memory (8192 MiB limit); its top processes at the last sample (pid, pgid, RSS kB, command): 4242 4242 3145728 node x.js; the harness failed") },
  },
  { title: "a session result ends the session", view: { gen: 1, state: "exited", hasResult: true }, result: done, ends: done },
];
for (const c of observed) {
  test(c.title, async () => {
    const b = await startBox();
    await running(b);
    if (c.result !== undefined) stub.results.set(b.id, c.result);
    if (c.view) stub.views.set(b.id, c.view);
    else stub.views.delete(b.id);
    expect(await exited(b)).toMatchObject(c.ends);
    expect(b.putsOf().map((p) => p.gen)).toEqual([1]);
  });
}

test("a memory kill's sampled processes reach the task once a second kill in a row parks it", async () => {
  const b = await startBox();
  await running(b);
  stub.views.set(b.id, { gen: 1, state: "exited", exitCode: 137, oom: true, memoryMb: 8192 });
  await exited(b);
  // The first kill is the machinery's: the item resumes by itself, in a new box.
  await until("the item is due again", async () => ((await b.l.q("select 1 from core.pending where task_id = $1 and live_run is null and due_at > now()", [b.task])).length ? true : undefined));
  const firstWhy = await until("the first kill is recorded", async () => (await b.l.q("select why from core.attempts where task_id = $1 order by started_at limit 1", [b.task]))[0]?.why);
  expect(firstWhy).toBe("the run's computer ran out of memory: oom: the box was killed for memory (8192 MiB limit)");
  await b.l.q("update core.pending set due_at = now() where task_id = $1", [b.task]);
  await b.l.core.pass();
  const next = SandboxId.parse((await until("a second box", async () => (await b.l.q("select id from core.sandboxes where task_id = $1 and id <> $2 and spec->>'mode' = 'agent'", [b.task, b.id]))[0]))?.id);
  const b2 = { ...b, id: next, row: async () => (await b.l.q("select state, gen, relaunches, stop_reason, result, spec from core.sandboxes where id = $1", [next]))[0], putsOf: () => stub.puts.filter((p) => p.id === next) };
  await running(b2);
  stub.views.set(next, { gen: 1, state: "exited", exitCode: 137, oom: true, top: TOP, memoryMb: 8192 });
  await exited(b2);
  const said = await until("the run's end is said on the task", async () => (await b.l.comments(b.task)).map((c) => c.body).find((t) => t.includes("killed for memory")));
  expect(said).toContain("(8192 MiB limit)");
  expect(said).toContain(TOP.join(" | "));
});

test("a verdict-only check finishes on its first exit and is never relaunched", async () => {
  const l = await world();
  const check = { exitCode: 0, timedOut: false, verdict: '{"ok":true}', result: null, log: "" };
  // What the launcher shows is in place before the row is.
  stub.views.set("chk-verdict", { gen: 1, state: "exited", exitCode: 0, hasResult: true });
  stub.results.set("chk-verdict", check);
  await l.q("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, queued_at, started_at, deadline_at) values ($1, 'chk-verdict', 'check', 'running', $2, 1, now(), now(), now() + interval '1 hour')", [l.ws, JSON.stringify(checkSpec)]);
  await until("the check ends", async () => {
    await l.core.sandbox?.pass();
    return (await l.q("select 1 from core.sandboxes where id = 'chk-verdict' and state = 'exited'"))[0];
  });
  expect((await l.q("select result, gen from core.sandboxes where id = 'chk-verdict'"))[0]).toEqual({ result: check, gen: 1 });
  expect(stub.puts.some((p) => p.id === "chk-verdict")).toBe(false);
});

test("stop while launching never spawns afterwards", async () => {
  const b = await launching();
  await b.l.q("update core.sandboxes set stop_reason = 'stopped' where id = $1", [b.id]);
  expect(await exited(b)).toEqual({ exit: "stopped" });
  expect(await b.row()).toMatchObject({ stop_reason: "stopped" });
  // Nothing is launched after it ended, once the launcher takes launches again.
  const asked = b.putsOf().length;
  stub.held.delete(b.id);
  await b.l.core.sandbox?.pass();
  await b.l.core.sandbox?.pass();
  expect(b.putsOf().length).toBe(asked);
});

test("a stop that lands while the box's context uploads means no start", async () => {
  let upload!: () => void;
  stub.contextGate = new Promise<void>((r) => (upload = r));
  try {
    const b = await startBox();
    await until("the context uploads", async () => (stub.contexts.includes(b.id) ? true : undefined));
    expect(await b.l.tx((x) => stopSandbox(x.tx, x.ws, b.id, b.l.owner))).toBeUndefined();
    upload();
    expect(await exited(b)).toEqual({ exit: "stopped" });
    expect(b.putsOf()).toEqual([]);
  } finally {
    upload();
    stub.contextGate = undefined;
  }
});

test("a finished session whose container Docker removed before it ever launched is collected, not launched", async () => {
  const b = await launching();
  stub.results.set(b.id, done);
  expect(await exited(b)).toEqual(done);
});

test("queued too long ends with no computer", async () => {
  const b = await launching();
  await b.l.q("update core.sandboxes set queued_at = now() - interval '3 hours' where id = $1", [b.id]);
  expect(await exited(b)).toEqual({ exit: "lost", why: "no_computer" });
});

test("a stale generation's result is never this generation's", async () => {
  const b = await startBox();
  await running(b);
  // Generation 2 is the live one and is stopping, and the launcher shows generation 1, finished, with its result: both in place before any pass reads them.
  const lock = await b.l.core.store.pool.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtext('sandbox-reconciler'))");
    await b.l.q("update core.sandboxes set gen = 2, relaunches = 1, state = 'stopping', stop_reason = 'stopped' where id = $1", [b.id]);
    stub.views.set(b.id, { gen: 1, state: "exited", hasResult: true });
    stub.results.set(b.id, done);
  } finally {
    await lock.query("select pg_advisory_unlock(hashtext('sandbox-reconciler'))");
    lock.release();
  }
  expect(await exited(b)).toEqual({ exit: "stopped" });
});

test("a stale generation's view counts as missing: the live generation is launched, not taken for running", async () => {
  const b = await launching();
  // Generation 2 is the live one and the launcher shows generation 1 running: both in place before any pass reads them.
  const lock = await b.l.core.store.pool.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtext('sandbox-reconciler'))");
    await b.l.q("update core.sandboxes set gen = 2, relaunches = 1 where id = $1", [b.id]);
    stub.views.set(b.id, { gen: 1, state: "running" });
  } finally {
    await lock.query("select pg_advisory_unlock(hashtext('sandbox-reconciler'))");
    lock.release();
  }
  await driven(b, "generation 2 is asked for", async () => (b.putsOf().some((p) => p.gen === 2) ? true : undefined));
  expect(await b.row()).toMatchObject({ state: "launching", gen: 2, relaunches: 1 });
});

test("an explicit missing view on launch asks for a launch, never a relaunch", async () => {
  const b = await launching();
  stub.views.set(b.id, { gen: 1, state: "missing" });
  stub.held.delete(b.id);
  await running(b);
  expect(b.putsOf().at(-1)).toEqual({ id: b.id, gen: 1 });
  expect(await b.row()).toMatchObject({ relaunches: 0 });
});

// The host slept for eight hours: until an hour ago, as the kernel's heartbeat recorded it, or (`recorded: false`) until now, which its next beat will.
const slept = (l: LoopWorld, recorded = true) =>
  l.q(
    `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at)
     values ($1, now() - make_interval(hours => $2), now() - interval '1 day', $3, $4::jsonb, now() - interval '1 day')
     on conflict (workspace_id) do update set at = excluded.at, uptime_ms = excluded.uptime_ms, events = excluded.events`,
    [l.ws, recorded ? 0 : 8, Math.round(process.uptime() * 1000), JSON.stringify(recorded ? [{ at: new Date(Date.now() - 3_600_000).toISOString(), kind: "suspend", ms: 8 * 3_600_000 }] : [])],
  );
const awake = (l: LoopWorld) => l.q("delete from core.kernel_heartbeat where workspace_id = $1", [l.ws]);

for (const recorded of [true, false]) {
  test(`a run keeps its full awake time across a host sleep ${recorded ? "the heartbeat recorded" : "no heartbeat recorded yet"}`, async () => {
    const b = await startBox();
    await running(b);
    await slept(b.l, recorded);
    try {
      // Launched nine and a half hours ago with two hours to run: the host was awake for an hour and a half of it.
      await b.l.q("update core.sandboxes set created_at = now() - interval '9 hours 30 minutes', deadline_at = now() - interval '7 hours 30 minutes', spec = spec || jsonb_build_object('deadlineAt', $2::text) where id = $1", [b.id, new Date(Date.now() - 7.5 * 3_600_000).toISOString()]);
      // The attempt's wait on the box comes due, as it does the moment the host wakes.
      const waiting = async () => (await b.l.q("select r.run_id, r.state, r.available_at > now() + interval '20 minutes' as later from absurd.r_runs r join core.attempts a on a.id = r.task_id::text where a.task_id = $1", [b.task]))[0];
      await b.l.q("update absurd.r_runs set available_at = now() where run_id = $1", [(await waiting())?.run_id]);
      await driven(b, "the attempt waits on", async () => ((await waiting())?.later ? true : undefined));
      expect(await waiting()).toMatchObject({ state: "sleeping" });
      expect(await b.row()).toMatchObject({ state: "running", stop_reason: null });
      // A replacement gets what is left of the run, not a deadline already past.
      stub.views.delete(b.id);
      await running(b, 2);
      const left = Date.parse(stub.deadlines.get(b.id) ?? "") - Date.now();
      expect(left / 60_000).toBeGreaterThan(25);
      expect(left / 60_000).toBeLessThan(31);
    } finally {
      await awake(b.l);
    }
    // The same run on a host that never slept is long past its time.
    await driven(b, "the box stops", async () => ((await b.row())?.stop_reason === "deadline" ? true : undefined));
  });
}

test("a host sleep does not count as waiting for a computer", async () => {
  const b = await launching();
  await slept(b.l);
  await b.l.q("update core.sandboxes set queued_at = now() - interval '9 hours 30 minutes' where id = $1", [b.id]);
  await b.l.core.sandbox?.pass();
  await b.l.core.sandbox?.pass();
  expect(await b.row()).toMatchObject({ state: "launching" });
  await awake(b.l);
  expect(await exited(b)).toEqual({ exit: "lost", why: "no_computer" });
});

// Whether a box should keep running follows its work item: why the row says it stopped, or null while it runs.
const desired: { title: string; agent?: string; change: (b: Box) => Promise<unknown>; why: string | null }[] = [
  { title: "live", change: async () => undefined, why: null },
  { title: "superseded", change: (b) => b.l.q("update core.pending set live_run = null where task_id = $1", [b.task]), why: "superseded" },
  { title: "reassigned", change: async (b) => b.l.q("update core.tasks set assignee_agent_id = $2 where id = $1", [b.task, await agentOf(b.l, "other")]), why: "reassigned" },
  { title: "disabled", agent: "disabled-one", change: (b) => b.l.q("update core.agents set enabled = false where id = (select assignee_agent_id from core.tasks where id = $1)", [b.task]), why: "disabled" },
  { title: "item done", change: (b) => b.l.q("update core.work_items set state = 'done' where task_id = $1", [b.task]), why: "closed" },
  { title: "the task closed", change: (b) => b.l.q("update core.tasks set status = 'done' where id = $1", [b.task]), why: "closed" },
  { title: "deadline passed", change: (b) => b.l.q("update core.sandboxes set deadline_at = now() - interval '20 minutes' where id = $1", [b.id]), why: "deadline" },
  { title: "within the deadline's grace", change: (b) => b.l.q("update core.sandboxes set deadline_at = now() - interval '10 minutes' where id = $1", [b.id]), why: null },
  { title: "stopped", change: (b) => b.l.q("update core.sandboxes set stop_reason = 'stopped' where id = $1", [b.id]), why: "stopped" },
];
for (const c of desired) {
  test(`a box follows its work item: ${c.title}`, async () => {
    const b = await startBox(c.agent);
    await running(b);
    await c.change(b);
    if (c.why) {
      await driven(b, `the box stops for ${c.why}`, async () => ((await b.row())?.stop_reason === c.why ? true : undefined));
      // The launcher is told to stop it.
      await driven(b, "the launcher is sent the stop", async () => (stub.stops.includes(b.id) ? true : undefined));
    }
    else {
      // The passes since have looked at it.
      await b.l.core.sandbox?.pass();
      await b.l.core.sandbox?.pass();
      expect(await b.row()).toMatchObject({ state: "running", stop_reason: null });
    }
  });
}

test("a check past its deadline is stopped for the deadline", async () => {
  const l = await world();
  await l.q("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, queued_at, started_at, deadline_at) values ($1, 'chk-late', 'check', 'running', $2, 1, now(), now(), now() - interval '1 minute')", [l.ws, JSON.stringify(checkSpec)]);
  await until("the check is stopped for its deadline", async () => {
    await l.core.sandbox?.pass();
    return (await l.q("select stop_reason from core.sandboxes where id = 'chk-late'"))[0]?.stop_reason === "deadline" ? true : undefined;
  });
});
