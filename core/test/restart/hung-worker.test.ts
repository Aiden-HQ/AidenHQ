import { afterEach, expect, test } from "bun:test";
import { CallId } from "@aidenhq/core-sdk";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { detectSandbox, devSandbox, netPolicy, reportHealth } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
const PublishedRow = z.object({ name: z.string(), status: z.string(), problem: z.string().nullable(), connected_at: z.date().nullable(), last_ok_at: z.date().nullable() });
const HangRow = z.object({ status: z.string(), problem: z.string().nullable(), outage_since: z.date().nullable() });
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
});

// A vendor's MCP connection, written at test time to point at this run's fake: its writes need no module worker.
function vendorModule(url: string): string {
  const local = mkdtempSync(join(tmpdir(), "ahq-hang-vendor-"));
  mkdirSync(join(local, "hvendor"));
  writeFileSync(
    join(local, "hvendor", "manifest.yaml"),
    `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: hvendor\ntitle: Vendor\ndescription: A vendor MCP connection.\nconnections:\n  hvendor:\n    transport: { kind: mcp, url: "${url}", auth: { kind: none } }\n    tools: { write: [post] }\n    sends: { post: { signs: text } }\n`,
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
  // A vendor connection with a saved sign-in and a secret-map connection with an entry are connected before the hangs.
  await w.host.credentials.put("hang-vendor", "default", { access_token: "t".repeat(24) });
  expect(await w.host.secrets.ownerSaveEntry("hang", "hang_apps", "agent-a", { token: "t".repeat(24) })).toEqual({ ok: true });
  await w.q("update core.connections set connected_at = '2026-01-01T00:00:00Z', last_ok_at = '2026-01-02T00:00:00Z' where workspace_id = $1 and name = 'hang-vendor'", [w.ws]);
  // Two more hangs within five minutes: the module's connected connections show the problem.
  for (let i = 0; i < 2; i++) {
    // The replacement answers first, so the spin runs instead of timing out in the queue of a worker still starting.
    expect(await probe(w, [])).toEqual({ ok: true, value: [] });
    const pid = w.host.workers.pid("official");
    // Another module has a call in flight on the shared worker when it is silence-killed: its call did not time out,
    // so it must not be blamed for the hang.
    const inFlight = probe(w, [{ wait: "abort" }], { deadlineMs: 30_000 });
    expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 1_000)).toMatchObject({ error: "timeout" });
    await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
    expect(await inFlight).toMatchObject({ error: "worker_restarted" });
  }
  await until("the hang problem", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'hang-vendor'")).toEqual([{ status: "problem", problem: "keeps hanging" }]);
  expect(await w.q("select status, problem from core.connections where name = 'hang-app'")).toEqual([{ status: "problem", problem: "keeps hanging" }]);
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  // Publishing a revision while the module carries the mark keeps the saved connection state until the revision answers.
  const live = w.host.registry.modules.get("hang");
  if (!live) throw new Error("the hang module did not load");
  expect(await w.host.publish({ ...live, manifest: { ...live.manifest, version: "1.0.1" } })).toEqual({ ok: true });
  await until("the hang connections to recover after publishing", async () => {
    const rows = await w.q("select status, problem from core.connections where name = any($1)", [["hang", "hang-vendor", "hang-app"]]);
    return rows.length === 3 && rows.every((r) => r.status === "connected" && r.problem === null);
  }, 5_000);
  const afterPublish = (await w.q("select name, status, problem, connected_at, last_ok_at from core.connections where name in ('hang-vendor', 'hang-app') order by name collate \"C\"")).map((r) => PublishedRow.parse(r));
  const vendorRow = afterPublish.find((r) => r.name === "hang-vendor");
  expect(vendorRow).toMatchObject({ status: "connected", problem: null });
  expect(vendorRow?.connected_at?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  expect(vendorRow?.last_ok_at?.toISOString()).toBe("2026-01-02T00:00:00.000Z");
  expect(afterPublish.find((r) => r.name === "hang-app")).toMatchObject({ status: "connected", problem: null });
  // A vendor outage is not marked by a hang; a vendor answer during the hang clears it and the module's recovery leaves it alone.
  await w.q(
    `insert into core.connections (workspace_id, name, module, transport, status, problem, last_ok_at, connected_at, outage_since)
     values ($1, 'hang-outage', 'hang', '{"kind":"http","base":"https://vendor.test/api","auth":{"kind":"none"}}'::jsonb, 'problem', 'vendor down', '2026-01-03T00:00:00Z', '2025-12-31T00:00:00Z', '2026-01-04T00:00:00Z')`,
    [w.ws],
  );
  // A vendor connection that lapsed to needs_connect keeps a saved last success; a hang must not overwrite it and a
  // recovery must not read it as connected. A call whose deadline exceeds the watchdog is still blamed on the module
  // whose code blocked the worker, while an unrelated waiting call on the shared worker stays connected.
  await w.q("update core.connections set status = 'needs_connect', problem = null, last_ok_at = now() where workspace_id = $1 and name = 'hang-vendor'", [w.ws]);
  const pid = w.host.workers.pid("official");
  const inFlight = probe(w, [{ wait: "abort" }], { deadlineMs: 60_000 });
  expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 60_000)).toMatchObject({ error: "failed", why: expect.stringContaining("blocked its event loop") });
  await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
  expect(await inFlight).toMatchObject({ error: "worker_restarted" });
  await until("the hang problem again", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'hang-vendor'")).toEqual([{ status: "needs_connect", problem: null }]);
  expect(await w.q("select status, problem from core.connections where name = 'hang-app'")).toEqual([{ status: "problem", problem: "keeps hanging" }]);
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  expect(await w.q("select status, problem, outage_since from core.connections where name = 'hang-outage'")).toEqual([{ status: "problem", problem: "vendor down", outage_since: expect.any(Date) }]);
  await w.core.store.tx((tx) => reportHealth(tx, w.ws, "hang-outage", { health: "ok", observedAt: Date.now(), why: "the vendor answered" }));
  expect(await w.q("select status, problem, outage_since from core.connections where name = 'hang-outage'")).toEqual([{ status: "connected", problem: null, outage_since: null }]);
  expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  await until("the hang connections to recover again", async () => {
    const rows = await w.q("select status from core.connections where name = any($1)", [["hang", "hang-app"]]);
    return rows.length === 2 && rows.every((r) => r.status === "connected");
  }, 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'hang-vendor'")).toEqual([{ status: "needs_connect", problem: null }]);
  expect(await w.q("select status, problem, outage_since from core.connections where name = 'hang-outage'")).toEqual([{ status: "connected", problem: null, outage_since: null }]);
  // A problem the module reported itself is left alone.
  await w.q("update core.connections set status = 'problem', problem = 'its own problem' where workspace_id = $1 and name = 'hang-vendor'", [w.ws]);
  expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  expect(await w.q("select status, problem from core.connections where name = 'hang-vendor'")).toEqual([{ status: "problem", problem: "its own problem" }]);
  // A secret-map connection that loses its last entry while its hang mark stands reads needs_connect when the module answers.
  const lastPid = w.host.workers.pid("official");
  expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 60_000)).toMatchObject({ error: "failed", why: expect.stringContaining("blocked its event loop") });
  await until("the worker to be replaced", async () => w.host.workers.pid("official") !== lastPid && w.host.workers.pid("official") !== undefined, 8_000);
  await until("the secret-map connection marked", async () => (await w.q("select status, problem from core.connections where name = 'hang-app'"))[0]?.problem === "keeps hanging", 3_000);
  // Vendor failures seen while the hanging mark stands open an outage when the module answers.
  const firstFailure = Date.now();
  await w.core.store.tx((tx) => reportHealth(tx, w.ws, "hang", { health: "unavailable", observedAt: firstFailure, why: "the vendor did not answer" }));
  const secondFailure = Math.max(Date.now(), firstFailure + 1);
  await w.core.store.tx((tx) => reportHealth(tx, w.ws, "hang", { health: "unavailable", observedAt: secondFailure, why: "the vendor did not answer" }));
  expect(await w.q("select status, problem, outage_since from core.connections where name = 'hang'")).toEqual([{ status: "problem", problem: "keeps hanging", outage_since: null }]);
  expect(await w.host.secrets.ownerSaveEntry("hang", "hang_apps", "agent-a", null)).toEqual({ ok: true });
  expect(await w.q("select status, problem from core.connections where name = 'hang-app'")).toEqual([{ status: "problem", problem: "keeps hanging" }]);
  expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  await until("the secret-map connection to need a sign-in", async () => (await w.q("select status, problem from core.connections where name = 'hang-app'"))[0]?.status === "needs_connect", 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'hang-app'")).toEqual([{ status: "needs_connect", problem: null }]);
  const outage = HangRow.parse((await w.q("select status, problem, outage_since from core.connections where name = 'hang'"))[0]);
  expect([outage.status, outage.problem]).toEqual(["problem", "the vendor did not answer"]);
  expect(outage.outage_since?.toISOString()).toBe(new Date(secondFailure).toISOString());
}, 90_000);

