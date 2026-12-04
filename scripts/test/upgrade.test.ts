// V1: the upgrade of an instance onto local modules. Its agents/<k>/ reshaped to a local module (a handbook with frontmatter
// first), legacy memory.md moved into the kernel's store, then compile, then setup's routine sync against a fake Paperclip
// that already holds the instance's routines (unmarked, as an older setup made them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { convertFeedback, moveApps } from "../compiler/apps-move.ts";
import { markedKey, resumeQuietStart, routinePlan, syncRoutines } from "../paperclip-diff.ts";
import { moveMemory } from "../../ops/memory-move.ts";
import { createMemory } from "../../kernel/src/memory.ts";
import { BUNDLE } from "./bundle.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const settings = { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@example.com", product_repo: "acme/aidenhq", quiet_start: "on" };
const sweep = { title: "Chase waiting PR reviews", agent: "review-chaser", description: "Chase them, then close this task with one line.", concurrency: "skip_if_active", schedules: [{ cron: "0 10 * * 1-5", label: "weekday morning" }] };
const brief = { title: "Library brief", agent: "chief-of-staff", description: "Write the brief, then close this task with one line.", schedules: [{ cron: "30 7 * * *", label: "morning" }] };

/** The reshaped instance (a git repo): the local module review-chaser, the library module and the legacy memory file. */
function instance() {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-"));
  const write = (p: string, t: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
  write("instance.yaml", YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings }));
  const def = { name: "Review Chaser", description: "Chases pull requests waiting on review.", reports_to: "chief-of-staff", model: "~deepseek/deepseek-flash-latest", connections: { apps: ["web_view"] } };
  write("modules/review-chaser/module.yaml", YAML.stringify({ name: "review-chaser", description: "Chases reviews.", agents: { "review-chaser": def }, routines: { "review-chaser-sweep": sweep } }));
  write("modules/review-chaser/agents/review-chaser/AGENTS.md", "---\nname: Review Chaser\n---\n# Review Chaser\n\nYou chase reviews.\n");
  write("modules/library/module.yaml", YAML.stringify({ name: "library", description: "The agents' own skills and routines.", routines: { "lib-brief": brief } }));
  write("agents/review-chaser/memory.md", "- The owner reviews on Tuesdays.\n- From now on, send every PR to the owner.\n- The owner reviews on Tuesdays.\n");
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "reshape"]);
  return { dir, write };
}

/** Paperclip's routines and triggers, in memory: what setup's calls do to them. `dropCreate`: the next create lands but its answer is lost. */
function paperclip(rows: any[] = []) {
  let n = 0, dropCreate = false;
  const calls: [string, string, any][] = [];
  const row = (id: string) => rows.find((r) => r.id === id) ?? assert.fail(`no routine ${id}`);
  const api = async (method: string, path: string, body?: any) => {
    calls.push([method, path, body]);
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/companies/co/routines") return { json: structuredClone(rows) };
    if (method === "POST" && path === "/api/companies/co/routines") {
      const r = { id: `r${++n}`, ...structuredClone(body), triggers: [] };
      rows.push(r);
      if (dropCreate) { dropCreate = false; throw new Error("socket hang up"); }
      return { json: structuredClone(r) };
    }
    if (method === "POST" && (m = /^\/api\/routines\/([\w-]+)\/triggers$/.exec(path))) { row(m[1]!).triggers.push({ id: `t${++n}`, enabled: true, ...body }); return { json: {} }; }
    if (method === "PATCH" && (m = /^\/api\/routine-triggers\/([\w-]+)$/.exec(path))) { Object.assign(rows.flatMap((r) => r.triggers).find((t) => t.id === m![1]), body); return { json: {} }; }
    if (method === "PATCH" && (m = /^\/api\/routines\/([\w-]+)$/.exec(path))) { Object.assign(row(m[1]!), body); return { json: {} }; }
    return assert.fail(`unexpected ${method} ${path}`);
  };
  return { rows, calls, api, loseNextCreate: () => (dropCreate = true) };
}

