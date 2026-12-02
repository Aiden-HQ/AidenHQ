// Ops events and the metrics scrape (ops-events.ts): content-free by construction; the scrape answers with or without a token, as asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { metricsHandler, opsEvent, opsFromFact, opsLine, opsSink } from "../src/ops-events.ts";

test("ops events carry no free text", () => {
  const lines: string[] = [];
  opsSink((l) => lines.push(l));
  opsEvent("job.ended", { agent: "chief-of-staff", task: "WOR-12", state: "done", exit: 0, seconds: 4.2, cost_usd: 0.12, why: "free text key", note: "x" });
  opsEvent("error", { component: "kernel", code: "boom happened\nin the middle of a prompt" });
  opsEvent("ops.audit", { route: "pause", agent: "Fix the login bug please", result: "ok" });
  opsEvent("job.started", { agent: "a".repeat(65), task: "t", job: "j-1", extra: "dropped" });
  const [ended, error, audit, started] = lines.map((l) => JSON.parse(l));
  assert.deepEqual(ended, { stream: "ops", event: "job.ended", agent: "chief-of-staff", task: "WOR-12", state: "done", exit: 0, seconds: 4.2, cost_usd: 0.12 }, "an unknown key is dropped");
  assert.deepEqual(error, { stream: "ops", event: "error", component: "kernel" }, "a value with a space or a newline drops that field");
  assert.deepEqual(audit, { stream: "ops", event: "ops.audit", route: "pause", result: "ok" });
  assert.deepEqual(started, { stream: "ops", event: "job.started", task: "t", job: "j-1" }, "over 64 characters drops the field");
  assert.equal(opsLine("nope" as never, {}), undefined);
  // The job facts become events: the task's title is never in a fact's data fields the allowlist reads.
  lines.length = 0;
  opsFromFact({ type: "job.ended", subject: "job:j-1", at: "2026-12-01T00:00:10.000Z", actor: "agent:cos", task: "WOR-1", data: { state: "done", exit: 0, cost_usd: 0.5, final: "the whole answer text", why: "free words" } });
  assert.deepEqual(JSON.parse(lines[0]!), { stream: "ops", event: "job.ended", agent: "cos", task: "WOR-1", job: "j-1", state: "done", exit: 0, cost_usd: 0.5 });
});

test("/metrics answers Prometheus text without auth, and drops rows whose labels are not tokens", async (t) => {
  const src = { running: () => [{ agent: "cos", n: 1 }, { agent: "Fix the login bug for bob@x.com please", n: 1 }], jobs: () => [{ agent: "cos", state: "done", n: 3 }], spend: () => [{ agent: "cos", period: "day" as const, usd: 1.25 }], paused: () => true, modelState: () => "quota" as const, applyHealth: () => 1 };
  const server = createServer(metricsHandler(src));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/metrics`;
  const r = await fetch(url);
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /aidenhq_spend_usd\{agent="cos",period="day"\} 1\.25/);
  assert.match(body, /aidenhq_paused 1/);
  assert.match(body, /aidenhq_model_paused\{kind="quota"\} 1/);
  assert.doesNotMatch(body, /login|bob@/);
  assert.equal((await fetch(url.replace("/metrics", "/other"))).status, 404);
});

test("a token handler refuses without the bearer and serves with it; no handler is the opted-in scrape", async (t) => {
  const src = { running: () => [], jobs: () => [], spend: () => [], paused: () => false, modelState: () => "ready" as const, applyHealth: () => undefined };
  const authed = createServer(metricsHandler(src, () => "s3cret"));
  const open = createServer(metricsHandler(src));
  await Promise.all([new Promise<void>((r) => authed.listen(0, "127.0.0.1", r)), new Promise<void>((r) => open.listen(0, "127.0.0.1", r))]);
  t.after(() => { authed.close(); open.close(); });
  const at = (s: ReturnType<typeof createServer>) => `http://127.0.0.1:${(s.address() as { port: number }).port}/metrics`;
  assert.equal((await fetch(at(authed))).status, 401, "no token: refused, so an operator's own listener keeps its auth");
  assert.equal((await fetch(at(authed), { headers: { authorization: "Bearer s3cret" } })).status, 200);
  assert.equal((await fetch(at(authed), { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(at(open))).status, 200, "the chart's opted-in scrape carries no token");
});
