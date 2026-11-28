// task_recurring takes the owner's schedule as plain English and hands it to the board; the board's refusal comes back as the tool's
// error with its two examples, so the agent can rephrase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

const agents = { me: { key: "assistant", roles: ["board-writer"] } };

test("task_recurring sends the schedule as written, and a refusal carries its examples", async () => {
  const seen: { url: string; body: unknown }[] = [];
  let refuse = false;
  const board = async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    if (refuse) return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: 'a schedule runs at most every 15 minutes, not every 10. Try "every 15 minutes" or "every 30 minutes on weekdays between 9:00 and 17:00".' }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ identifier: "WOR-1", recurring: { summary: "Every 30 min, Mon–Fri" } }));
  };
  const { call } = bridge({ handler: (req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.url === "/api/agents/me" ? { id: "me", name: "Rhea" } : {})), board, agents });
  const ok = parse(await call("task_recurring", { issue: "WOR-1", action: "set", schedule: "every 30 minutes on weekdays", repos: ["acme/web"] }));
  assert.ok(ok.out, JSON.stringify(ok));
  assert.deepEqual(seen.at(-1), { url: "/internal/issues/WOR-1/recurring", body: { action: "set", schedule: "every 30 minutes on weekdays", repos: ["acme/web"] } });
  refuse = true;
  const bad = parse(await call("task_recurring", { issue: "WOR-1", action: "set", schedule: "every 10 minutes" }));
  assert.match(bad.error ?? "", /Try "every 15 minutes" or "every 30 minutes on weekdays/);
  assert.match(parse(await call("task_recurring", { issue: "WOR-1", action: "set" })).error ?? "", /set needs `schedule`/);
});
