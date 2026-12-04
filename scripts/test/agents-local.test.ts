// Local modules (the instance's own agents): a local module is a closed allowlist, validated like a module's agents, with
// plain-English schedules.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { product, withAgents } from "./local-agents.ts";

test("a local module has the official schema: only the control plane is the product's own", () => {
  // Ordinary keys compile as they would on an official module.
  const r = compile(product, withAgents({ x: { manifest: { settings: { x_mode: { title: "Mode", default: "a" } }, isolation: "trusted" }, yaml: { isolation: "trusted" } } }));
  assert.equal(r.paperclip.agents.x.isolation, "trusted");
  // The control plane stays the product's (scripts/compiler/capabilities.ts), on the module and on its agents.
  for (const manifest of [{ privileged: ["reviewer"] }, { roles: { requests: ["kernel.apply"] } }, { board_env: { A: "b" } }]) assert.throws(() => compile(product, withAgents({ x: { manifest } })), /module x: .* is the product's own/, JSON.stringify(manifest));
  assert.throws(() => compile(product, withAgents({ x: { yaml: { roles: ["kernel.fleet-admin"] } } })), /kernel\.fleet-admin/);
  // Team membership is compiled from instance.yaml's teams, never claimed by a manifest (a member holds its record's roles).
  assert.throws(() => compile(product, withAgents({ x: { yaml: { member_of: "chief-of-staff" } } })), /agent x: member_of is compiled from instance\.yaml/);
  // A module outside the product declares none of the kernel's or a product module's settings: its default, values or bounds
  // would be what the gateway, the board and the kernel read (the kernel's spend limit here).
  assert.throws(() => compile(product, withAgents({ x: { manifest: { settings: { spend_day_usd: { title: "Spend", default: 999999 } } } } })), /module x: setting spend_day_usd is the kernel's/);
  // A local app's folder is its own module's: never another module's or outside the instance.
  for (const path of ["../other", "../../etc", "/etc"]) assert.throws(() => compile(product, withAgents({ x: { manifest: { apps: [{ name: "x-ui", owner: "a", repo: "acme/x", path }] } } })), /app x-ui: path .* is outside module x's folder/, path);
});

test("a local agent compiles like today's instance agent, with no trial", () => {
  const r = compile(product, withAgents({ x: {} }));
  assert.equal(r.paperclip.agents.x.tier, "local");
  assert.equal(r.paperclip.routines["x-sweep"].status, "active");
  assert.equal(r.paperclip.routines["x-sweep"].tier, "local");
  // A new install is featureful: every product routine is created active as its module declares (a routine's `needs` holds its schedules, not its status).
  assert.equal(r.paperclip.routines["daily-brief"].status, "active");
  const routines = compile(product, withAgents({}, ["slack", "intake", "meetings"])).paperclip.routines;
  assert.deepEqual([routines["intake-judgment"].status, routines["meeting-scan"].status, routines["meeting-scan"].needs], ["active", "active", ["google_workspace"]]);
  const hb = withAgents({}, []);
  writeFileSync(join(hb, "instance.yaml"), YAML.stringify({ ...YAML.parse(readFileSync(join(hb, "instance.yaml"), "utf8")), overrides: { agents: { "chief-of-staff": { heartbeat: true } } } }));
  assert.equal(compile(product, hb).paperclip.routines["heartbeat-chief-of-staff"].status, "active");
  const sweep = (schedules) => ({ "x-sweep": { title: "Sweep", agent: "x", description: "Sweep, then close this task.", schedules } });
  // A routine's schedules are plain English: every cron line the parser makes is one trigger, and together they run at most every 15 minutes.
  assert.throws(() => compile(product, withAgents({ x: { routines: sweep([{ schedule: "every 10 minutes", label: "often" }]) } })), /routine x-sweep: schedule 1: a schedule runs at most every 15 minutes, not every 10/);
  assert.throws(() => compile(product, withAgents({ x: { routines: sweep([{ schedule: "at 9:00", label: "a" }, { schedule: "at 9:10", label: "b" }]) } })), /routine x-sweep: its schedules together run every 10 minutes; a routine runs at most every 15 minutes/);
  // A routine's schedules share one time zone: clock times in two zones can fire closer than they read.
  assert.throws(() => compile(product, withAgents({ x: { routines: sweep([{ schedule: "at 9:00", timezone: "UTC", label: "a" }, { schedule: "at 18:05", timezone: "Asia/Tokyo", label: "b" }]) } })), /x-sweep: its schedules are in different time zones/);
  const at = (routines) => compile(product, withAgents({ x: { routines } })).paperclip.routines["x-sweep"].schedules;
  assert.deepEqual(at(sweep([{ schedule: "every 15 minutes", label: "q" }])).map((t) => t.cron), ["*/15 * * * *"], "every 15 minutes is allowed");
  assert.deepEqual(at(sweep([{ schedule: "every 30 minutes on weekdays between 5:30 and 18:00", label: "w" }])).map((t) => [t.cron, t.label]), [["30 5 * * 1-5", "w#1"], ["*/30 6-17 * * 1-5", "w#2"]], "one schedule, two labelled triggers");
  assert.deepEqual(at(sweep([{ schedule: "every Monday at 9" }, { schedule: "every Friday at 9" }])).map((t) => t.label), ["schedule-1", "schedule-2"], "unlabeled schedules get distinct trigger labels");
  const legacy = compile(product, withAgents({ x: { routines: sweep([{ cron: "0 9 * * 1", label: "m" }]) } }));
  assert.equal(legacy.paperclip.routines["x-sweep"].schedules[0].cron, "0 9 * * 1");
  assert.ok(legacy.warnings.some((w) => /routine x-sweep: schedule 1: `cron:` is now `schedule:`/.test(w)), "a legacy cron key carries over with a warning");
  // An override sets a plain-English schedule on a module's routine.
  const dir = withAgents({ x: {} });
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ ...YAML.parse(readFileSync(join(dir, "instance.yaml"), "utf8")), overrides: { routines: { "x-sweep": { schedules: [{ schedule: "every weekday at 8am", label: "a" }] } } } }));
  assert.equal(compile(product, dir).paperclip.routines["x-sweep"].schedules[0].cron, "0 8 * * 1-5");
  // A routine names the agent it runs as, which may be any compiled agent (a routine carries no grants).
  assert.equal(compile(product, withAgents({ x: { routines: { "x-brief": { title: "Brief", agent: "chief-of-staff", description: "Brief, then close this task.", schedules: [{ cron: "15 8 * * *", label: "m" }] } } } })).paperclip.routines["x-brief"].agent, "chief-of-staff");
  assert.throws(() => compile(product, withAgents({ x: { routines: { "x-brief": { title: "Brief", schedules: [] } } } })), /routine x-brief: agent is required/);
  // Identity is module.yaml's: a handbook with frontmatter is refused; so is the old folder, and listing a local module.
  assert.throws(() => compile(product, withAgents({ x: { md: "---\nname: Evil\n---\n# X\n" } })), /agent x: its AGENTS.md has no frontmatter: identity is in module.yaml/);
  const old = withAgents({ x: {} });
  mkdirSync(join(old, "agents", "y"), { recursive: true });
  writeFileSync(join(old, "agents", "y", "agent.yaml"), "name: Y\n");
  assert.throws(() => compile(product, old), /agents\/y\/agent\.yaml: an owner-built agent is a local module now \(modules\/<name>\/module\.yaml \+ agents\/<key>\/AGENTS\.md\)/);
  assert.throws(() => compile(product, withAgents({ x: {} }, ["x"])), /x is a local module: enabled by its folder/);
  const rules = withAgents({ x: {} });
  mkdirSync(join(rules, "agents"));
  writeFileSync(join(rules, "agents", "x.md"), "More rules.\n");
  assert.throws(() => compile(product, rules), /x is a local agent: its rules are its own AGENTS.md/);
});

