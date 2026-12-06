import { afterEach, expect, test } from "bun:test";
import { CallId } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { ToolResult } from "../../src/writes/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// The gate test: a tool that blocks its worker's event loop times out for its caller, the worker is killed and
// replaced, and the kernel keeps serving everything else meanwhile.
test("hung worker is killed and the kernel keeps serving", async () => {
  let sent = 0;
  const executor: Executor = { execute: async () => (sent++, { outcome: "delivered", result: { id: "n1" } }) };
  h = await hostWorld({ livenessMs: 3_000, executor });
  const w = h;
  const caller = await w.agent("caller");
  const writer = await w.agent("writer");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'hang', 'spin'), ($1, $3, 'probe', 'note')", [w.ws, caller, writer]);
  const firstPid = w.host.workers.pid("official");
  const oldToken = w.host.workers.token("official") ?? "";
  let spun: { result: ToolResult; ms: number } | undefined;
  let wrote: ToolResult | undefined;
  w.bodies.set(caller, async (a) => {
    const started = Date.now();
    const result = await a.tool("spin", { connection: "hang", tool: "spin", args: {} });
    spun = { result, ms: Date.now() - started };
    return {};
  });
  w.bodies.set(writer, async (a) => {
    wrote = await a.tool("note", { connection: "probe", tool: "note", args: { n: 1 } });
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
    expect([wrote, sent, w.host.workers.pid("official")]).toEqual([{ kind: "ok", result: { id: "n1" } }, 1, firstPid]);
    await until("the hanging call to time out", async () => spun, 6_000);
    expect(spun?.result).toMatchObject({ kind: "failed", error: expect.stringContaining("deadline") });
    expect(spun?.ms).toBeLessThan(2_500);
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
    const pid = w.host.workers.pid("official");
    expect(await w.host.workers.invoke("hang", "tool:hang.spin", {}, 1_000)).toMatchObject({ error: "timeout" });
    await until("the worker to be replaced", async () => w.host.workers.pid("official") !== pid && w.host.workers.pid("official") !== undefined, 8_000);
  }
  await until("the hang problem", async () => (await w.q("select status, problem from core.connections where name = 'hang'"))[0]?.problem === "keeps hanging", 3_000);
}, 60_000);
