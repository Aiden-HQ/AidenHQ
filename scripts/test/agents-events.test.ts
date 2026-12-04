// Event routines: a routine that reads the event log compiles to one selector, and its refusals hold.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { compile } from "../modules.ts";
import { product, withAgents } from "./local-agents.ts";

const ev = (event, extra = {}) => ({ "x-watch": { title: "Watch", agent: "x", description: "Watch, then close this task.", event, ...extra } });
const slack = { connection: "slack", resource: "C0ACME", kind: "message", contains: ["acme"] };
const compiled = (routines, yaml, modules = ["github", "slack"]) => compile(product, withAgents({ x: { routines, ...(yaml ? { yaml } : {}) } }, modules)).paperclip;
const refuses = (routines, re, yaml, modules) => assert.throws(() => compiled(routines, yaml, modules), re);
const github = { connection: "github", resource: "acme/widgets", kind: "issues.opened" };

test("an event routine compiles to one selector, and a bad one is refused", () => {
  for (const e of [slack, github]) {
    const r = compiled(ev(e)).routines["x-watch"];
    assert.equal(r.concurrency, "skip_if_active");
    assert.equal(r.live, true);
    // One selector for both places: lists and lower-cased resources, the connection kept.
    assert.deepEqual(r.event, { ...e, resource: [e.resource.toLowerCase()], kind: [e.kind], ...(e.contains ? { contains: e.contains } : {}) });
    assert.doesNotMatch(r.description, /\{\{batch\}\}|\{\{count\}\}/);
  }
  refuses(ev({ ...slack, filter: { kind: "message" } }), /event\.filter is gone: put its keys on event itself/);
  refuses(ev({ ...slack, color: "red" }), /event: color isn't a selector key/);
  refuses(ev({ ...slack, author: "bob", data: { x: 1 } }), /event\.data\.x isn't a filter key of its connection|data\.x isn't a filter key/);
  refuses(ev({ ...slack, kind: "nope" }), /event\.kind: nope isn't one of its connection's events\.kinds/);
  refuses(ev(slack), /agent x holds none of slack's slack_read_channel/, { connections: { github: "read", paperclip_tasks: ["task_current"] } });
  refuses(ev(slack, { webhook: true }), /routine x-watch: event and webhook can't both be set/);
  refuses(ev(slack, { tools: ["x"] }), /routine x-watch: a routine's tools come from its recipe's uses/);
  refuses(ev({ ...slack, bot: "no" }), /event\.bot is true or false/);
  refuses(ev({ ...slack, connection: ["slack"] }), /event\.connection is a connection's name/);
});
