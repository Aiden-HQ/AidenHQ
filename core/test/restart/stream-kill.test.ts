import { afterEach, expect, test } from "bun:test";
import { OPENROUTER_PICKS } from "../../src/models/index.ts";
import { answer, fakeServer } from "../fake-openrouter.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

let g: Gate | undefined;
let or: ReturnType<typeof fakeServer> | undefined;
afterEach(async () => {
  await g?.close();
  await or?.stop();
  g = undefined;
  or = undefined;
});

const listed = { data: Object.values(OPENROUTER_PICKS).map((p) => ({ id: p.model, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })) };

test("killed mid-stream settles interrupted and replies once", async () => {
  or = fakeServer({ models: listed });
  // The first call names its generation, streams one delta, then stays open and silent; the rerun's call finishes.
  or.reply({ headers: { "x-generation-id": "gen-m1-first" }, events: answer("Half an ans"), hangAfter: 2 }, { headers: { "x-generation-id": "gen-m1-second" }, events: answer("The whole answer.") });
  g = await gate();
  const env = { OPENROUTER_URL: or.url, LOOP: "1" };
  const first = await g.start(env);
  const task = await g.task("what changed this week?");
  await g.marker("in:m1");
  expect((await g.q("select generation_id, status from core.spend"))).toEqual([{ generation_id: "gen-m1-first", status: "reserved" }]);
  await g.kill(first);
  await g.start(env);
  await until("the attempt to end", async () => (await g?.attempt(task))?.find((r) => r.state !== "running"), 30_000);

  expect(or.requests.filter((r) => r.path === "/responses")).toHaveLength(2);
  const replies = await g.q("select body from core.comments where task_id = $1 and author->>'kind' = 'agent' and kind = 'comment'", [task]);
  expect(replies.map((r) => r.body)).toEqual(["The whole answer."]);
  // The killed try is trued up from its stamped generation (the fake's /generation answers 0.5), never left held.
  const spend = await g.q("select generation_id, status, cost_usd::float8 as cost from core.spend order by try");
  expect(spend).toEqual([
    { generation_id: "gen-m1-first", status: "interrupted", cost: 0.5 },
    expect.objectContaining({ generation_id: "gen-m1-second", status: "settled" }),
  ]);
  expect((await g.attempt(task)).map((r) => r.state)).toEqual(["done"]);
}, 60_000);