test("local agents are validated like module agents, and can't take a module agent's key", () => {
  assert.throws(() => compile(product, withAgents({ x: { yaml: { connections: { nope: "read" } } } })), /x: grant to nope, which is not enabled/);
  // `name?` no module declares is a connection the owner adds on the board: kept for the kernel, in the grant's own shape.
  const board = compile(product, withAgents({ x: { yaml: { connections: { "acme_api?": "write", "acme_crm?": ["search"] } } } })).paperclip.agents.x;
  assert.deepEqual([board.listed, board.enabled_tools.acme_api], [{ acme_api: "write", acme_crm: ["search"] }, undefined]);
  assert.throws(() => compile(product, withAgents({ x: { yaml: { isolation: "untrusted", connections: { "acme_api?": "write" } } } })), /may only read acme_api/);
  assert.throws(() => compile(product, withAgents({ architect: {} })), /duplicate agent: architect/);
  assert.throws(() => compile(product, withAgents({ x: { yaml: { budget: 10 } } })), /agent x: budget is gone: one install limit/);
  assert.throws(() => compile(product, withAgents({ x: { yaml: { reports_to: "nobody" } } })), /x: reports_to nobody, which is not enabled/);
  assert.throws(() => compile(product, withAgents({ x: { routines: { s: { title: "Prepare daily brief", agent: "x", schedules: [] } } } })), /duplicate routine title: Prepare daily brief/);
  // A local routine may have a webhook: its secrets are named from its module and routine, never chosen by it.
  const hook = compile(product, withAgents({ x: { routines: { s: { title: "S", agent: "x", description: "Go, then close this task.", webhook: true } } } })).paperclip.routines.s;
  assert.equal(hook.webhook_secrets, "x_s_webhook");
  assert.throws(() => compile(product, withAgents({ x: { routines: { s: { title: "S", agent: "x", description: "Go.", webhook: true, secrets_prefix: "meetings_meeting_scan_webhook" } } } })), /secrets_prefix is gone/);
});

test("an app's calls compile into its principal: only tools its connection lets apps call, owned by an agent", () => {
  const app = (extra: object) => ({ x: { manifest: { apps: [{ name: "x-ui", owner: "x", repo: "acme/x", path: ".", ...extra }] } } });
  // A write kind's tool too (slack_post files a slack.post record on the app's task).
  const r = compile(product, withAgents(app({ calls: { slack_live: ["slack_owner", "slack_post"] } }), ["slack"]));
  assert.deepEqual(r.paperclip.apps["x-ui"], { owner: "x", calls: { slack_live: ["slack_owner", "slack_post"] } });
  // A tool that acts for the calling agent, a connection that lists none for apps: refused.
  assert.throws(() => compile(product, withAgents(app({ calls: { slack_live: ["slack_channel_context"] } }), ["slack"])), /isn't a tool slack_live lets apps call/);
  assert.throws(() => compile(product, withAgents(app({ calls: { apps: ["app_list"] } }), ["slack"])), /isn't a tool apps lets apps call/);
  assert.throws(() => compile(product, withAgents({ x: { manifest: { apps: [{ name: "x-ui", owner: "nobody", repo: "acme/x", path: ".", calls: { slack_live: ["slack_owner"] } }] } } }, ["slack"])), /owner nobody to be an enabled agent/);
  // No app joins the backplane.
  assert.throws(() => compile(product, withAgents(app({ connects: ["paperclip"] }))), /connects: paperclip is gone/);
});
