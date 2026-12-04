// Event routines on a schedule: a schedule makes a reader scheduled unless it would leave the log unread; the bundle's intake-judgment.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { compile } from "../modules.ts";
import { product, withAgents } from "./local-agents.ts";

const ev = (event, extra = {}) => ({ "x-watch": { title: "Watch", agent: "x", description: "Watch, then close this task.", event, ...extra } });
const slack = { connection: "slack", resource: "C0ACME", kind: "message", contains: ["acme"] };
const compiled = (routines, yaml, modules = ["github", "slack"]) => compile(product, withAgents({ x: { routines, ...(yaml ? { yaml } : {}) } }, modules)).paperclip;
const refuses = (routines, re, yaml, modules) => assert.throws(() => compiled(routines, yaml, modules), re);

test("a scheduled event routine reads within the log's three days; the bundle's intake-judgment is a product event routine", () => {
  // A schedule makes a reader scheduled; `wake: live` keeps it live; one that would leave the 3-day log unread is refused.
  const hourly = { schedules: [{ cron: "5 * * * *", label: "hourly" }] };
  assert.equal(compiled(ev(slack, hourly)).routines["x-watch"].live, false);
  assert.equal(compiled(ev(slack, { ...hourly, wake: "live" })).routines["x-watch"].live, true);
  refuses(ev(slack, { schedules: [{ cron: "0 9 1 * *", label: "monthly" }] }), /would gap/);
  // The gap is elapsed time in the routine's zone: 0 8 * * 1,3,5 reads 72h on the clock, but Fri 8am EDT -> Mon 8am EST is 73h.
  const ny = { schedules: [{ cron: "0 8 * * 1,3,5", timezone: "America/New_York", label: "weekdays" }] };
  refuses(ev(slack, ny), /gap 73 hours/);
  assert.equal(compiled(ev(slack, { schedules: [{ cron: "0 8 * * 1,3,5", timezone: "UTC", label: "weekdays" }] })).routines["x-watch"].live, false, "72h in UTC still fits");
  refuses({ "x-r": { title: "R", agent: "x", description: "Go.", schedules: [{ cron: "0 9 * *", label: "x" }] } }, /didn't understand|isn't a valid cron line/);
  refuses({ "x-r": { title: "R", agent: "x", description: "Go.", schedules: [{ cron: "0 99 * * *", label: "x" }] } }, /didn't understand|isn't a valid cron line/);
  refuses({ "x-r": { title: "Repeats: DEMO-1", agent: "x", description: "Go.", schedules: [{ cron: "0 9 * * *", label: "x" }] } }, /"Repeats: " is the board's/);
  refuses(ev(slack), /doesn't hold paperclip_tasks\.routine_events/, { connections: { slack: "read", paperclip_tasks: ["task_current"] }, profile: "engineer" });
  // The bundle's intake-judgment is a product event routine (any resource, "*" is no longer a product-only value): no webhook, no secrets.
  const bundle = compile(product, withAgents({}, ["slack", "intake"])).paperclip;
  const r = bundle.routines["intake-judgment"];
  assert.deepEqual([r.event.resource, r.concurrency, r.live, r.webhook, r.secrets_prefix], ["*", "skip_if_active", true, undefined, undefined]);
  assert.ok(bundle.agents[r.agent].enabled_tools.paperclip_tasks.includes("routine_events"), "its agent reads its events");
});
