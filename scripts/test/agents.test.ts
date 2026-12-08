// The Architect and the crew's grants; the role, triage and digest templates compile as local modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { compile, writeTools } from "../modules.ts";
import { BUNDLE } from "./bundle.ts";
import { product, owner, withAgents, writesOf } from "./local-agents.ts";

test("the role template compiles as a local agent: its designed grants, its routine, tier local", () => {
  const r = compile(product, withAgents({ "review-chaser": {} }, ["github", "slack"]));
  const a = r.paperclip.agents["review-chaser"];
  assert.equal(a.module, "review-chaser");
  assert.equal(a.tier, "local");
  assert.equal(a.reports_to, "chief-of-staff");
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
  }
});

test("the app template compiles as a local module: its app from its own repository, its owning agent with a chat lane and a routine", () => {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings: owner }));
  cpSync(join(product, "modules/agent-builder/templates/app"), join(dir, "modules", "app-template"), { recursive: true });
  const r = compile(product, dir);
  const app = r.apps.apps.find((a) => a.name === "app-template");
  assert.deepEqual([app.repo, app.branch, app.module, app.owner], ["acme-agents/app-template", "main", undefined, "app-agent"]);
  assert.ok(r.paperclip.agents["app-agent"].chat, "the owning agent answers in the fast lane");
  assert.equal(r.paperclip.routines["app-agent-daily"].agent, "app-agent");
});

test("the Architect: high effort, only its own role, no fleet tools, reads every source; it changes the fleet only by delegating", () => {
  const a = compile(product, withAgents({}, ["slack", "github"])).paperclip.agents.architect;
  assert.deepEqual([a.model, a.reasoning_effort], [undefined, "high"]); // the provider's default model
  assert.deepEqual(a.roles, ["kernel.architect", "kernel.repo-checkout"]);
  assert.deepEqual(a.enabled_tools.owner_channel, ["notify"]);
  assert.deepEqual(a.enabled_tools.apps, ["app_list", "app_status", "app_logs", "app_view", "web_view", "warehouse_query", "app_build_update"]); // research reads, plus its hire's own build record: no deploys, and the request and role reads would refuse it anyway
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
    // Reads only, plus the owner's page, its own tasks, its own source cursors, Intake's own decisions and day 0 and the owner's own Gmail labels
    // (gmail_label: no system label, no new one, nobody else sees it): no tool a connection tags write that reaches anyone else.
    const own = ["notify", "source_ack", "gmail_label", "intake_decide", "intake_day0"];
    const writes = Object.entries(a.enabled_tools).flatMap(([c, list]) => list.filter((t) => c !== "paperclip_tasks" && !own.includes(t) && writeTools(r.paperclip.mcp_servers[c]).includes(t)).map((t) => `${c}.${t}`));
    assert.deepEqual(writes, [], k);
  }
  // An Engineer has what it grants itself (commenting on its own task, attaching its own task's file, reading its own
  // approval cards, finishing it, handing back its part of an owner's task for their reply (the ending task_finish
  // refuses there), recording its wait), ship_configure alone of ship's tools (a ship task's generate
  // command, which it proposes) and the tasks module's reads.
  assert.deepEqual(r.paperclip.agents.engineer.enabled_tools, { apps: ["app_list", "app_status", "app_view", "app_check", "web_view"], github: ["github_whoami", "github_project_read", "github_issue_read", "github_search_issues", "github_issue_comment", "github_job_log", "github_pr_files", "github_product_issue_status", "github_pr_threads", "github_pr_thread_reply", "github_pr_thread_resolve"], code_review: ["code_review_findings", "code_review_resolve", "code_review_combos"], ship: ["ship_configure"], paperclip_tasks: ["task_file_upload", "task_finish", "task_handoff", "task_wait", "task_approvals", "task_comment", "advisor_ask", "task_get", "task_search", "task_files", "task_file_read"] });
  assert.equal(r.paperclip.agents["review-chaser"].web_search, "disabled");
  assert.equal(r.paperclip.agents.assistant.web_search, undefined);
});

