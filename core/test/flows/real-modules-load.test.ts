import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { coreTools } from "../../src/loop/index.ts";
import { AgentId, applies, PromptApplies } from "../../src/kinds/index.ts";
import { reactTarget } from "../../src/conversation/index.ts";
import { validateDecl } from "../../src/sources/index.ts";
import { seedFolders } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { linuxTest } from "../gates.ts";

// The product's real core/modules on a fresh database. A module's optional grant on a connection another module
// provides must not depend on which of them publishes first, so chief-of-staff loads on the very first start.
// The tests that read the boot of core/modules share one world (a fresh database on the first start, so a module's optional
// grant on a connection another module provides must not depend on which publishes first); the bundle's own boot is its own.

const real = new URL("../../modules/", import.meta.url).pathname;

let own: HostWorld | undefined;
afterEach(async () => {
  await own?.close();
  own = undefined;
});

test("the default bundle boots on its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-bundle-"));
  const parsed: unknown = JSON.parse(readFileSync(join(real, "defaults.json"), "utf8"));
  const bundle = typeof parsed === "object" && parsed !== null && "bundle" in parsed && Array.isArray(parsed.bundle) ? parsed.bundle.map(String) : [];
  for (const m of bundle) cpSync(join(real, m), join(dir, m), { recursive: true, filter: (p) => !p.includes("node_modules") });
  own = await hostWorld({ dirs: { official: dir } });
  const rows = await own.q("select name, state, why from core.modules where name = any($1) order by name", [bundle]);
  expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why ?? r.state)}`)).toEqual([]);
  expect(rows.length).toBe(bundle.length);
  // The Fleet Steward's `provides: [fleet_ops]` makes its agent the one settler.
  expect(await own.q("select key from core.agents where settler and enabled")).toEqual([{ key: "fleet-steward" }]);
  // The Steward's monitor runs reach upstream state: model-tools' default web grant must reach its seeded grants, and
  // github_official must seed only tools the core registered as reads. Assert the rows a boot leaves, so a seed that
  // ignores the default grant fails here rather than in a second derivation of the manifests.
  const steward = (await own.q("select id from core.agents where key = 'fleet-steward'"))[0]?.id;
  expect(steward).toBeDefined();
  const upstream = ["get_file_contents", "list_releases", "get_latest_release", "get_release_by_tag", "list_tags"];
  const granted = (await own.q("select connection || '.' || tool as t from core.grants where workspace_id = $1 and agent_id = $2", [own.ws, steward])).map((r) => String(r.t));
  expect(granted).toEqual(expect.arrayContaining(["web.search", "web.fetch", ...upstream.map((t) => `github_official.${t}`)]));
  const registered = (await own.q("select tool, access from core.tools where workspace_id = $1 and connection = 'github_official' and tool = any($2) order by tool", [own.ws, upstream])).map((r) => ({ tool: String(r.tool), access: String(r.access) }));
  expect(registered).toEqual([...upstream].sort().map((tool) => ({ tool, access: "read" })));
  const writes = await own.q(
    "select g.tool from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool where g.workspace_id = $1 and g.agent_id = $2 and g.connection = 'github_official' and t.access <> 'read'",
    [own.ws, steward],
  );
  expect(writes).toEqual([]);
}, 120_000);

const notLoaded = async (h: HostWorld, names: string[]) =>
  (await h.q("select name, state, why from core.modules where name = any($1)", [names])).filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why)}`);
const Decl = z.object({ ok: z.literal(true), value: z.object({ decl: z.unknown(), listen: z.boolean() }) });


// Every tool a handbook, a skill or a routine of the real core/modules names is one its agent is offered: a name the
// core never serves (a retired tool) or one the agent holds no grant for fails here, so a ported routine can't
// tell its agent to call a tool that does not exist.

