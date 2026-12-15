import { afterEach, expect, test } from "bun:test";
import { CallId } from "@aidenhq/core-sdk";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { netPolicy, reportHealth } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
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
  // Connections of the module keep their own pre-hang state and timestamps across the hang, including a sign-in state and an outage.
  await w.q(
    `insert into core.connections (workspace_id, name, module, transport, status, problem, last_ok_at, connected_at, outage_since)
     values
       ($1, 'hang_vendor', 'hang', '{"kind":"http","base":"https://vendor.example/api","auth":{"kind":"header","header":"authorization","secret":"token"}}'::jsonb, 'connected', null, '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', null),
       ($1, 'hang_outage', 'hang', '{"kind":"http","base":"https://vendor.example/api","auth":{"kind":"header","header":"authorization","secret":"token"}}'::jsonb, 'problem', 'vendor down', '2026-01-03T00:00:00Z', '2025-12-31T00:00:00Z', '2026-01-04T00:00:00Z')`,
    [w.ws],
  );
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
  // Two more hangs within five minutes, each with another module's call in flight on the same worker: the hung
  // module's connection shows the problem, never the sibling's.
  for (let i = 0; i < 2; i++) {
    // The replacement answers first, so the spin runs instead of timing out in the queue of a worker still starting.
    expect(await probe(w, [])).toEqual({ ok: true, value: [] });
    const pid = w.host.workers.pid("official");
    const sibling = probe(w, [{ wait: "abort" }], { deadlineMs: 30_000 });
    expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 1_000)).toMatchObject({ error: "timeout" });
    await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
    expect(await sibling).toMatchObject({ error: "worker_restarted" });
  }
  await until("the hang problem", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
  // A module with no handler for an optional hook did not answer for its own code, so the mark stays.
  expect(await w.host.workers.invoke("hang", "hook:waits", {}, 5_000)).toMatchObject({ error: "no_handler" });
  expect(await w.q("select status, problem from core.connections where name = 'hang'")).toEqual([{ status: "problem", problem: "keeps hanging" }]);
  // The hung module answers for itself again: its kernel-set problem clears, while the sibling stays connected.
  expect(await w.host.workers.invoke("hang", "tool:hang.ok", {}, 5_000)).toEqual({ ok: true, value: "ok" });
  await until("the hang problem to clear", async () => {
    const [row] = await w.q("select status, problem from core.connections where name = 'hang'");
    return row?.status === "connected" && row?.problem === null;
  }, 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  const after = await w.q("select name, status, problem, connected_at, last_ok_at, outage_since from core.connections where name in ('hang_vendor', 'hang_outage')");
  const vendorRow = after.find((r) => r.name === "hang_vendor");
  expect(vendorRow).toMatchObject({ status: "connected", problem: null });
  expect(iso(vendorRow?.connected_at)).toBe("2026-01-01T00:00:00.000Z");
  expect(iso(vendorRow?.last_ok_at)).toBe("2026-01-02T00:00:00.000Z");
  const outageRow = after.find((r) => r.name === "hang_outage");
  expect(outageRow).toMatchObject({ status: "problem", problem: "vendor down" });
  expect(iso(outageRow?.outage_since)).toBe("2026-01-04T00:00:00.000Z");
}, 60_000);

test("a long call killed by liveness is counted, and publishing and vendor answers preserve the hang's saved connections", async () => {
  h = await hostWorld({ livenessMs: 500 });
  const w = h;
  expect(await probe(w, [])).toEqual({ ok: true, value: [] });
  const declared = {
    transport: { kind: "http" as const, base: "https://vendor.example/api", auth: { kind: "none" as const } },
    accounts: "one" as const,
    returns: "untrusted" as const,
    read_hint: "trust" as const,
    tools: { read: [], write: [], destructive: [] },
    sends: {},
  };
  await w.q(
    `insert into core.connections (workspace_id, name, module, transport, status, problem, last_ok_at, connected_at, outage_since)
     values
       ($1, 'hang_vendor', 'hang', $2, 'connected', null, '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', null),
       ($1, 'hang_outage', 'hang', $2, 'problem', 'vendor down', '2026-01-03T00:00:00Z', '2025-12-31T00:00:00Z', '2026-01-04T00:00:00Z'),
       ($1, 'hang_healed', 'hang', $2, 'problem', 'vendor down', '2026-01-05T00:00:00Z', '2025-12-30T00:00:00Z', '2026-01-06T00:00:00Z')`,
    [w.ws, JSON.stringify(declared.transport)],
  );
  // Each call's deadline is far beyond the liveness window (the worker is killed silent before it times out). The sibling
  // in flight waits on its own signal, so the running call is the one the hang is attributed to.
  for (let i = 0; i < 3; i++) {
    expect(await probe(w, [])).toEqual({ ok: true, value: [] });
    const pid = w.host.workers.pid("official");
    const sibling = probe(w, [{ wait: "abort" }], { deadlineMs: 30_000 });
    expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 30_000)).toMatchObject({ error: "worker_restarted" });
    await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
    expect(await sibling).toMatchObject({ error: "worker_restarted" });
  }
  await until("the hang problem", async () => (await w.q("select problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  expect(await w.q("select name, status, problem from core.connections where name in ('hang_vendor', 'hang_outage', 'hang_healed') order by name")).toEqual([
    { name: "hang_healed", status: "problem", problem: "keeps hanging" },
    { name: "hang_outage", status: "problem", problem: "keeps hanging" },
    { name: "hang_vendor", status: "problem", problem: "keeps hanging" },
  ]);
  // A vendor answer during the hang is remembered, without clearing the module's hanging mark.
  await w.core.store.tx((tx) => reportHealth(tx, w.ws, "hang_healed", { health: "ok", observedAt: Date.now(), why: "the vendor answered" }));
  expect(await w.q("select status, problem, outage_since from core.connections where name = 'hang_healed'")).toEqual([{ status: "problem", problem: "keeps hanging", outage_since: null }]);
  // Publishing a revision of the running module while it carries the mark keeps the saved connection state until its code answers.
  const live = w.host.registry.modules.get("hang");
  if (!live) throw new Error("the hang module did not load");
  expect(
    await w.host.publish({
      ...live,
      manifest: { ...live.manifest, version: "1.0.1", connections: { ...live.manifest.connections, hang_vendor: declared, hang_outage: declared, hang_healed: declared } },
    }),
  ).toEqual({ ok: true });
  await until("the hang mark to clear after publishing", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === null, 5_000);
  const after = await w.q("select name, status, problem, connected_at, last_ok_at, outage_since from core.connections where name in ('hang_vendor', 'hang_outage', 'hang_healed') order by name");
  const vendorRow = after.find((r) => r.name === "hang_vendor");
  expect(vendorRow).toMatchObject({ status: "connected", problem: null });
  expect(iso(vendorRow?.connected_at)).toBe("2026-01-01T00:00:00.000Z");
  expect(iso(vendorRow?.last_ok_at)).toBe("2026-01-02T00:00:00.000Z");
  const outageRow = after.find((r) => r.name === "hang_outage");
  expect(outageRow).toMatchObject({ status: "problem", problem: "vendor down" });
  expect(iso(outageRow?.outage_since)).toBe("2026-01-04T00:00:00.000Z");
  const healedRow = after.find((r) => r.name === "hang_healed");
  expect(healedRow).toMatchObject({ status: "connected", problem: null, outage_since: null });
  expect(await w.q("select status, problem from core.connections where name = 'hang'")).toEqual([{ status: "connected", problem: null }]);
}, 60_000);

