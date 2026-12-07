import { afterEach, expect, test } from "bun:test";
import { importObligations, pgDumpSchema, type StepCtx } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
let mini: LegacyMini | undefined;
afterEach(async () => {
  mini?.close();
  mini = undefined;
  await g?.close();
  g = undefined;
});

test("kill during an imported send never sends twice", async () => {
  g = await gate();
  const legacy = await g.task("legacy work");
  await g.db.owner.pool.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2), ($1, 'agent', 'pc-gate', $3)", [g.ws, legacy, g.agent]);
  mini = buildLegacyMini({ stores: ["data/kernel/kernel.db"] });
  const now = new Date().toISOString();
  mini.insert("data/kernel/kernel.db", "records", {
    id: "rec1", kind: "t.send", module: "t", args: JSON.stringify({ text: "hello" }), targets: "{}", executor: "{}", policy: "p", digest: "d", tier: 1, panel: 0, card: "{}",
    requester: JSON.stringify({ kind: "run", agent: "pc-gate", key: "gate" }), task: "pc-task", state: "approved", decided_by: "account:owner", via: "board", created_at: now, updated_at: now,
  });
  const ctx: StepCtx = {
    store: g.db.store,
    owner: g.db.owner,
    ws: g.ws,
    src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: g.db.url },
    stage: "tail",
    now: () => new Date(),
    dumpSchema: pgDumpSchema,
    settings: createSettings(g.db.store, NO_MODULES),
    work: { engine: g.engine, now: () => new Date(), attests: () => false },
    writes: g.writes,
  };
  await importObligations(ctx);
  const gw = g;
  const state = async () => (await gw.q("select state from core.writes where origin->>'legacy' = 'rec1'"))[0]?.state;
  expect(await state()).toBe("intent");

  const release = await g.hold("w:after-claim:send");
  const first = await g.start();
  // Killed after the claim committed, before the vendor was called.
  await g.marker("in:w:after-claim:send");
  await g.kill(first);
  await release();
  await g.start();
  await until("the write is settled as unknown", async () => (await state()) === "unknown", 40_000);
  expect(await g.vendorCalls()).toBe(0);
  const held = await g.q("select t.status from core.tasks t join core.writes x on x.wait_task = t.id where x.origin->>'legacy' = 'rec1'");
  expect(held[0]?.status).not.toBe("done");
}, 120_000);
