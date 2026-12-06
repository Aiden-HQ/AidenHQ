import { afterEach, expect, test } from "bun:test";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

test("billedCall persists its output with its settlement", async () => {
  g = await gate();
  await g.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', 'judge', 'destructive')", [g.ws]);
  await g.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 't', 'judge')", [g.ws, g.agent]);
  const release = await g.hold("w:after-settle");
  const first = await g.start();
  const task = await g.task("judge once");
  await g.marker("in:w:after-settle");
  await g.kill(first);
  await release();
  await g.start();
  await until("the attempt to end", async () => (await g?.attempt(task))?.find((r) => r.state !== "running"), 30_000);
  // The rerun of the review step found the stored output: one paid call, one settled row, and the write went out.
  expect((await g.counts())["judge-call"]).toBe(1);
  expect((await g.q("select status from core.spend where step = 'judge:review'")).map((r) => r.status)).toEqual(["settled"]);
  expect((await g.q("select state from core.writes where task_id = $1", [task]))[0]?.state).toBe("delivered");
}, 60_000);
