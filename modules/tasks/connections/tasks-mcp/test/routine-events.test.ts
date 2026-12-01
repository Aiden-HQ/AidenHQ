// routine_events reads the run's range from the kernel (GET /v1/events/range) and acknowledges a finished page (POST /v1/events/range/ack)
// with this call's assertion: the kernel binds it to the calling job's task, agent and routine; nothing here reaches Paperclip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, cpSeen, eventsSeen, parse } from "./helpers.ts";

test("routine_events passes the caller through to /v1/events/range and /ack", async () => {
  const { call } = bridge({ agents: { me: { key: "alpha" } }, task: "task-a", run: "run-a", handler: (req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "me" })) });
  cpSeen.length = 0;
  eventsSeen.length = 0;
  const first = parse(await call("routine_events", {}));
  assert.equal(first.out.done, true);
  assert.equal(eventsSeen.at(-1).path, "/v1/events/range");
  assert.ok(eventsSeen.at(-1).moduleKey && eventsSeen.at(-1).caller, "the module's key and the call's assertion go along");
  // `ack` is posted first, then the page after it is read (`after` defaults to `ack`).
  await call("routine_events", { ack: 5 });
  assert.deepEqual(eventsSeen.slice(-2).map((e) => [e.method, e.path, e.body]), [["POST", "/v1/events/range/ack", { through: 5 }], ["GET", "/v1/events/range?after=5", undefined]]);
  await call("routine_events", { after: 7, ack: 5 });
  assert.equal(eventsSeen.at(-1).path, "/v1/events/range?after=7");
  assert.ok(cpSeen.every((c) => c.method === "GET" && c.path === "/api/agents/me"), "no Paperclip write");
  assert.match(JSON.stringify(parse(await call("routine_events", { ack: -1 }))), /ack is a whole number/);
  // callTool's schema check names the field and its type before the tool runs; the tool's own check keeps `ack` below 0.
  assert.match(JSON.stringify(parse(await call("routine_events", { after: "../../v1/agents" }))), /after is a whole number|expected integer, received string at after/);
});
