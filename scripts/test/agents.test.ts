// Local modules (the instance's own agents) and the Architect: the role template compiles as a local module; a local module
// is a closed allowlist; the Architect can't change the fleet itself.
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, copyFileSync, statSync, chmodSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, grantEntry, writeTools } from "../modules.ts";
import { handbookParts } from "../handbook.ts";
import { BUNDLE } from "./bundle.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const template = join(product, "modules/agent-builder/templates/pr-review-chaser");
const owner = { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x", product_repo: "acme/aidenhq" }; // product_repo: source modules require the warehouse

/**
 * An instance with one local module per key, each holding that one agent: { key: { yaml (merged over the template's agent;
 * undefined drops a field), md, routines (replace the template's), manifest (merged over the module's top level) } }.
 */
function withAgents(folders, modules = [], settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, ...modules], settings: { ...owner, ...settings } }));
  const tpl = YAML.parse(readFileSync(join(template, "module.yaml"), "utf8"));
  for (const [key, { yaml = {}, md, routines, manifest = {} } = {}] of Object.entries(folders)) {
    mkdirSync(join(dir, "modules", key, "agents", key), { recursive: true });
    const def = { ...tpl.agents["pr-review-chaser"], ...yaml };
    for (const [k, v] of Object.entries(yaml)) if (v === undefined) delete def[k];
    const rs = routines ?? Object.fromEntries(Object.entries(tpl.routines).map(([k, r]) => [k.replace("pr-review-chaser", key), { ...r, agent: key }]));
    writeFileSync(join(dir, "modules", key, "module.yaml"), YAML.stringify({ name: key, description: "A test agent.", agents: { [key]: def }, routines: rs, ...manifest }));
    writeFileSync(join(dir, "modules", key, "agents", key, "AGENTS.md"), md ?? readFileSync(join(template, "agents/pr-review-chaser/AGENTS.md"), "utf8"));
  }
  return dir;
}
const writesOf = (r, a, conn) => a.enabled_tools[conn].filter((t) => r.paperclip.mcp_servers[conn].tools.write.includes(t));

test("the role template compiles as a local agent: its designed grants, its routine, tier local", () => {
  const r = compile(product, withAgents({ "review-chaser": {} }, ["github", "slack"]));
  const a = r.paperclip.agents["review-chaser"];
  assert.equal(a.module, "review-chaser");
  assert.equal(a.tier, "local");
  assert.equal(a.reports_to, "chief-of-staff");
  assert.match(a.title, /^Chases pull requests/);
  assert.match(a.instructions, /modules\/review-chaser\/agents\/review-chaser\/AGENTS\.md$/);
  assert.deepEqual(a.roles, []);
  assert.deepEqual(writesOf(r, a, "slack"), ["slack_send_message_draft"]);
  assert.equal(r.paperclip.routines["review-chaser-sweep"].agent, "review-chaser");
  assert.equal(r.paperclip.routines["review-chaser-sweep"].schedules[0].timezone, "Europe/London");
  assert.equal(r.catalog.find((m) => m.name === "review-chaser").enabled, true);
});

test("the triage and digest templates compile as event routines on a schedule, reading the log", () => {
  for (const [name, conns] of [["triage-bot", ["slack"]], ["digest-writer", ["slack", "github"]]]) {
    const dir = mkdtempSync(join(tmpdir(), "inst-"));
    writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, ...conns], settings: owner }));
    cpSync(join(product, "modules/agent-builder/templates", name), join(dir, "modules", name), { recursive: true });
    const r = compile(product, dir);
    const routine = Object.values(r.paperclip.routines).find((x) => x.agent === name);
    assert.ok(routine.event, `${name}'s routine reads the event log`);
    assert.ok(routine.schedules.length && !routine.live, `${name}'s routine reads on its schedule`);
    assert.match(routine.description, /routine_events/);
  }
});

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
  const r = compile(product, withAgents({ x: {} }, [], { quiet_start: "on" }));
  assert.equal(r.paperclip.agents.x.tier, "local");
  assert.equal(r.paperclip.routines["x-sweep"].status, "active", "a local routine is active under quiet start");
  assert.equal(r.paperclip.routines["x-sweep"].tier, "local");
  assert.equal(r.paperclip.routines["daily-brief"].status, "paused", "a product module's schedule waits under quiet start");
  const quiet = compile(product, withAgents({}, ["slack", "intake"], { quiet_start: "on" })).paperclip.routines;
  assert.equal(quiet["intake-judgment"].status, "paused", "a product module's event routine waits too");
  // A heartbeat the instance turned on runs: quiet start held it off until then.
  const hb = withAgents({}, [], { quiet_start: "on" });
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
  assert.throws(() => compile(product, withAgents({ architect: {} })), /duplicate agent: architect/);
  assert.throws(() => compile(product, withAgents({ x: { yaml: { budget: 10 } } })), /agent x: budget is gone: one install limit/);
  assert.throws(() => compile(product, withAgents({ x: { yaml: { reports_to: "nobody" } } })), /x: reports_to nobody, which is not enabled/);
  assert.throws(() => compile(product, withAgents({ x: { routines: { s: { title: "Prepare daily brief", agent: "x", schedules: [] } } } })), /duplicate routine title: Prepare daily brief/);
  // A local routine may have a webhook: its secrets are named from its module and routine, never chosen by it.
  const hook = compile(product, withAgents({ x: { routines: { s: { title: "S", agent: "x", description: "Go, then close this task.", webhook: true } } } })).paperclip.routines.s;
  assert.equal(hook.webhook_secrets, "x_s_webhook");
  assert.throws(() => compile(product, withAgents({ x: { routines: { s: { title: "S", agent: "x", description: "Go.", webhook: true, secrets_prefix: "meetings_meeting_scan_webhook" } } } })), /secrets_prefix is gone/);
});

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
    assert.match(r.description, /New events for this routine: read them with routine_events, ack each page you finish, then follow the routine above\.$/);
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
  assert.match(r.description, /read them with routine_events, ack each page/);
  assert.ok(bundle.agents[r.agent].enabled_tools.paperclip_tasks.includes("routine_events"), "its agent reads its events");
});