// A deferred call made while the slot's worker is down (restarting or reconnecting) waits in the queue; its budget starts
// when the frame is written to the connected worker, not when the caller submitted it. Other invokes keep their submission time.
test("a deferred invoke queued while its worker is disconnected gets its full deadline when the frame is sent, and a plain invoke keeps its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-gate-"));
  const gate = join(dir, "start");
  writeFileSync(gate, "");
  const detected = detectSandbox();
  const base = "sandbox" in detected ? detected.sandbox : devSandbox();
  const gated = {
    ...base,
    // Holds each worker process before it connects until the gate file exists, so the call below queues on a disconnected slot.
    spawnArgs: (r: Parameters<typeof base.spawnArgs>[0]) => {
      const spawned = base.spawnArgs(r);
      return {
        argv: ["/bin/sh", "-c", 'while [ ! -e "$1" ]; do sleep 0.02; done; shift; exec "$@"', "sh", gate, ...spawned.argv],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...spawned.env },
      };
    },
  };
  h = await hostWorld({ sandbox: gated, livenessMs: 10_000 });
  const w = h;
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  // Restart once so the next backoff is 500 ms, well past the queued call's 200 ms deadline.
  const first = w.host.workers.pid("official");
  process.kill(first!, "SIGKILL");
  await until("the first replacement", async () => {
    const pid = w.host.workers.pid("official");
    return pid !== undefined && pid !== first && "ok" in (await probe(w, []));
  }, 8_000);
  // Hold the next worker before it connects, then make a call while the slot is disconnected.
  rmSync(gate);
  process.kill(w.host.workers.pid("official")!, "SIGKILL");
  await until("the worker to be down", async () => w.host.workers.pid("official") === undefined, 8_000);
  const queued = w.host.workers.invoke("probe", "tool:probe.run", { steps: [{ fn: "db.query", args: { sql: "select 1 as one" } }] }, 200, { bound: { connection: "probe", account: "default" }, deferDeadline: true });
  // A plain invoke keeps its submission-time budget: it times out while queued rather than waiting for the worker.
  const plain = w.host.workers.invoke("probe", "tool:probe.run", { steps: [] }, 200, { bound: { connection: "probe", account: "default" } });
  expect(await plain).toMatchObject({ error: "timeout" });
  writeFileSync(gate, "");
  expect(await queued).toEqual({ ok: true, value: [{ ok: { rows: [{ one: 1 }], rowCount: 1 } }] });
}, 60_000);

// Liveness is judged from the kernel's side: while the kernel itself is blocked it hears no answer, and that silence is its own.
test("a kernel that was blocked itself does not kill a worker that kept answering", async () => {
  h = await hostWorld({ livenessMs: 500 });
  expect(await probe(h, [])).toEqual({ ok: true, value: [] });
  const pid = h.host.workers.pid("official");
  for (let i = 0; i < 3; i++) {
    Bun.sleepSync(1_500);
    // Answered over several turns of the freed loop, so the watchdog has looked by the time the answer is in.
    expect(await probe(h, [])).toEqual({ ok: true, value: [] });
    expect(h.host.workers.pid("official")).toBe(pid);
  }
  // A hung worker is still caught by a kernel that keeps blocking: the blocks excuse its silence once, not each time.
  const hung = h.host.workers.invoke("hang", "tool:hang.spin", {}, 30_000);
  let blocks = 0;
  await until("the hung worker is replaced", async () => (Bun.sleepSync(700), ++blocks, h?.host.workers.pid("official") !== pid));
  expect(blocks).toBeLessThan(8);
  expect(await hung).toMatchObject({ why: expect.stringContaining("no answer for two liveness intervals") });
}, 30_000);
