import { afterEach, expect, test } from "bun:test";
import { CallId } from "@aidenhq/core-sdk";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { importObligations, pgDumpSchema, type StepCtx } from "../../src/cutover/index.ts";
import { recordNotice } from "../../src/events/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { createModels, createOpenRouter, OPENROUTER_PICKS } from "../../src/models/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { answer, fakeServer, listed } from "../fake-openrouter.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

// Kernel kills mid-step: each kill test holds a latch, kills the worker at it, releases it and starts a second worker,
// then checks that nothing paid or sent happened twice. The last two cases are the hung module worker and a slow model.

let g: Gate | undefined;
let or: ReturnType<typeof fakeServer> | undefined;
let mini: LegacyMini | undefined;
let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  mini?.close();
  await g?.close();
  await or?.stop();
  await h?.close();
  await vendor?.close();
  [g, or, mini, h, vendor] = [undefined, undefined, undefined, undefined, undefined];
});

/** Starts a worker, runs `act`, kills the worker once it reaches `latch`, and starts a second one; returns the second. */
async function killAt<T>(x: Gate, latch: string, act: () => Promise<T>, env: Record<string, string> = {}) {
  const release = await x.hold(latch);
  const first = await x.start(env);
  const out = await act();
  await x.marker(`in:${latch}`);
  await x.kill(first);
  await release();
  return { out, second: await x.start(env) };
}
const grant = async (x: Gate, tool: string) => {
  await x.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', $2, 'destructive')", [x.ws, tool]);
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 't', $3)", [x.ws, x.agent, tool]);
};
const ended = (x: Gate, task: Parameters<Gate["attempt"]>[0]) => until("the attempt to end", async () => (await x.attempt(task)).find((r) => r.state !== "running"), 30_000);

test("billedCall persists its output with its settlement", async () => {
  g = await gate();
  const x = g;
  await grant(x, "judge");
  const { out: task } = await killAt(x, "w:after-settle", () => x.task("judge once"));
  await ended(x, task);
  // The rerun of the review step found the stored output: one paid call, one settled row, and the write went out.
  expect((await x.counts())["judge-call"]).toBe(1);
  expect((await x.q("select status from core.spend where step = 'judge:review'")).map((r) => r.status)).toEqual(["settled"]);
  expect((await x.q("select state from core.writes where task_id = $1", [task]))[0]?.state).toBe("delivered");
}, 60_000);

// Killed after the reviewer's settlement committed, before the review step checkpointed.
async function vetted(replies: Parameters<ReturnType<typeof fakeServer>["reply"]>) {
  or = fakeServer({ models: { data: Object.values(OPENROUTER_PICKS).map((p) => ({ id: p.model, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })) } });
  or.reply(...replies);
  g = await gate();
  const x = g;
  await grant(x, "vet");
  const { out: task } = await killAt(x, "w:after-settle", () => x.task("vet once"), { OPENROUTER_URL: or.url });
  await ended(x, task);
  const write = (await x.q("select effect_key, state from core.writes where task_id = $1", [task]))[0];
  return { x, task, write, calls: or.requests.filter((r) => r.path === "/responses").length };
}
const approve = { events: answer(JSON.stringify({ decision: "approve", reason_code: "clean", reason: "fine", findings: [] })) };

test("a verdict bought on the second try is the one a rerun uses", async () => {
  const { x, write, calls } = await vetted([{ status: 500, body: "down" }, approve]);
  expect(calls).toBe(2);
  expect(write?.state).toBe("delivered");
  const steps = await x.q("select step, status from core.spend order by at");
  // The provider's 500 is retried by the call's own owner, inside the reviewer's first step: two settled calls, one step.
  expect(steps.map((r) => [String(r.step).slice(-2), r.status])).toEqual([[":1", "settled"], [":1", "settled"]]);
}, 60_000);

test("reviewer call is bought once across a rerun", async () => {
  const { x, task, write, calls } = await vetted([approve]);
  expect(calls).toBe(1);
  expect(write?.state).toBe("delivered");
  const billed = await x.q("select status, attempt_id from core.spend where step = $1", [`review:${String(write?.effect_key)}:1`]);
  expect(billed.map((r) => r.status)).toEqual(["settled"]);
  expect(billed[0]?.attempt_id).toBe((await x.attempt(task))[0]?.id);
}, 60_000);

// An owner notice across a kernel kill: each channel try is a system write keyed by notice, channel and try, so a
// restart re-files the same write and never tries a second channel for an uncertain first.
async function noticeGate() {
  const x = await gate();
  await x.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', 'send_b', 'write')", [x.ws]);
  await x.db.owner.pool.query(`insert into core.settings (workspace_id, key, value) values ($1, 'channels', '["t", "t2"]')`, [x.ws]);
  return x;
}
const notice = (x: Gate, text: string) =>
  x.db.store.tx((tx) => recordNotice(tx, x.ws, { source: "core", key: `n:${text}`, actor: { kind: "system" }, notice: { kind: "alert", text } }));