test("the Architect: high effort, only its own role, no fleet tools, reads every source; it changes the fleet only by delegating", () => {
  const a = compile(product, withAgents({}, ["slack", "github"])).paperclip.agents.architect;
  assert.deepEqual([a.model, a.reasoning_effort], [undefined, "high"]); // the provider's default model
  assert.deepEqual(a.roles, ["kernel.architect", "kernel.repo-checkout"]);
  assert.deepEqual(a.enabled_tools.owner_channel, ["notify"]);
  assert.deepEqual(a.enabled_tools.apps, ["app_list", "app_status", "app_logs", "app_view", "web_view", "warehouse_query"]); // research reads only: no deploys, and the request and role reads would refuse it anyway
  assert.ok(a.enabled_tools.slack.includes("slack_read_thread") && !a.enabled_tools.slack.some((t) => /send|draft/.test(t)));
  assert.ok(a.enabled_tools.github.includes("github_issue_read") && !a.enabled_tools.github.some((t) => /comment|create|update|review|rerun/.test(t)));
  for (const t of ["fleet_control", "fleet_status", "task_relay_owner_words", "task_update", "task_create"]) assert.ok(!a.enabled_tools.paperclip_tasks.includes(t), t);
});

test("the web for every crew agent: web_view and app_view granted (an agent may opt its search down); Engineers get their own grants and the task reads", () => {
  const dir = withAgents({ "review-chaser": { yaml: { web_search: "disabled" } } }, ["slack", "github", "intake", "meetings", "engineering", "primer"]);
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "slack", "github", "intake", "meetings", "engineering", "primer"], settings: { ...owner, owner_email: "e@x", product_repo: "acme/aidenhq" } }));
  const r = compile(product, dir);
  const codex = Object.entries(r.paperclip.agents).filter(([, a]) => a.profile === "crew");
  assert.ok(codex.length >= 8);
  // Every codex agent can view apps; web_view goes to all but those with web search off (the email/Slack scouts).
  for (const [key, a] of codex) {
    assert.ok(a.enabled_tools.apps?.includes("app_view"), `${key} lacks app_view`);
    if (a.web_search !== "disabled") assert.ok(a.enabled_tools.apps?.includes("web_view"), `${key} lacks web_view`);
  }
  // The intake agents (Slack and email): untrusted text in, so no web out.
  const intake = Object.entries(r.paperclip.agents).filter(([, a]) => a.module === "intake" && a.department.id === "intake");
  assert.ok(intake.length);
  for (const [k, a] of intake) {
    assert.equal(a.web_search, "disabled", k);
    assert.ok(!a.enabled_tools.apps?.includes("web_view"), k);
    // Reads only, plus the owner's page, its own tasks, its own source cursors, Intake's own decisions and look-back and the owner's own Gmail labels
    // (gmail_label: no system label, no new one, nobody else sees it): no tool a connection tags write that reaches anyone else.
    const own = ["notify", "source_ack", "gmail_label", "intake_decide", "intake_lookback"];
    const writes = Object.entries(a.enabled_tools).flatMap(([c, list]) => list.filter((t) => c !== "paperclip_tasks" && !own.includes(t) && writeTools(r.paperclip.mcp_servers[c]).includes(t)).map((t) => `${c}.${t}`));
    assert.deepEqual(writes, [], k);
  }
  // An Engineer has what it grants itself (commenting on its own task, attaching its own task's file, reading its own
  // approval cards, finishing it, handing back its part of an owner's task for their reply (the ending task_finish
  // refuses there), recording its wait), ship_configure alone of ship's tools (a ship task's generate
  // command, which it proposes) and the tasks module's reads.
  assert.deepEqual(r.paperclip.agents.engineer.enabled_tools, { apps: ["app_list", "app_status", "app_view", "app_check", "web_view"], github: ["github_whoami", "github_project_read", "github_issue_read", "github_search_issues", "github_issue_comment", "github_job_log", "github_pr_files", "github_product_issue_status", "github_pr_threads", "github_pr_thread_reply", "github_pr_thread_resolve"], code_review: ["code_review_findings", "code_review_resolve", "code_review_combos"], ship: ["ship_configure"], paperclip_tasks: ["task_file_upload", "task_finish", "task_handoff", "task_wait", "task_approvals", "task_comment", "task_get", "task_search"] });
  assert.equal(r.paperclip.agents["review-chaser"].web_search, "disabled");
  assert.equal(r.paperclip.agents.assistant.web_search, undefined);
});

