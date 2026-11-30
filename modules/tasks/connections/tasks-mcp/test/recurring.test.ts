// task_recurring takes the owner's schedule as plain English and hands it to the board; the board's refusal comes back as the tool's
// error with its two examples, so the agent can rephrase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

const agents = { me: { key: "assistant", roles: ["kernel.board-writer"] } };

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

test("task_create with recurring.owner_words refuses before creating anything, and a retry finds the same task", async () => {
  const COMMENT = "11111111-2222-4333-8444-555555555555";
  const posts: string[] = [];
  let boardCalls: { url: string; body: unknown }[] = [];
  let refuse = false;
  const existing = { id: "old", identifier: "WOR-7", title: "GitHub digest", status: "todo", description: `Summarise.\n\n<!-- source:owner-words:${COMMENT} -->`, assigneeUserId: "owner" };
  const handler = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = req.url ?? "";
      const send = (x) => (res.setHeader("content-type", "application/json"), res.end(JSON.stringify(x)));
      if (req.method === "POST") posts.push(url);
      if (url === "/api/agents/me") return send({ id: "me", name: "Aiden" });
      if (url.endsWith("/agents")) return send([]);
      if (req.method === "GET" && url.includes("/issues?")) return send(url.includes(COMMENT) && (new URL(url, "http://x").searchParams.get("status") ?? "").split(",").includes(existing.status) ? [existing] : []);
      send({});
    });
  };
  const board = async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    boardCalls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    if (refuse && req.url === "/internal/recurring/chat") return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "no schedule in the owner's message" }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.url === "/internal/recurring/chat" ? { schedule: { words: "Mon–Fri at 8:00 AM" } } : { identifier: "WOR-7", schedule: { words: "Mon–Fri at 8:00 AM", nextRunAt: "2026-12-01T04:00:00Z" } }));
  };
  const ask = { title: "GitHub digest", description: "Summarise my open PRs.", marker: "ignored:marker", recurring: { owner_words: COMMENT } };
  const { call } = bridge({ handler, board, agents: { me: { key: "chief-of-staff", roles: ["kernel.board-writer"] } } });

  refuse = true;
  assert.match(parse(await call("task_create", ask)).error ?? "", /no schedule in the owner's message/);
  assert.deepEqual(posts, [], "nothing was created");

  refuse = false;
  boardCalls = [];
  const res = parse(await call("task_create", ask));
  assert.ok(res.out, JSON.stringify(res));
  const out = res.out;
  assert.equal(out.identifier, "WOR-7");
  assert.equal(out.deduplicated, true, "the message id is the marker: a retry returns the same task");
  assert.deepEqual(out.schedule, { words: "Mon–Fri at 8:00 AM", nextRunAt: "2026-12-01T04:00:00Z" });
  assert.deepEqual(out.actions, ["Change time", "Pause"]);
  assert.deepEqual(boardCalls.map((c) => c.url), ["/internal/recurring/chat", "/internal/issues/WOR-7/recurring-chat"]);
  assert.deepEqual(boardCalls[1]!.body, { comment_id: COMMENT });
  assert.match(parse(await bridge({ handler, board, agents: { me: { key: "scout", roles: [] } } }).call("task_create", ask)).error ?? "", /board-writer role/);

  // The task was closed since: a retry still finds it by the message id, so it never makes a second repeat.
  existing.status = "done";
  posts.length = 0;
  const again = parse(await call("task_create", ask));
  assert.equal(again.out?.deduplicated, true, JSON.stringify(again));
  assert.deepEqual(posts, [], "no second task for a closed one");
});