test("the Fleet Steward's grants: reads, its predecessors' writes and settling stuck tasks; no public GitHub write and no web", () => {
  // Roster merge 5.3 (Fleet Ops, Agent Coach, Librarian). It reads every agent's evidence (fleet-audit), so it must never
  // gain a write that reaches outside the fleet: product bugs go to the Maintainer. Inside the fleet it settles stuck work
  // (fleet-settle: task_route, and task_finish/task_cancel on any agent's task) and ends its own part of the owner's task
  // with task_handoff. An edit that widens this fails here.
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
  // security-watch: the Maintainer's security report comes back through here; the default bundle has the module on.
  assert.deepEqual(a.delegate_to, ["engineer", "app-maintainer", "app-owners", "architect", "maintainer", "chief-of-staff", "security-watch"]);
  assert.ok(r.paperclip.agents.maintainer.enabled_tools.github.includes("github_product_issue"), "the Maintainer files product bugs");
});

test("the security module's agents may hand a fix task to the Fleet Steward, and only to it", () => {
  // Security Watch and the Red Teamer file their fixes as tasks for the Fleet Steward, which routes them to the owner's
  // engineer. Without the list `delegateIds` falls back to their reports and the Engineers, so the task_create with
  // `assignee: fleet-steward` is refused and the task lands on the owner's board. `fleet-steward?` resolves only when the
  // module is on, so an instance running security without it still compiles with an empty list.
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  mkdirSync(join(dir, "agents"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "warehouse", "security"], settings: owner }));
  const r = compile(product, dir);
  for (const key of ["security-watch", "red-teamer"]) assert.deepEqual(r.paperclip.agents[key].delegate_to, ["fleet-steward"], key);
  // And the Steward may hand a Maintainer's security report back to Security Watch. `security-watch?` resolves only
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
  assert.deepEqual(reads({ ...crew, computer: true }), ["task_get", "task_search"]);
  assert.deepEqual(reads({ ...crew, profile: "check" }), [], "a check agent");
  assert.deepEqual(reads({ ...crew, profile: "engineer" }), ["task_get", "task_search"], "an Engineer");
});

test("the memory prompt follows the memory tools an agent holds, not its profile", () => {
  const agents = (tools) => {
    const dir = mkdtempSync(join(tmpdir(), "inst-"));
    writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings: owner, overrides: { agents: { engineer: { connections: { paperclip_tasks: tools } } } } }));
    return compile(product, dir).paperclip.agents;
  };
  // The Engineer is not crew: it reads its memory only because the override grants it memory_note.
  const granted = agents(["memory_note"]);
  assert.ok(granted.engineer.enabled_tools.paperclip_tasks.includes("memory_note"));
  assert.ok(granted.engineer.prompts.includes("memory.memory"), "an Engineer granted memory_note reads the memory prompt");
  assert.ok(granted["chief-of-staff"].prompts.includes("memory.memory"), "a crew agent with the default grants keeps it");
  const none = agents(["task_get"]);
  assert.ok(!none.engineer.prompts.includes("memory.memory"), "an agent holding none of the four memory tools reads no memory prompt");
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
  assert.deepEqual(intake, ["inbox-day0", "intake-judgment", "primer-digest"].filter((k) => r.paperclip.routines[k]));
  assert.ok(!intake.some((k) => /triage|inbox-scan/.test(k)));
  assert.deepEqual([r.paperclip.routines["intake-judgment"].live, r.paperclip.routines["intake-judgment"].event.connection], [true, "intake"]);
  const aria = r.paperclip.routines["calendar-replies"];
  assert.deepEqual([aria.live, aria.event], [true, { connection: "google_workspace", resource: "*", kind: ["calendar_reply"] }]);
  assert.deepEqual(r.points.intake.rules, [{ match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", module: "aria" }, { match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", module: "google" }]);
  // Intake's code clears the Gmail label with its own token: that one tool, through the kernel's proxy.
  assert.deepEqual(r.kernelModules.modules.intake.tools, { google_workspace: ["gmail_label"] });
});