test("the Fleet Steward's grants: reads, its predecessors' writes and settling stuck tasks; no public GitHub write and no web", () => {
  // Roster merge 5.3 (Fleet Ops, Agent Coach, Librarian). It reads every agent's evidence (fleet-audit), so it must never
  // gain a write that reaches outside the fleet: product bugs go to the Maintainer. Inside the fleet it settles stuck work
  // (fleet-settle: task_route, and task_finish/task_cancel on any agent's task) and ends its own part of the owner's task
  // with task_handoff (WOR-10233). An edit that widens this fails here.
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  mkdirSync(join(dir, "agents"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "github", "meetings", "grafana", "maintainer", "agent-builder"], settings: owner }));
  const r = compile(product, dir);
  const a = r.paperclip.agents["fleet-steward"];
  const writes = Object.entries(a.enabled_tools).flatMap(([c, list]) => list.filter((t) => writeTools(r.paperclip.mcp_servers[c]).includes(t)).map((t) => `${c}.${t}`)).sort();
  // routing_tune and routing_judge: the routing learning loop, each a reviewed kernel.apply of the instance's own routing.
  // fleet_operate: the operator's typed kernel.fleet_op (pause/resume, stop, restart, roll back; AI-reviewed);
  // graded task's deliverable moved to the work that landed (owner, 2026-11-23: the Steward owns fleet operations).
  assert.deepEqual(writes, ["apps.person_identity_decide", "fleet_steward.fleet_operate", "fleet_steward.routing_judge", "fleet_steward.routing_tune", "ops_mcp.meeting_note_correct", "owner_channel.notify", "paperclip_tasks.coach_record", "paperclip_tasks.task_block", "paperclip_tasks.task_cancel", "paperclip_tasks.task_comment", "paperclip_tasks.task_create", "paperclip_tasks.task_delegate", "paperclip_tasks.task_finish", "paperclip_tasks.task_handoff", "paperclip_tasks.task_route", "paperclip_tasks.task_schedule", "paperclip_tasks.task_wait"]);
  assert.deepEqual(a.enabled_tools.github, ["github_product_issue_status", "github_issue_link", "github_issue_list", "github_issue_read"]);
  assert.equal(a.web_search, "disabled");
  assert.ok(!a.enabled_tools.apps.includes("web_view"));
  // product-issues: the digest's live-fix check reads the product-bug issues' status (github_product_issue_status); filing is the Maintainer's.
  assert.deepEqual(a.roles, ["kernel.fleet-read", "kernel.fleet-settle", "kernel.fleet-audit", "kernel.librarian", "kernel.routing-tuner", "product-issues"]);
  // security-watch: the Maintainer's security report comes back through here (#2377); the default bundle has the module on.
  assert.deepEqual(a.delegate_to, ["engineer", "app-maintainer", "app-owners", "architect", "maintainer", "chief-of-staff", "security-watch"]);
  assert.ok(r.paperclip.agents.maintainer.enabled_tools.github.includes("github_product_issue"), "the Maintainer files product bugs");
});