// The retired tasks bridge's tools (modules/tasks `paperclip_tasks`): names a ported text may still carry.
const LEGACY = [
  "task_current", "task_team", "task_comments", "task_files", "task_file_read", "task_approvals", "fleet_costs", "fleet_catalog", "handbook_list",
  "handbook_read", "memory_read", "memory_rewrite", "routine_events", "self_change", "coach_record", "task_delegate", "task_route", "task_join",
  "task_schedule", "task_stale", "task_recurring", "task_merge", "task_update", "task_pass_on", "task_handoff", "task_file_upload", "task_finish",
  "task_wait", "task_block", "task_cancel", "task_relay_owner_words", "chat_open", "fleet_control", "notify_owner",
  "fleet_stale_followups", "fleet_followup_snooze",
];

// Names another module's port still owes, each with why: none is a task tool, and each line goes when its port lands.
const OWED: Record<string, string> = {
  "architect skill agent-builder.agent-definition: app_api": "the apps platform's agent tools are still being ported",
  "architect skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "engineer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  // A shared skill naming the review tools only Engineers hold.
  "app-maintainer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "app-maintainer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "app-maintainer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "architect skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "ui-reviewer skill engineering.write-code: app_api": "the apps platform's agent tools are still being ported",
  "ui-designer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "ui-designer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: code_review_findings": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: code_review_resolve": "only Engineers review code (legacy granted the same)",
  "ui-reviewer skill engineering.write-code: github_pr_threads": "only Engineers review code (legacy granted the same)",
  // A shared skill naming the PR lifecycle tools only Engineers hold (write-code's wrong-record hold).
  "app-maintainer skill engineering.write-code: pr_hold": "only an Engineer holds its own PR",
  "app-maintainer skill engineering.write-code: pr_state": "only an Engineer reads its own PR's state",
  "architect skill engineering.write-code: pr_hold": "only an Engineer holds its own PR",
  "ui-designer skill engineering.write-code: pr_hold": "only an Engineer holds its own PR",
  "ui-designer skill engineering.write-code: pr_state": "only an Engineer reads its own PR's state",
  "ui-reviewer skill engineering.write-code: pr_hold": "only an Engineer holds its own PR",
  "ui-reviewer skill engineering.write-code: pr_state": "only an Engineer reads its own PR's state",
  "architect skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "engineer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "ui-designer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  "ui-reviewer skill engineering.write-code: app_query": "the shared write-code skill names the App Maintainer's app_query; the apps platform grants it there",
  // The standards skill carries docs/conventions-core-*.md, which names core tools as code.
  "app-maintainer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "architect skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "engineer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "ui-designer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "ui-reviewer skill engineering.engineering-standards: record_decision": "the core conventions reference describes the tool for people changing core code, not an instruction to the agent",
  "app-maintainer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "architect skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "engineer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "ui-designer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  "ui-reviewer skill engineering.engineering-standards: ci_runners": "the core conventions reference names the setting for people changing core code, not an instruction to the agent",
  // The shared Google skills name every Gmail and Drive write; each agent holds the ones it is granted.
  "aria skill google.gmail-writes: gmail_archive": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_label": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_mark_read": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_restore_to_inbox": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_trash": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_untrash": "Aria sends and drafts only (legacy granted the same)",
  "aria skill google.gmail-writes: gmail_draft_delete": "Aria sends and drafts only; a single-draft delete is not granted",
  "assistant skill google.gmail-writes: gmail_label": "legacy never granted it to the Researcher",
  "assistant skill google.gmail-writes: gmail_draft_delete": "the shared skill names every Gmail write; a single-draft delete is not granted to the Researcher",
  "assistant skill google.docs-writes: drive_create_file": "legacy never granted it to the Researcher",
  "assistant routine inbox-zero.inbox-zero: routine_events": "paused until phase 4 serves the event routine reads",
  "fleet-steward skill fleet-steward.fleet-check: github_product_issue": "the Fleet Steward's port is in flight",
  "reviewer-manager handbook: code_review_dismiss": "dismissing a finding is the owner's on the board",
};