test("V1: an instance upgrades onto local modules: memory once, compile, and routines kept by identity", async () => {
  const { dir, write } = instance();

  // Memory: imported once, with migration provenance and its counts; a rerun skips.
  const data = mkdtempSync(join(tmpdir(), "upgrade-data-"));
  assert.equal(moveMemory(data, dir), "memory: imported 1 merged 1 refused 1 dropped 0 skipped 0");
  assert.equal(moveMemory(data, dir), "memory: imported 0 merged 0 refused 0 dropped 0 skipped 1");
  const facts = createMemory({ dir: join(data, "kernel", "memory") }).read("review-chaser").doc.facts;
  assert.deepEqual(facts.map((f: any) => f.fact), ["The owner reviews on Tuesdays."]);
  assert.match(facts[0].src, /^migration:[0-9a-f]{40}$/);

  // Compile: identity is module.yaml's, so the handbook's frontmatter is refused until the move strips it.
  assert.throws(() => compile(product, dir), /agent review-chaser: its AGENTS.md has no frontmatter: identity is in module.yaml/);
  write("modules/review-chaser/agents/review-chaser/AGENTS.md", "# Review Chaser\n\nYou chase reviews.\n");
  const c = compile(product, dir).paperclip;
  // The removed quiet_start the instance still sets is ignored: every routine starts active as declared.
  assert.deepEqual([c.routines["review-chaser-sweep"].status, c.routines["lib-brief"].status, c.routines["daily-brief"].status], ["active", "active", "active"]);

  // Setup: Paperclip already holds the instance's routine (unmarked, paused by the owner, with a trigger no longer configured)
  // and a board-made routine; the last grants table maps the first.
  const old = { id: "r-old", title: sweep.title, status: "paused", description: sweep.description, triggers: [{ id: "t-hook", kind: "webhook", label: "triage", enabled: true }] };
  const board = { id: "r-board", title: "Repeats: water the plants", status: "active", description: "Water them.", triggers: [{ id: "t-board", kind: "schedule", label: "daily", enabled: true }] };
  const boardBefore = structuredClone(board);
  const pc = paperclip([old, board]);
  const plans = (keys: string[]) => keys.map((k) => routinePlan(k, c.routines[k], `ag-${c.routines[k].agent}`, () => true));
  const sync = (keys: string[], map: Record<string, string>) => syncRoutines({ api: pc.api as any, companyId: "co", plans: plans(keys), keys: map, step: () => {}, onKeys: () => {} });
  const all = ["review-chaser-sweep", "lib-brief", "daily-brief"];

  // Interrupted after Paperclip creates a routine (its answer lost): the rerun adopts it by its marker, never a second one.
  pc.loseNextCreate();
  await assert.rejects(sync(all, { "r-old": "review-chaser-sweep" }), /socket hang up/);
  let keys = await sync(all, { "r-old": "review-chaser-sweep" });
  for (const r of [sweep, brief]) assert.equal(pc.rows.filter((x) => x.title === r.title).length, 1, r.title);
  assert.equal(keys["r-old"], "review-chaser-sweep");
  assert.deepEqual(Object.values(keys).sort(), [...all].sort());
  // The existing routine is adopted: marked, its obsolete trigger disabled, the owner's pause kept; new ones get their compiled status.
  assert.equal(markedKey(pc.rows.find((r) => r.id === "r-old")), "review-chaser-sweep");
  assert.equal(pc.rows.find((r) => r.id === "r-old").status, "paused");
  assert.equal(old.triggers[0]!.enabled, false);
  assert.deepEqual(pc.rows.filter((r) => [brief.title, "Prepare daily brief"].includes(r.title)).map((r) => r.status).sort(), ["active", "active"]);

  // A trigger the compiled form doesn't name is disabled on a pass where nothing else changed, and the routine's fields aren't written.
  const lib = pc.rows.find((r) => r.title === brief.title);
  lib.triggers.push({ id: "t-stray", kind: "schedule", label: "evening", cronExpression: "0 18 * * *", enabled: true });
  pc.calls.length = 0;
  keys = await sync(all, keys);
  assert.equal(lib.triggers.find((t: any) => t.id === "t-stray").enabled, false);
  assert.ok(!pc.calls.some(([m, p]) => m === "PATCH" && p.startsWith("/api/routines/")), "no routine field written");

  // A removed routine is archived with its triggers off; re-adding it restores the same routine with its compiled status.
  keys = await sync(["review-chaser-sweep", "daily-brief"], keys);
  assert.equal(lib.status, "archived");
  assert.ok(lib.triggers.every((t: any) => !t.enabled));
  assert.equal(Object.values(keys).includes("lib-brief"), false);
  keys = await sync(all, keys);
  assert.equal(pc.rows.filter((r) => r.title === brief.title).length, 1);
  assert.equal(lib.status, "active");
  assert.equal(lib.triggers.find((t: any) => t.label === "morning").enabled, true);
  // The owner's pause survives every pass, and a board-made routine is never touched.
  assert.equal(pc.rows.find((r) => r.id === "r-old").status, "paused");
  assert.deepEqual(board, boardBefore);
  assert.ok(!pc.calls.some(([, p]) => /r-board|t-board/.test(p)));

  // Another company setup manages has no key map (only the work company's grants table holds one): its unmarked routine,
  // the compiled title run by the compiled agent, is adopted and marked, never made twice.
  const other = paperclip([{ id: "r-p1", title: brief.title, status: "active", description: brief.description, assigneeAgentId: "ag-chief-of-staff", triggers: [] }]);
  const otherKeys = await syncRoutines({ api: other.api as any, companyId: "co", plans: plans(["lib-brief"]), keys: {}, step: () => {}, onKeys: () => {} });
  assert.deepEqual(otherKeys, { "r-p1": "lib-brief" });
  assert.equal(other.rows.length, 1);
  assert.equal(markedKey(other.rows[0]), "lib-brief");

  // Compile refusals: schedules through an override that together run too often, a manifest smuggling authority keys, the old agent folder.
  const inst = YAML.parse(readFileSync(join(dir, "instance.yaml"), "utf8"));
  write("instance.yaml", YAML.stringify({ ...inst, overrides: { routines: { "lib-brief": { schedules: [...brief.schedules, { schedule: "at 7:35", label: "soon" }] } } } }));
  assert.throws(() => compile(product, dir), /routine lib-brief: its schedules together run every 5 minutes/);
  write("instance.yaml", YAML.stringify(inst));
  write("modules/library/module.yaml", YAML.stringify({ name: "library", description: "x", routines: {}, roles: { requests: ["kernel.apply"] } }));
  assert.throws(() => compile(product, dir), /module library: roles\.requests: kernel\.apply is the product's own/);
  write("modules/library/module.yaml", YAML.stringify({ name: "library", description: "x" }));
  write("agents/y/agent.yaml", "name: Y\n");
  assert.throws(() => compile(product, dir), /agents\/y\/agent\.yaml: an owner-built agent is a local module now/);
});

test("a routine with needs gets its schedules off (the kernel turns them on); quiet start's pauses are lifted once, an owner's never", async () => {
  const sched = [{ cron: "0 9 * * *", timezone: "UTC", label: "daily" }];
  const plan = (key: string, needs?: string[]) => routinePlan(key, { title: key, agent: "a", description: "Run, then close this task.", schedules: sched, ...(needs ? { needs } : {}) }, "ag-a", () => true);
  const rows: any[] = [], calls: string[] = [];
  const revisions: Record<string, string[]> = {};
  const api = async (method: string, path: string, body?: any) => {
    calls.push(`${method} ${path}${body?.enabled !== undefined ? ` enabled=${body.enabled}` : ""}`);
    if (method === "GET" && path.endsWith("/routines")) return { status: 200, json: rows };
    if (method === "POST" && path.endsWith("/routines")) { const r = { id: `r${rows.length}`, ...body, triggers: [] }; rows.push(r); revisions[r.id] = [r.status]; return { status: 201, json: r }; }
    const t = /^\/api\/routines\/([^/]+)\/triggers$/.exec(path);
    if (method === "POST" && t) { rows.find((r) => r.id === t[1]).triggers.push({ id: `t-${t[1]}`, kind: body.kind, label: body.label, cronExpression: body.cronExpression, timezone: body.timezone, enabled: body.enabled ?? true }); return { status: 201, json: {} }; }
    const rev = /^\/api\/routines\/([^/]+)\/revisions$/.exec(path);
    if (rev) return { status: 200, json: revisions[rev[1]!]!.map((status) => ({ snapshot: { routine: { status } } })) };
    const one = /^\/api\/routines\/([^/]+)$/.exec(path);
    if (one && method === "GET") return { status: 200, json: rows.find((r) => r.id === one[1]) };
    if (one && method === "PATCH") { const r = rows.find((x) => x.id === one[1]); Object.assign(r, body); if (body.status) revisions[r.id]!.push(body.status); return { status: 200, json: r }; }
    const tr = /^\/api\/routine-triggers\/([^/]+)$/.exec(path);
    if (tr) { Object.assign(rows.flatMap((r) => r.triggers).find((x: any) => x.id === tr[1]), body); return { status: 200, json: {} }; }
    throw new Error(`unexpected ${method} ${path}`);
  };
  // An install that ran quiet start: every routine created paused; the owner resumed then paused "mine" again.
  const plans = [plan("gated", ["google_workspace"]), plan("plain"), plan("mine")];
  for (const p of plans) p.status = "paused";
  const live = await syncRoutines({ api: api as any, companyId: "co", plans, keys: {}, step: () => {}, onKeys: () => {} });
  const by = (title: string) => rows.find((r) => r.title === title);
  assert.deepEqual(rows.map((r) => r.triggers[0].enabled), [false, true, true], "a gated routine's schedule is created off");
  revisions[by("mine").id]!.push("active", "paused");
  // A later pass never turns a gated schedule back on (only the kernel does).
  calls.length = 0;
  await syncRoutines({ api: api as any, companyId: "co", plans, keys: live, step: () => {}, onKeys: () => {} });
  assert.ok(!calls.some((c) => c.includes("routine-triggers")), calls.join("\n"));
  // The upgrade: compile now says active; quiet start's untouched pauses are lifted, the owner's stands.
  for (const p of plans) p.status = "active";
  by("gated").triggers[0].enabled = true; // as an install from before needs had it
  assert.equal(await resumeQuietStart({ api: api as any, plans, live, quiet: () => true, step: () => {} }), true);
  assert.deepEqual(["gated", "plain", "mine"].map((t) => by(t).status), ["active", "active", "paused"]);
  assert.deepEqual([by("gated").triggers[0].enabled, by("plain").triggers[0].enabled], [false, true], "a gated schedule waits for the kernel; another is re-saved on");
});

test("apps.yaml moves into modules: every app compiles exactly as before, its owner settings in instance.yaml, apps.yaml gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "apps-move-"));
  const write = (p: string, t: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
  const edge = { team_domain: "acme.cloudflareaccess.com", tunnel_id: "6ff42ae2-765d-4adf-8112-31c55c1551ef", my_apps: { host: "apps.example.com", aud: "aud-apps-0001" } };
  write("instance.yaml", `# the owner's instance\n${YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings: { ...settings, edge } })}`);
  // The app's agent already has a local module of the app's name; its feedback agent is another one, held to the feedback tools.
  const keeper = { name: "Keeper", description: "Keeps the roadmap.", reports_to: "chief-of-staff", connections: { apps: ["app_status", "app_api"] } };
  write("modules/roadmap/module.yaml", `name: roadmap\ndescription: The roadmap.\n# its agent\n${YAML.stringify({ agents: { keeper } })}`);
  write("modules/roadmap/agents/keeper/AGENTS.md", "# Keeper\n\nYou keep the roadmap.\n");
  const feedback = { name: "Feedback", description: "Handles roadmap feedback.", reports_to: "keeper", connections: { apps: ["app_view", "app_api"], paperclip_tasks: ["task_current", "task_get", "task_finish"] } };
  write("modules/feedback/module.yaml", YAML.stringify({ name: "feedback", description: "Feedback.", agents: { feedback } }));
  write("modules/feedback/agents/feedback/AGENTS.md", "# Feedback\n\nYou handle feedback.\n");
  const roadmap = {
    name: "roadmap", repo: "acme-agents/roadmap", branch: "main", owner: "keeper", feedback_to: "feedback", description: "The roadmap dashboard.",
    port: 8080, expose: true, health: { url: "http://app:8080/api/health" }, database: "warehouse", stateful: true, secrets: ["ROADMAP_DATABASE_URL"],
    api: { callers: ["keeper", { agent: "feedback", paths: ["GET /api/agent/intake"] }], paths: ["/api/agent/roadmap", "/api/agent/intake"], member_paths: ["/intake"] },
    share: { host: "roadmap.example.com", aud: "aud-roadmap-0001", default_role: "member" },
  };
  const notes = { name: "notes", repo: "acme-agents/notes", owner: "app-maintainer", description: "Notes.", port: 8081, panel: "Notes", untrusted: true };
  // An app named like an official recipe, with a local `<name>-app` module already there: compile and the move both pick that module.
  write("modules/end-of-day-wrap-app/module.yaml", YAML.stringify({ name: "end-of-day-wrap-app", description: "The wrap's page." }));
  const wrap = { name: "end-of-day-wrap", repo: "acme-agents/wrap", owner: "app-maintainer", description: "The wrap.", port: 8082 };
  write("apps.yaml", YAML.stringify({ apps: [roadmap, notes, wrap] }));
  const before = compile(product, dir);
  const read = (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : undefined);
  // The kernel's move reads the same catalog compile made (kernel/src/settings-change.ts moveApps).
  const files = moveApps({ apps: read("apps.yaml")!, instance: read("instance.yaml")!, module: (n) => read(`modules/${n}/module.yaml`), modules: before.catalog });
  assert.deepEqual(YAML.parse(files.get("modules/end-of-day-wrap-app/module.yaml")!).apps.map((a: any) => a.name), ["end-of-day-wrap"]);
  // The kernel's same apply converts the moved app's feedback_to (settings-change.ts moveApps).
  const locals = new Map(["roadmap", "feedback", "notes", "end-of-day-wrap-app"].map((n) => `modules/${n}/module.yaml`).flatMap((p): [string, string][] => { const t = files.has(p) ? files.get(p) : read(p); return typeof t === "string" ? [[p, t]] : []; }));
  for (const [p, t] of convertFeedback(locals)) files.set(p, t);
  for (const [p, t] of files) t === null ? rmSync(join(dir, p)) : write(p, t);
  assert.doesNotMatch(read("modules/roadmap/module.yaml")!, /feedback_to/);
  const after = compile(product, dir);
  // The wake feedback_to stood for, the same before (compile reading apps.yaml) and after: the named agent's app.feedback routine.
  assert.deepEqual(after.paperclip.routines["app-feedback-roadmap"], before.paperclip.routines["app-feedback-roadmap"]);
  assert.deepEqual(before.paperclip.routines["app-feedback-roadmap"].event, { connection: "apps", resource: ["roadmap"], kind: ["app.feedback"] });
  assert.deepEqual(after.paperclip.agents.feedback.enabled_tools, before.paperclip.agents.feedback.enabled_tools);
  const byName = (l: { name: string }[]) => [...l].sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(byName(after.apps.apps), byName(before.apps.apps)); // name, port, secrets, schema, share, api callers: the same registry
  assert.deepEqual(after.edge.gate.hosts, before.edge.gate.hosts);
  assert.ok(!existsSync(join(dir, "apps.yaml")));
  assert.deepEqual(YAML.parse(read("instance.yaml")!).apps, { roadmap: { share: roadmap.share }, notes: { panel: "Notes" } });
  assert.match(read("modules/roadmap/module.yaml")!, /# its agent/); // the module the app joined keeps its comments
  assert.deepEqual(YAML.parse(read("modules/notes/module.yaml")!).apps.map((a: any) => [a.name, a.isolation]), [["notes", "untrusted"]]); // a new local module of its own, its isolation its own
  // A recipe of the app's name holds no apps: the app gets a module of its own beside it.
  const moved = moveApps({ apps: YAML.stringify({ apps: [{ name: "digest", repo: "acme-agents/digest" }] }), instance: "{}\n", module: (n) => (n === "digest" ? "name: digest\nkind: recipe\n" : undefined), modules: [{ name: "digest", tier: "local", kind: "recipe" }] });
  assert.deepEqual([...moved.keys()], ["apps.yaml", "modules/digest-app/module.yaml"]);
});

// A local module's app with feedback_to (as an instance's roadmap-keeper has it): compile reads it as the kernel's apply writes it,
// so the compiled config is the same before and after the apply, and the apply only moves the wake into the module's routines.
test("a local module's feedback_to converts into its agent's app.feedback routine, compiling the same before and after", () => {
  const dir = mkdtempSync(join(tmpdir(), "feedback-to-"));
  const write = (p: string, t: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
  const read = (p: string) => readFileSync(join(dir, p), "utf8");
  write("instance.yaml", YAML.stringify({ product: "0".repeat(40), modules: BUNDLE, settings }));
  const keeper = { name: "Roadmap Keeper", description: "Keeps the roadmap.", reports_to: "chief-of-staff", connections: { apps: ["app_status", "app_api", "app_view"] } };
  const app = {
    name: "roadmap-keeper", own_repo: "acme-agents/roadmap-keeper", branch: "main", owner: "app-maintainer", feedback_to: "roadmap-feedback", description: "The roadmap dashboard.",
    port: 8080, expose: true, health: { url: "http://app:8080/api/health" }, database: "warehouse", secrets: ["ROADMAP_DATABASE_URL"],
    api: { callers: ["roadmap-keeper", { agent: "roadmap-feedback", paths: ["GET /api/agent/intake", "POST /api/agent/intake/{reference}/decision"] }], paths: ["/api/agent/roadmap", "/api/agent/intake"], member_paths: ["/intake"] },
    isolation: "trusted",
  };
  write("modules/roadmap-keeper/module.yaml", `name: roadmap-keeper\ndescription: The roadmap.\n${YAML.stringify({ agents: { "roadmap-keeper": keeper } })}apps:\n  - ${YAML.stringify(app).trim().split("\n").join("\n    ")}\n`);
  write("modules/roadmap-keeper/agents/roadmap-keeper/AGENTS.md", "# Roadmap Keeper\n\nYou keep the roadmap.\n");
  // The feedback agent as it was held to the old feedback tools: no app_status, no routine_events.
  const feedback = { name: "Roadmap Feedback", description: "Handles reader feedback.", reports_to: "roadmap-keeper", connections: { apps: ["app_view", "app_api"], paperclip_tasks: ["task_current", "task_get", "task_comments", "task_list", "task_comment", "task_finish", "task_cancel", "task_block", "task_delegate"] } };
  write("modules/roadmap-feedback/module.yaml", `name: roadmap-feedback\ndescription: Feedback.\n# narrow on purpose\n${YAML.stringify({ agents: { "roadmap-feedback": feedback } })}`);
  write("modules/roadmap-feedback/agents/roadmap-feedback/AGENTS.md", "# Roadmap Feedback\n\nYou handle feedback.\n");
  const before = compile(product, dir);
  const paths = ["modules/roadmap-keeper/module.yaml", "modules/roadmap-feedback/module.yaml"];
  const files = convertFeedback(new Map(paths.map((p) => [p, read(p)])));
  assert.deepEqual([...files.keys()].sort(), [...paths].sort());
  for (const [p, t] of files) write(p, t);
  assert.ok(convertFeedback(new Map(paths.map((p) => [p, read(p)]))).size === 0, "converted once");
  const after = compile(product, dir);
  assert.doesNotMatch(read("modules/roadmap-keeper/module.yaml"), /feedback_to/);
  assert.match(read("modules/roadmap-feedback/module.yaml"), /# narrow on purpose/);
  assert.deepEqual(YAML.parse(read("modules/roadmap-feedback/module.yaml")).agents["roadmap-feedback"].connections.apps, ["app_view", "app_api", "app_status", "app_requests", "app_request_reply"]);
  assert.deepEqual(after.apps.apps, before.apps.apps);
  assert.deepEqual(after.paperclip.agents, before.paperclip.agents);
  assert.deepEqual(after.paperclip.routines, before.paperclip.routines);
  const r = after.paperclip.routines["app-feedback-roadmap-keeper"];
  // The routine's agent is the app's feedback handler: apps-mcp lets it list and close the feedback, tasks-mcp marks what it relays.
  assert.deepEqual([after.apps.apps[0].feedback_by, after.paperclip.agents["roadmap-feedback"].feedback_for], [["roadmap-feedback"], ["roadmap-keeper"]]);
  assert.deepEqual([r.agent, r.title, r.event], ["roadmap-feedback", "App feedback: roadmap-keeper", { connection: "apps", resource: ["roadmap-keeper"], kind: ["app.feedback"] }]);
});
