// Event routines: a routine that reads the event log compiles to one selector, and its lints hold.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { compile } from "../modules.ts";
import { product, withAgents } from "./local-agents.ts";

test("event routines compile and the lints hold", () => {
  const ev = (event, extra = {}) => ({ "x-watch": { title: "Watch", agent: "x", description: "Watch, then close this task.", event, ...extra } });
  const slack = { connection: "slack", resource: "C0ACME", kind: "message", contains: ["acme"] };
  const github = { connection: "github", resource: "acme/widgets", kind: "issues.opened" };
  const compiled = (routines, yaml, modules = ["github", "slack"]) => compile(product, withAgents({ x: { routines, ...(yaml ? { yaml } : {}) } }, modules)).paperclip;
  for (const e of [slack, github]) {
    const r = compiled(ev(e)).routines["x-watch"];
    assert.equal(r.concurrency, "skip_if_active");
    assert.equal(r.live, true);
    // One selector for both places: lists and lower-cased resources, the connection kept.
    assert.deepEqual(r.event, { ...e, resource: [e.resource.toLowerCase()], kind: [e.kind], ...(e.contains ? { contains: e.contains } : {}) });
    assert.doesNotMatch(r.description, /\{\{batch\}\}|\{\{count\}\}/);
  }
  const refuses = (routines, re, yaml, modules) => assert.throws(() => compiled(routines, yaml, modules), re);
  refuses(ev({ ...slack, filter: { kind: "message" } }), /event\.filter is gone: put its keys on event itself/);
  refuses(ev({ ...slack, color: "red" }), /event: color isn't a selector key/);
  refuses(ev({ ...slack, author: "bob", data: { x: 1 } }), /event\.data\.x isn't a filter key of its connection|data\.x isn't a filter key/);
  refuses(ev({ ...slack, kind: "nope" }), /event\.kind: nope isn't one of its connection's events\.kinds/);
  refuses(ev(slack), /agent x holds none of slack's slack_read_channel/, { connections: { github: "read", paperclip_tasks: ["task_current"] } });
  refuses(ev(slack, { webhook: true }), /routine x-watch: event and webhook can't both be set/);
  refuses(ev(slack, { tools: ["x"] }), /routine x-watch: a routine's tools come from its recipe's uses/);
  refuses(ev({ ...slack, bot: "no" }), /event\.bot is true or false/);
  refuses(ev({ ...slack, connection: ["slack"] }), /event\.connection is a connection's name/);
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
