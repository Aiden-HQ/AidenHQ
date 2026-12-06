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

test("reviewer call is bought once across a rerun", async () => {
  or = fakeServer({ models: { data: Object.values(OPENROUTER_PICKS).map((p) => ({ id: p.model, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })) } });
  or.reply({ events: answer(JSON.stringify({ decision: "approve", reason_code: "clean", reason: "fine", findings: [] })) });
  g = await gate();
  await g.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', 'vet', 'destructive')", [g.ws]);
  await g.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 't', 'vet')", [g.ws, g.agent]);
  const env = { OPENROUTER_URL: or.url };
  const release = await g.hold("w:after-settle");
  const first = await g.start(env);
  const task = await g.task("vet once");
  // Killed after the reviewer's settlement committed, before the review step checkpointed.
  await g.marker("in:w:after-settle");
  await g.kill(first);
  await release();
  await g.start(env);
  await until("the attempt to end", async () => (await g?.attempt(task))?.find((r) => r.state !== "running"), 30_000);
  expect(or.requests.filter((r) => r.path === "/responses").length).toBe(1);
  const write = (await g.q("select effect_key, state from core.writes where task_id = $1", [task]))[0];
  expect(write?.state).toBe("delivered");
  const billed = await g.q("select status, attempt_id from core.spend where step = $1", [`review:${String(write?.effect_key)}:1`]);
  expect(billed.map((r) => r.status)).toEqual(["settled"]);
  expect(billed[0]?.attempt_id).toBe((await g.attempt(task))[0]?.id);
}, 60_000);