const skillText = (id: string): string => {
  const [module, name] = id.split(".");
  const dir = join(real, module ?? "", "skills", name ?? "");
  if (!existsSync(join(dir, "SKILL.md"))) return "";
  const refs = join(dir, "references");
  return [readFileSync(join(dir, "SKILL.md"), "utf8"), ...(existsSync(refs) ? readdirSync(refs).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(refs, f), "utf8")) : [])].join("\n");
};
// A model-facing name (`core__task_get`) names the same tool as the plain one.
const named = (text: string, vocabulary: Set<string>): string[] => {
  const plain = text.replace(/\b[a-z0-9_]+__(?=[a-z])/g, " ");
  return [...vocabulary].filter((n) => new RegExp(`(?<![A-Za-z0-9_.-])${n}(?![A-Za-z0-9_-])`).test(plain));
};

const PORTED = ["channel-push", "channel-telegram", "clickhouse", "github", "glean", "google", "grafana", "hubspot", "jira", "lightdash", "linear", "microsoft", "notion", "primer", "slack", "telegram", "whatsapp"];
const tags = (m: string) => {
  const y: unknown = Bun.YAML.parse(readFileSync(join(real, m, "manifest.yaml"), "utf8"));
  const conns = typeof y === "object" && y !== null && "connections" in y && typeof y.connections === "object" && y.connections ? Object.entries(y.connections) : [];
  return conns.flatMap(([c, def]) => {
    const t = typeof def === "object" && def !== null && "tools" in def && typeof def.tools === "object" && def.tools ? def.tools : {};
    // A `named` tool is a read tool listed once (M35).
    const list = (k: string): unknown[] => {
      const v: unknown = Reflect.get(t, k);
      return Array.isArray(v) ? v : [];
    };
    const reads = [...new Set([...list("read"), ...list("named")])];
    return [...reads.map((tool) => `${c}.${String(tool)}:read`), ...(["write", "destructive"] as const).flatMap((a) => list(a).map((tool) => `${c}.${String(tool)}:${a}`))];
  });
};

// Slack with the kit module template: a local module, or with `third` a third party's.
async function postWorld(third: boolean): Promise<HostWorld> {
  const official = mkdtempSync(join(tmpdir(), "ahq-post-"));
  for (const m of ["slack", "board"]) cpSync(join(real, m), join(official, m), { recursive: true, filter: (p) => !p.includes("node_modules") });
  const kit = join(mkdtempSync(join(tmpdir(), "ahq-post-kit-")), "kit");
  cpSync(join(real, "library-hub/kits/feature"), kit, { recursive: true });
  return hostWorld({ dirs: { official, ...(third ? { thirdParty: [kit] } : { local: dirname(kit) }) } });
}
const postHolders = async (h: HostWorld) => (await h.q("select a.key from core.grants g join core.agents a on a.id = g.agent_id where g.connection = 'slack_live' and g.tool = 'post' order by 1")).map((r) => String(r.key));

test("every official and local agent holds slack_live.post by default, and no agent holds a leg of it", async () => {
  own = await postWorld(false);
  expect((await own.q("select name, state from core.modules where name in ('slack', 'kit') order by name")).map((r) => `${String(r.name)}:${String(r.state)}`)).toEqual(["kit:loaded", "slack:loaded"]);
  const agents = (await own.q("select key from core.agents where module is not null order by 1")).map((r) => String(r.key));
  expect(agents).toContain("kit-bot");
  expect(await postHolders(own)).toEqual(agents);
  expect(await own.q("select 1 from core.grants where (connection, tool) in (('slack_bot', 'slack_post'), ('slack_user', 'post'))")).toEqual([]);
  // The retired direct sends are gone from the install.
  expect(await own.q("select tool from core.tools where connection = 'slack' and tool in ('slack_send_message', 'slack_schedule_message')")).toEqual([]);
}, 120_000);