test("the security module's agents may hand a fix task to the Fleet Steward, and only to it", () => {
  // Security Watch and the Red Teamer file their fixes as tasks for the Fleet Steward, which routes them to the owner's
  // engineer (#815). Without the list `delegateIds` falls back to their reports and the Engineers, so the task_create with
  // `assignee: fleet-steward` is refused and the task lands on the owner's board. `fleet-steward?` resolves only when the
  // module is on, so an instance running security without it still compiles with an empty list.
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  mkdirSync(join(dir, "agents"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "warehouse", "security"], settings: owner }));
  const r = compile(product, dir);
  for (const key of ["security-watch", "red-teamer"]) assert.deepEqual(r.paperclip.agents[key].delegate_to, ["fleet-steward"], key);
  // And the Steward may hand a Maintainer's security report back to Security Watch (#2377). `security-watch?` resolves only
  // with the module on, so this holds only in the compile above.
  assert.ok(r.paperclip.agents["fleet-steward"].delegate_to.includes("security-watch"), "the Steward's delegate_to includes security-watch");
  const without = mkdtempSync(join(tmpdir(), "inst-"));
  mkdirSync(join(without, "agents"));
  writeFileSync(join(without, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: BUNDLE.filter((n) => n !== "fleet-steward"), settings: owner }));
  const s = compile(product, without);
  for (const key of ["security-watch", "red-teamer"]) assert.deepEqual(s.paperclip.agents[key].delegate_to, [], `${key} without the Fleet Steward`);
  const noSecurity = mkdtempSync(join(tmpdir(), "inst-"));
  mkdirSync(join(noSecurity, "agents"));
  writeFileSync(join(noSecurity, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: BUNDLE.filter((n) => n !== "security"), settings: owner }));
  const n = compile(product, noSecurity);
  assert.ok(!n.paperclip.agents["fleet-steward"].delegate_to.includes("security-watch"), "no security-watch without the security module");
});
test("the in-box `aidenhq task|tasks` reads are the tasks module's default grant: crew and Engineer yes; check no", () => {
  const reads = (yaml) => (compile(product, withAgents({ x: { yaml } }, ["slack"])).paperclip.agents.x.enabled_tools.paperclip_tasks ?? []).filter((t) => ["task_get", "task_search"].includes(t)).sort();
  const crew = { connections: { slack: "read" } };
  assert.deepEqual(reads(crew), ["task_get", "task_search"]);
  assert.deepEqual(reads({ ...crew, image: "agent-base" }), ["task_get", "task_search"]);
  assert.deepEqual(reads({ ...crew, profile: "check" }), [], "a check agent");
  assert.deepEqual(reads({ ...crew, profile: "engineer" }), ["task_get", "task_search"], "an Engineer");
});

test("a webhook's secrets are named from its module and routine, and owned by that module", async () => {
  const { webhookSecrets } = await import("../modules.ts");
  assert.equal(webhookSecrets("meetings", "meeting-scan"), "meetings_meeting_scan_webhook");
  const r = compile(product, withAgents({}, ["meetings"])).paperclip.routines;
  assert.equal(r["meeting-scan"]?.webhook_secrets, "meetings_meeting_scan_webhook");
});

test("app incidents, app requests and security scans wake their agent through the event log, never a webhook", () => {
  const { routines, agents } = compile(product, withAgents({}, ["apps-platform", "security"])).paperclip;
  const want = { "app-incident": ["apps", "app.incident"], "app-request": ["apps", "app.request"], "security-scan": ["security", "security.scan_done"] };
  for (const [key, [connection, kind]] of Object.entries(want)) {
    const r = routines[key];
    assert.deepEqual([r.event.connection, r.event.kind, r.concurrency, r.live, r.webhook, r.webhook_secrets], [connection, [kind], "skip_if_active", true, undefined, undefined], key);
    assert.ok(agents[r.agent].enabled_tools.paperclip_tasks.includes("routine_events"), `${key}: its agent reads its events`);
  }
  assert.ok(routines["security-scan"].schedules?.length, "the daily check stays");
});

test("intake compiles one live judgment routine and no per-source triage routines; Aria reads calendar replies live and Intake leaves them to her", () => {
  const r = compile(product, withAgents({}, ["slack", "intake", "telegram", "whatsapp"]));
  const intake = Object.entries(r.paperclip.routines).filter(([, x]) => (x as { agent: string }).agent === "inbox-agent").map(([k]) => k).sort();
  assert.deepEqual(intake, ["inbox-lookback", "intake-judgment", "primer-digest"].filter((k) => r.paperclip.routines[k]));
  assert.ok(!intake.some((k) => /triage|inbox-scan/.test(k)));
  assert.deepEqual([r.paperclip.routines["intake-judgment"].live, r.paperclip.routines["intake-judgment"].event.connection], [true, "intake"]);
  const aria = r.paperclip.routines["calendar-replies"];
  assert.deepEqual([aria.live, aria.event], [true, { connection: "google_workspace", resource: "*", kind: ["calendar_reply"] }]);
  assert.deepEqual(r.points.intake.rules, [{ match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", module: "aria" }, { match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", module: "google" }]);
  // Intake's code clears the Gmail label with its own token: that one tool, through the kernel's proxy.
  assert.deepEqual(r.kernelModules.modules.intake.tools, { google_workspace: ["gmail_label"] });
});
