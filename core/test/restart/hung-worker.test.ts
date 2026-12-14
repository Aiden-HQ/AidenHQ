import { afterEach, expect, test } from "bun:test";
import { CallId } from "@aidenhq/core-sdk";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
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
  // Two more hangs within five minutes: the module's connection shows the problem.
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
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  // The module answering for itself again clears the kernel's hang mark.
  expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  await until("the hang connection to recover", async () => {
    const row = (await w.q("select status, problem from core.connections where name = 'hang'"))[0];
    return row?.status === "connected" && row?.problem === null;
  }, 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'hang'")).toEqual([{ status: "connected", problem: null }]);
  // A non-worker connection restores from its saved sign-in: needs_connect without one, connected with one. A problem
  // the module itself reported is left alone.
  const probeVendor = async () => (await w.q("select status, problem from core.connections where name = 'probe-vendor'"))[0];
  await w.q("update core.connections set status = 'problem', problem = 'keeps hanging' where workspace_id = $1 and name = 'probe-vendor'", [w.ws]);
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  await until("the unsigned vendor to need connecting", async () => ((await probeVendor())?.status === "needs_connect" ? true : undefined), 3_000);
  await w.q("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, 'probe-vendor', 'work', true)", [w.ws]);
  await w.q("update core.connections set status = 'problem', problem = 'keeps hanging' where workspace_id = $1 and name = 'probe-vendor'", [w.ws]);
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  await until("the signed vendor to read connected", async () => ((await probeVendor())?.status === "connected" ? true : undefined), 3_000);
  expect(await probeVendor()).toEqual({ status: "connected", problem: null });
  await w.q("update core.connections set status = 'problem', problem = 'its own problem' where workspace_id = $1 and name = 'probe-vendor'", [w.ws]);
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  expect(await probeVendor()).toEqual({ status: "problem", problem: "its own problem" });
}, 60_000);

