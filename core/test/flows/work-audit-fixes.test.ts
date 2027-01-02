import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { boardWorld, type BoardWorld } from "../board-world.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { agentTask, grantCore, numberOf, ownerTask, run } from "./task-tools-kit.ts";

// Audit fixes in the work, board-read and conversation seams, each through the route, tool or event that meets them.

let w: BoardWorld | undefined;
let l: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
  await l?.close();
  l = undefined;
});

test("an agent's recurring task takes the same cron rule as the Board: five fields, aliases and a line that runs", async () => {
  const x = (l = await loopWorld());
  const rhea = await x.agent("rhea");
  await grantCore(x, rhea, "task_recurring");
  const weekly = await ownerTask(x, "Weekly team update");
  const n = await numberOf(x, weekly);
  const set = (cron: string) => ["task_recurring", { task: n, action: "set", cron, tz: "Asia/Dubai" }] as [string, unknown];
  const r = await run(x, rhea, () => agentTask(x, rhea), set("*/5 * * * * *"), set("0 0 31 2 *"), set("@midnight"));
  expect(r.out[0]).toContain("invalid");
  expect(r.out[1]).toContain("invalid");
  expect(r.out[2]).toContain("repeats on schedule");
  expect(await x.q("select s.cron from core.schedules s join core.tasks t on t.schedule_id = s.id where t.id = $1", [weekly])).toEqual([{ cron: "@midnight" }]);
}, 30_000);