// Third-party module code runs only in the Linux sandbox.
linuxTest("a third-party module's agent gets no slack_live.post by default, and a save of it is above its ceiling", async () => {
  own = await postWorld(true);
  expect((await own.q("select name, tier, state from core.modules where name = 'kit'"))[0]).toMatchObject({ tier: "third-party", state: "loaded" });
  const agent = AgentId.parse((await own.q("select id from core.agents where key = 'kit-bot'"))[0]?.id);
  expect(await postHolders(own)).not.toContain("kit-bot");
  const subject = { kind: "grant" as const, agent, connection: "slack_live" };
  expect(await own.core.settings.ownerSave(own.ws, own.ownerId, [{ subject, value: ["post"], base: 0 }], "board")).toMatchObject({ code: "above_ceiling" });
}, 120_000);

// The tests that only read what the boot left share one world.
describe("on the real modules' boot", () => {
  let shared_: HostWorld | undefined;
  const shared = (): HostWorld => {
    if (!shared_) throw new Error("no world");
    return shared_;
  };
  beforeAll(async () => {
    shared_ = await hostWorld({ dirs: { official: real } });
  }, 120_000);
  afterAll(async () => {
    await shared_?.close();
  });


  test("every module in core/modules loads in a full registry boot", async () => {
    // A module whose peer is not ported yet (apps-platform, ship) holds its grant optional (`apps?`), so it loads without it.
    const h = shared();
    const folders = readdirSync(real, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    // The kernel's own rows (connections, models) have no folder.
    const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [folders]);
    const notLoaded = rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why ?? r.state)}`);
    expect(notLoaded).toEqual([]);
    expect(rows.map((r) => String(r.name)).sort()).toEqual(folders);
    // A new app is seeded from the apps platform's starter, then the ci template; with ci off, the starter alone.
    const loaded = [...h.host.registry.modules.values()];
    const dirOf = (name: string) => h.host.registry.modules.get(name)?.dir ?? "";
    expect(seedFolders(loaded)).toEqual([join(dirOf("apps-platform"), "starter"), join(dirOf("ci"), "template")]);
    expect(seedFolders(loaded.filter((m) => m.name !== "ci"))).toEqual([join(dirOf("apps-platform"), "starter")]);
    // The owner's channel order while the `channels` setting is unsaved, as the channel modules declare it.
    expect(h.host.registry.channels().map((c) => c.module)).toEqual(["slack", "channel-telegram", "channel-push", "whatsapp"]);
    // The 4-hourly check-ins are gone: unarmed work is reported by code, once.
    expect(await h.q("select 1 from core.schedules where key like '%-check-in%'")).toEqual([]);
    // Only a required need holds a routine: owner-triage's `slack?` is never waited on, the slack module loaded or not.
    expect((await h.q("select needs from core.schedules where key = 'fleet-steward.owner-triage'"))[0]?.needs).toEqual([]);
    // chief-of-staff's optional grants on google's tools hold on the first start, and the meetings agent carries the tasks skill.
    expect((await h.q("select skills from core.agents where key = 'meetings'"))[0]?.skills).toContain("tasks.owner-triage");
  }, 120_000);

  test("the secret-links prompt reaches an agent that can comment, and no other", async () => {
    const h = shared();
    const row = (await h.q("select text, applies from core.module_prompts where module = 'tasks' and id = 'secret-links'"))[0];
    expect(String(row?.text)).toContain("[secret masked]");
    const rule = PromptApplies.parse(row?.applies);
    const view = (tools: string[]) => ({ tools: new Set(tools), modules: ["tasks"], fields: {} });
    expect(applies(rule, view(["core.task_comment"]))).toBe(true);
    expect(applies(rule, view(["slack_live.post"]))).toBe(true);
    expect(applies(rule, view(["core.task_get"]))).toBe(false);
  }, 120_000);

  test("the product-bug prompt reaches an agent that can file or link a product issue, and no other", async () => {
    const h = shared();
    const row = (await h.q("select text, applies from core.module_prompts where module = 'github' and id = 'product-bugs'"))[0];
    expect(String(row?.text)).toContain("core__task_search");
    const rule = PromptApplies.parse(row?.applies);
    const view = (tools: string[]) => ({ tools: new Set(tools), modules: ["github"], fields: {} });
    expect(applies(rule, view(["github.github_product_issue"]))).toBe(true);
    expect(applies(rule, view(["github_report_link.github_issue_link"]))).toBe(true);
    expect(applies(rule, view(["github.github_issue_read"]))).toBe(false);
  }, 120_000);

  // Each source module's worker answers the `decl` op with a declaration the kernel accepts, and a first cursor as the runner asks for it
  // (scopes read the module's settings, which this host leaves unset; Graph's first cursor takes the kernel's clock in `now`).
  test("each source module declares its source from its worker", async () => {
    const h = shared();
    expect(await notLoaded(h, ["linear", "notion", "jira", "hubspot", "google", "microsoft", "primer"])).toEqual([]);
    for (const [module, source, listen] of [["linear", "linear", false], ["notion", "notion", false], ["jira", "jira", false], ["hubspot", "hubspot", false], ["google", "gmail", false], ["google", "docs", false], ["microsoft", "microsoft", false], ["primer", "primer", true]] as const) {
      const answer = Decl.parse(await h.host.workers.invoke(module, `source:${source}.decl`, {}, 10_000));
      expect(validateDecl(answer.value.decl).name).toBe(source);
      expect(answer.value.listen).toBe(listen);
    }
    for (const name of ["linear", "notion", "jira", "hubspot"]) {
      const start = await h.host.workers.invoke(name, `source:${name}.start`, { account: "acct", scope: "x", since: "now" }, 10_000);
      expect(start).toMatchObject({ ok: true, value: { kind: name === "notion" ? "token" : "time" } });
    }
    const at = new Date("2030-06-01T00:00:00Z").toISOString();
    const start = await h.host.workers.invoke("microsoft", "source:microsoft.start", { account: "acct", scope: "mail:inbox", since: "now", now: at }, 10_000);
    expect(start).toMatchObject({ ok: true, value: { kind: "token", token: expect.stringContaining(encodeURIComponent(at)) } });
  }, 120_000);

  test("the Gmail source declares a summon with no reaction but its own reply, so mail to an agent's address opens a task", () => {
    const sources = shared().host.registry.modules.get("google")?.manifest.sources;
    expect(sources?.gmail?.summon).toEqual({ reply: "gmail_summon_reply" });
    expect(sources?.docs?.summon).toBeUndefined();
  });

  // A summons in each chat source is answered where it was made: its reply tool is a destructive send that signs the text the
  // kernel gives it, so the reviewer reads it and the task's own grant (signed tools only) lets any summoned agent make it.
  test("Slack, Telegram and WhatsApp each name a signed, reviewed reply for their summons", async () => {
    const h = shared();
    expect(await notLoaded(h, ["slack", "telegram", "whatsapp"])).toEqual([]);
    // The reply each source's summons takes by default and per entry point (the kernel resolves an entry against these keys).
    const cases = [
      ["slack", "slack", "slack_user.summon_reply", { "slack:bot": "slack_bot.summon_reply", "slack:app:*": "slack_app.summon_reply" }],
      ["telegram", "telegram", "telegram_account.telegram_summon_reply", {}],
      ["whatsapp", "whatsapp", "whatsapp_account.whatsapp_summon_reply", {}],
    ] as const;
    for (const [module, source, reply, byEntry] of cases) {
      const s = h.host.registry.modules.get(module)?.manifest.sources?.[source];
      const resolved = (r: string) => {
        const to = reactTarget(s?.connection ?? "", r);
        return `${to.connection}.${to.tool}`;
      };
      expect([resolved(s?.summon?.reply ?? ""), Object.fromEntries(Object.entries(s?.summon?.reply_by_entry ?? {}).map(([k, r]) => [k, resolved(r)]))]).toEqual([reply, byEntry]);
      for (const r of [reply, ...Object.values(byEntry)]) {
        const to = reactTarget(s?.connection ?? "", r);
        const row = (await h.q("select access, signs from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [h.ws, to.connection, to.tool]))[0];
        expect(row).toEqual({ access: "destructive", signs: "text" });
      }
    }
  }, 120_000);

  test("every tool a skill, handbook or routine names is offered to that agent", async () => {
    const w = shared();
    const Row = z.object({ connection: z.string(), tool: z.string() });
    const tools = (await w.q("select distinct connection, tool from core.tools where workspace_id = $1", [w.ws])).map((r) => Row.parse(r));
    const always = (settler: boolean) => coreTools().filter((t) => !t.granted || (settler && t.settler)).map((t) => `core.${t.view.tool}`);
    const vocabulary = new Set([...tools.map((t) => t.tool), ...always(true).map((t) => t.slice(5)), ...LEGACY].filter((n) => n.includes("_")));
    const agents = z
      .array(z.object({ id: z.string(), key: z.string(), handbook: z.string(), skills: z.array(z.string()), settler: z.boolean() }))
      .parse(await w.q("select id, key, handbook, skills, settler from core.agents where workspace_id = $1 order by key", [w.ws]));
    const missing: string[] = [];
    for (const a of agents) {
      const granted = (await w.q("select connection, tool from core.grants where workspace_id = $1 and agent_id = $2", [w.ws, a.id])).map((r) => Row.parse(r));
      const offered = new Set([...granted.map((g) => `${g.connection}.${g.tool}`), ...always(a.settler)]);
      const has = (n: string, within: Set<string>) => [...within].some((o) => o.endsWith(`.${n}`));
      const check = (where: string, text: string, within: Set<string>) => {
        for (const n of named(text, vocabulary)) if (!has(n, within)) missing.push(`${a.key} ${where}: ${n}`);
      };
      check("handbook", a.handbook, offered);
      for (const s of a.skills) check(`skill ${s}`, skillText(s), offered);
      const routines = z
        .array(z.object({ key: z.string().nullable(), task_template: z.object({ title: z.string(), body: z.string().optional(), tools: z.array(z.string()).optional() }).loose() }))
        .parse(await w.q("select key, task_template from core.schedules where workspace_id = $1 and agent_id = $2", [w.ws, a.id]));
      for (const r of routines) {
        // A scoped routine run is offered what its scope names (plus its outcome tools), whatever the agent holds.
        const scope = r.task_template.tools ? new Set([...r.task_template.tools, "core.report", "core.task_close"]) : offered;
        check(`routine ${r.key ?? r.task_template.title}`, `${r.task_template.title}\n${r.task_template.body ?? ""}`, scope);
      }
    }
    expect(missing.filter((m) => !OWED[m]).sort()).toEqual([]);
    // An owed name that is offered now leaves the list, so the list never goes stale.
    expect(Object.keys(OWED).filter((k) => !missing.includes(k))).toEqual([]);
  }, 120_000);

  test("every ported connection module loads and publishes its tools and connections", async () => {
    const h = shared();
    const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [PORTED]);
    expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why)}`)).toEqual([]);
    expect(rows.map((r) => String(r.name))).toEqual(PORTED);
    // Every agent's named grants on a ported connection name tools that connection holds (a tool that moved moves its grants).
    const declared = PORTED.flatMap(tags);
    const held = new Set(declared.map((t) => t.split(":")[0]));
    const conns = new Set(declared.map((t) => t.split(".")[0]));
    const stale = readdirSync(real).flatMap((m) => {
      const file = join(real, m, "manifest.yaml");
      if (!existsSync(file)) return [];
      const y = z.object({ agents: z.record(z.string(), z.object({ connections: z.record(z.string(), z.unknown()).optional() }).loose()).optional() }).loose().parse(Bun.YAML.parse(readFileSync(file, "utf8")));
      return Object.values(y.agents ?? {}).flatMap((a) =>
        Object.entries(a.connections ?? {}).flatMap(([c, tools]) => {
          const conn = c.replace(/\?$/, "");
          return conns.has(conn) && Array.isArray(tools) ? tools.filter((t) => !held.has(`${conn}.${String(t)}`)).map((t) => `${m}: ${conn}.${String(t)}`) : [];
        }),
      );
    });
    expect(stale).toEqual([]);
    const published = await h.q("select t.connection || '.' || t.tool || ':' || t.access as t, t.signs from core.tools t join core.connections c on c.workspace_id = t.workspace_id and c.name = t.connection where c.module = any($1)", [PORTED]);
    const want = PORTED.flatMap(tags).sort();
    expect(published.map((r) => String(r.t)).sort()).toEqual(want);
    // The agent signature goes on the declared field of every message a connection sends.
    const signed = Object.fromEntries(published.filter((r) => r.signs).map((r) => [String(r.t).split(":")[0], String(r.signs)]));
    expect(signed).toEqual({ "google_workspace.gmail_send": "body", "google_workspace.gmail_summon_reply": "text", "google_workspace.calendar_create_event": "description", "google_workspace.calendar_update_event": "description", "google_workspace.docs_reply": "content", "google_workspace.docs_comment_create": "content", "linear.save_comment": "body", "slack_live.post": "text", "slack_bot.slack_post": "text", "slack_user.post": "text",
      "slack_bot.summon_reply": "text", "slack_user.summon_reply": "text", "slack_app.post": "text",
      "slack_app.summon_reply": "text",
      "jira.addOrEditJiraIssueComment": "commentBody", "jira.createConfluenceComment": "body.value", "jira.updateConfluenceComment": "body.value",
      "primer.primer_create_document": "content", "primer.primer_add_version": "content", "primer.primer_reply_to_thread": "body", "primer.primer_create_thread": "body",
      "microsoft_365.outlook_send": "body", "microsoft_365.calendar_create_event": "description", "microsoft_365.calendar_update_event": "description", "microsoft_365.calendar_respond": "comment",
      "github.github_issue_comment": "body", "github.github_issue_create": "body", "github.github_issue_update": "body", "github.github_issue_verdict": "body", "github.github_issue_state": "note", "github.github_pr_review": "body,comments[].body", "github.github_pr_line_comment": "body", "github.github_pr_thread_reply": "body", "github.github_product_issue": "body", "github.pr_note": "body", "github.pr_note_put": "body", "github.pr_open": "body", "github.pr_update": "body",
      "telegram_account.telegram_send": "text",
      "telegram_account.telegram_summon_reply": "text", "telegram_account.telegram_reply": "text", "telegram_account.telegram_edit_own": "text",
      "whatsapp_account.whatsapp_send": "text",
      "whatsapp_account.whatsapp_summon_reply": "text", "whatsapp_account.whatsapp_reply": "text", "whatsapp_account.whatsapp_edit_own": "text",
    });
    const status = Object.fromEntries((await h.q("select name, status from core.connections where module = any($1)", [PORTED])).map((r) => [String(r.name), String(r.status)]));
    // A vendor sign-in waits for its owner.
    expect(status).toMatchObject({ glean: "needs_connect", grafana: "needs_connect", lightdash: "needs_connect", linear: "needs_connect", notion: "needs_connect", slack: "needs_connect", google_workspace: "needs_connect",
      jira: "needs_connect", hubspot: "needs_connect", primer: "needs_connect", clickhouse: "needs_connect", microsoft_365: "needs_connect",
      github: "needs_connect", github_official: "needs_connect", telegram_bot: "needs_connect", telegram_account: "needs_connect", whatsapp_account: "needs_connect",
    });
    // A module's `optional` extras are marked on their rows: the fleet's lost-connection check reads the mark.
    expect((await h.q("select name from core.connections where optional order by name")).map((r) => String(r.name))).toContain("slack_app");
  }, 60_000);

  test("the Researcher is granted the Google Doc comment tools", async () => {
    const h = shared();
    const granted = (await h.q("select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where g.workspace_id = $1 and a.key = 'assistant'", [h.ws])).map((r) => String(r.t));
    expect(granted).toEqual(expect.arrayContaining(["google_workspace.docs_comments", "google_workspace.docs_reply", "google_workspace.docs_comment_create"]));
  });
});