const noticeIn = (x: Gate, states: string[]) =>
  until(`a notice in ${states.join(" or ")}`, async () => (await x.q("select * from core.notices where state = any($1)", [states]))[0], 30_000);

test("a notice survives a kernel kill mid-delivery", async () => {
  g = await noticeGate();
  const x = g;
  const env = { NOTICES: "1", WS: x.ws };
  const { second } = await killAt(x, "w:after-vendor:send", () => notice(x, "Prod is down."), env);
  // With no status from the vendor, the try that may have sent is unknown, and the notice ends there.
  const n = await noticeIn(x, ["unknown", "delivered"]);
  expect([n.state, n.channel, await x.vendorCalls()]).toEqual(["unknown", "t", 1]);
  expect(await x.q("select 1 from core.writes where tool = 'send_b'")).toEqual([]);
  await x.stop(second);
}, 60_000);

test("a notice killed before its first try is sent once after restart", async () => {
  g = await noticeGate();
  const x = g;
  // The kernel dies before it claims the notice: the claim waits on this latch, inside a transaction, so no marker is seen.
  await x.db.owner.pool.query(`create function public.before_notice() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:before-notice')); perform pg_advisory_unlock(hashtext('latch:w:before-notice')); return new; end $$;
    create trigger before_notice before update on core.notices for each row when (old.attempts = 0 and old.at = 0 and old.channel is null) execute function public.before_notice()`);
  const release = await x.hold("w:before-notice");
  const first = await x.start({ NOTICES: "1", WS: x.ws });
  await notice(x, "Disk is full.");
  await x.waitingOn("w:before-notice");
  await x.kill(first);
  await release();
  await x.db.owner.pool.query("drop trigger before_notice on core.notices");
  await x.start({ NOTICES: "1", WS: x.ws });
  const n = await noticeIn(x, ["delivered", "unknown"]);
  expect([n.state, n.channel, await x.vendorCalls()]).toEqual(["delivered", "t", 1]);
}, 60_000);

test("kill during an imported send never sends twice", async () => {
  g = await gate();
  const x = g;
  const legacy = await x.task("legacy work");
  await x.db.owner.pool.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2), ($1, 'agent', 'pc-gate', $3)", [x.ws, legacy, x.agent]);
  mini = buildLegacyMini({ stores: ["data/kernel/kernel.db"] });
  const now = new Date().toISOString();
  mini.insert("data/kernel/kernel.db", "records", {
    id: "rec1", kind: "t.send", module: "t", args: JSON.stringify({ text: "hello" }), targets: "{}", executor: "{}", policy: "p", digest: "d", tier: 1, panel: 0, card: "{}",
    requester: JSON.stringify({ kind: "run", agent: "pc-gate", key: "gate" }), task: "pc-task", state: "approved", decided_by: "account:owner", via: "board", created_at: now, updated_at: now,
  });
  const ctx: StepCtx = {
    store: x.db.store,
    owner: x.db.owner,
    ws: x.ws,
    src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: x.db.url },
    stage: "tail",
    now: () => new Date(),
    dumpSchema: pgDumpSchema,
    settings: createSettings(x.db.store, NO_MODULES),
    work: { engine: x.engine, now: () => new Date(), attests: () => false },
    writes: x.writes,
  };
  await importObligations(ctx);
  const state = async () => (await x.q("select state from core.writes where origin->>'legacy' = 'rec1'"))[0]?.state;
  expect(await state()).toBe("intent");
  // Killed after the claim committed, before the vendor was called.
  await killAt(x, "w:after-claim:send", async () => undefined);
  await until("the write is settled as unknown", async () => (await state()) === "unknown", 40_000);
  expect(await x.vendorCalls()).toBe(0);
  const held = await x.q("select t.status from core.tasks t join core.writes x on x.wait_task = t.id where x.origin->>'legacy' = 'rec1'");
  expect(held[0]?.status).not.toBe("done");
}, 120_000);

// A vendor's MCP connection, written at test time to point at this run's fake: its writes need no module worker.
function vendorModule(url: string): string {
  const local = mkdtempSync(join(tmpdir(), "ahq-hang-vendor-"));
  mkdirSync(join(local, "hvendor"));
  writeFileSync(
    join(local, "hvendor", "manifest.yaml"),
    `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: hvendor\ntitle: Vendor\ndescription: A vendor MCP connection.\nconnections:\n  hvendor:\n    transport: { kind: mcp, url: "${url}", auth: none }\n    tools: { write: [post] }\n    sends: { post: { signs: text } }\n`,
  );
  return local;
}

// The gate test: a tool that blocks its worker's event loop times out for its caller, the worker is killed and
// replaced, and the kernel keeps serving everything else meanwhile, a concurrent write through the executor to a
// vendor's MCP server included.
test("hung worker is killed and the kernel keeps serving", async () => {
  vendor = await fakeMcp({ tools: [{ name: "post", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
  h = await hostWorld({ livenessMs: 3_000, dirs: { local: vendorModule(vendor.url) }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  const w = h;
  const v = vendor;
  const caller = await w.agent("caller");
  const writer = await w.agent("writer");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'hang', 'spin'), ($1, $3, 'hvendor', 'post')", [w.ws, caller, writer]);
  // The worker answers before anything is timed: its start (and the queue its first calls wait in) is not the deadline.
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  const firstPid = w.host.workers.pid("official");
  const oldToken = w.host.workers.token("official") ?? "";
  let spun: { result: ToolResult; pid: number | undefined } | undefined;
  let wrote: ToolResult | undefined;
  w.bodies.set(caller, async (a) => {
    const result = await a.tool("spin", { connection: "hang", tool: "spin", args: {} });
    spun = { result, pid: w.host.workers.pid("official") };
    return {};
  });
  w.bodies.set(writer, async (a) => {
    wrote = await a.tool("post", { connection: "hvendor", tool: "post", args: { text: "hello" } });
    return {};
  });
  let spinning = false;
  w.host.registerHostFn("test.spinning", z.object({}), async () => ((spinning = true), null), (m) => m.name === "hang");
  // Another call already in flight on the same worker.
  const waiting = probe(w, [{ wait: "abort" }], { deadlineMs: 30_000 });
  const startedAt = Date.now();
  await w.task(caller);
  let reads = 0;
  const reader = setInterval(() => void w.q("select status from core.connections where name = 'hang'").then(() => reads++), 100);
  try {
    await until("the worker to hang", async () => spinning, 3_000);
    // Unrelated kernel work completes while the original worker is still hung, not after its replacement.
    await w.task(writer);
    await until("the concurrent write", async () => wrote, 2_500);
    expect([wrote?.kind, v.calls.length, w.host.workers.pid("official")]).toEqual(["ok", 1, firstPid]);
    await until("the hanging call to time out", async () => spun, 6_000);
    expect(spun?.result).toMatchObject({ kind: "failed", error: expect.stringContaining("deadline") });
    // The call's own deadline ended it while the hung worker was still the registered one: the watchdog came after.
    expect(spun?.pid).toBe(firstPid);
    // Replaced within the call's deadline (2 s) plus two liveness periods (3 s each).
    await until("a new worker", async () => w.host.workers.pid("official") !== firstPid && w.host.workers.pid("official") !== undefined, 8_000);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(await waiting).toMatchObject({ error: "worker_restarted" });
    const stale = await w.host.workers.dispatch("official", { cap: oldToken, call: CallId.parse("any"), fn: "db.query", args: { sql: "select 1" } });
    expect(stale).toEqual({ error: { code: 1, message: "the capability token is not this worker's current one" } });
    expect(reads).toBeGreaterThan(10);
    expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  } finally {
    clearInterval(reader);
  }
  // Two more hangs within five minutes: the module's connection shows the problem.
  for (let i = 0; i < 2; i++) {
    // The replacement answers first, so the spin runs instead of timing out in the queue of a worker still starting.
    expect(await probe(w, [])).toEqual({ ok: true, value: [] });
    const pid = w.host.workers.pid("official");
    expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 1_000)).toMatchObject({ error: "timeout" });
    await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
  }
  await until("the hang problem", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
}, 60_000);

test(
  "slow first event is not cut",
  async () => {
    const or = fakeServer({ models: { data: [listed("~deepseek/deepseek-flash-latest")] } });
    const models = createModels({
      providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url })],
      active: () => undefined,
      log: () => undefined,
    });
    try {
      or.reply({ firstEventMs: 11_000, events: answer("late but fine", { cost: 0.002 }) });
      const log: string[] = [];
      const r = await models.turn(
        { model: "~deepseek/deepseek-flash-latest", effort: "high", instructions: "", input: [], tools: [], affinity: "a1", maxOutput: 4096 },
        { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => void log.push("release") },
      );
      expect(or.requests).toHaveLength(1);
      expect(r.value).toMatchObject({ kind: "final", text: "late but fine" });
      expect(r.receipt.costUsd).toBe(0.002);
      expect(log).toEqual([]);
    } finally {
      models.close();
      await or.stop();
    }
  },
  { timeout: 20_000 },
);
