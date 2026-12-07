import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESTRUCTIVE_NAME } from "@aidenhq/core-sdk";
import { installCoreTools } from "../../src/settings/index.ts";
import { runAfterSetup } from "../../src/work/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Phase 3b Task 2: the declaration-only modules and the 15 recipes, loaded from core/modules/ as they ship. What they
// name that is not ported yet (connection modules, the tasks skills) is served by stand-ins generated from the
// manifests themselves, so each test proves the real manifest, handbook, skills and prompts load and run.

const MODULES = join(import.meta.dir, "../../modules");
const DECLARED = ["chief-of-staff", "open-loops", "engineering", "agent-builder", "memory", "model-tools", "board", "platform"];
const RECIPES = [
  "calendar-guard", "end-of-day-wrap", "follow-up-chaser", "inbox-zero", "jira-sprint-pulse", "meeting-prep", "one-on-one-prep", "overdue-tasks-nudge",
  "pr-digest", "release-notes-draft", "slack-catchup", "stale-pr-nudge", "standup-draft", "topic-watch", "weekly-review", "doc-summaries",
];
const PORTED = [...DECLARED, ...RECIPES];
// The module that will declare each legacy connection; any other connection's module has the connection's name.
const CONNECTION_MODULE: Record<string, string> = { google_workspace: "google", google_docs: "google", microsoft_365: "microsoft", telegram_account: "telegram", ops_mcp: "meetings", apps: "apps-platform", code_review: "code-review" };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const manifestOf = (m: string): Obj => {
  const parsed: unknown = Bun.YAML.parse(readFileSync(join(MODULES, m, "manifest.yaml"), "utf8"));
  if (!isObj(parsed)) throw new Error(`${m}: manifest is not a map`);
  return parsed;
};
const bare = (k: string) => k.replace(/\?$/, "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A stand-in module per dependency the ported manifests name: its connection with every tool they grant, and its skills. */
function standIns(): Map<string, { manifest: Obj; skills: string[] }> {
  const tools = new Map<string, Set<string>>();
  const want = (c: string, list: unknown) => {
    const set = tools.get(c) ?? new Set<string>();
    for (const t of strings(list)) set.add(t);
    if (typeof list === "string") set.add(`${c}_sample_read`);
    tools.set(c, set);
  };
  const skills = new Map<string, string[]>();
  for (const m of PORTED) {
    const man = manifestOf(m);
    for (const a of Object.values(isObj(man.agents) ? man.agents : {})) {
      if (!isObj(a)) continue;
      for (const [k, g] of Object.entries(isObj(a.connections) ? a.connections : {})) want(bare(k), g);
      for (const s of strings(a.skills)) {
        const [owner = "", name = ""] = s.split(".");
        if (!PORTED.includes(owner)) skills.set(owner, [...new Set([...(skills.get(owner) ?? []), name])]);
      }
    }
    for (const [k, g] of Object.entries(isObj(man.uses) ? man.uses : {})) if (bare(k) !== "core") want(bare(k), g);
  }
  const out = new Map<string, { manifest: Obj; skills: string[] }>();
  const moduleOf = (c: string) => CONNECTION_MODULE[c] ?? c.replace(/_/g, "-");
  for (const [c, ts] of tools) {
    const name = moduleOf(c);
    if (PORTED.includes(name)) continue;
    const destructive = [...ts].filter((t) => DESTRUCTIVE_NAME.test(t)).sort();
    const read = [...ts].filter((t) => !DESTRUCTIVE_NAME.test(t)).sort();
    // A module with several connections gets one stand-in holding them all.
    const prior = out.get(name)?.manifest.connections;
    out.set(name, {
      manifest: {
        protocol: 2, name, title: `${name} stand-in`, description: `Stands in for the ${name} module until it is ported.`,
        connections: { ...(isObj(prior) ? prior : {}), [c]: { transport: { kind: "mcp", url: `https://${c}.${name}.standin.invalid/mcp`, auth: "none" }, tools: { read, destructive }, sends: Object.fromEntries(destructive.map((t) => [t, { none: "a stand-in tool in a test fixture" }])) } },
      },
      skills: [],
    });
  }
  for (const [owner, names] of skills) {
    const e = out.get(owner) ?? { manifest: { protocol: 2, name: owner, title: `${owner} stand-in`, description: `Stands in for the ${owner} module's skills until it is ported.` }, skills: [] };
    e.skills.push(...names);
    out.set(owner, e);
  }
  return out;
}

/** One official root: the ported modules as they ship, plus the stand-ins. */
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-declared-"));
  for (const m of PORTED) cpSync(join(MODULES, m), join(dir, m), { recursive: true });
  for (const [name, s] of standIns()) {
    mkdirSync(join(dir, name), { recursive: true });
    // YAML is a superset of JSON.
    writeFileSync(join(dir, name, "manifest.yaml"), JSON.stringify(s.manifest, null, 2));
    for (const k of s.skills) {
      mkdirSync(join(dir, name, "skills", k), { recursive: true });
      writeFileSync(join(dir, name, "skills", k, "SKILL.md"), `---\nname: ${k}\ndescription: The ${name} module's ${k} skill (stand-in).\n---\n\nStand-in.\n`);
    }
  }
  return dir;
}

let h: HostWorld;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: root() } });
}, 120_000);
afterAll(async () => {
  await h?.close();
});

const grantsOf = async (key: string) =>
  (await h.q("select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.id = g.agent_id where a.key = $1 order by 1", [key])).map((r) => String(r.t));
async function pastSlot(key: string): Promise<number> {
  const at = new Date(String((await h.q("select next_at from core.schedules where key = $1", [key]))[0]?.next_at)).getTime();
  return at + 1_800_000 - Date.now();
}

test("every declaration module and recipe loads as it ships", () => {
  const refused = Object.fromEntries([...h.host.registry.refused].filter(([m]) => PORTED.includes(m)));
  expect(refused).toEqual({});
  for (const m of PORTED) expect(h.host.registry.modules.get(m)?.tier).toBe("official");
});

test("aiden and the researcher load with handbook, skills, prompts and grants", async () => {
  const agents = await h.q("select key, name, reports_to is not null as managed, handbook, skills, max_parallel, effort from core.agents where module = 'chief-of-staff' order by key");
  expect(agents.map((a) => [a.key, a.name, a.managed, a.max_parallel, a.effort])).toEqual([
    ["assistant", "Rhea", true, 3, "high"],
    ["chief-of-staff", "Aiden", false, 2, "high"],
  ]);
  const aiden = agents.find((a) => a.key === "chief-of-staff");
  expect(String(aiden?.handbook)).toContain(readFileSync(join(MODULES, "chief-of-staff/agents/chief-of-staff/AGENTS.md"), "utf8").trim().slice(0, 200));
  expect(aiden?.skills).toContain("chief-of-staff.daily-brief");
  expect(h.host.skills().get("chief-of-staff.daily-brief")?.summary).toContain("daily brief");
  // The legacy built-in connections are core tools now: no grant names them.
  const aidenGrants = await grantsOf("chief-of-staff");
  expect(aidenGrants).toContain("google_workspace.calendar_list_events");
  expect(aidenGrants.some((t) => /^(paperclip_tasks|owner_channel|fleet_steward)\./.test(t))).toBe(false);
  expect(await grantsOf("assistant")).toContain("google_workspace.gmail_send");
  // Aiden's settings change is a grant on the core's own tools, held once they are installed.
  await h.tx((w) => installCoreTools(w.tx));
  const cos = h.host.registry.modules.get("chief-of-staff");
  if (!cos) throw new Error("chief-of-staff did not load");
  expect(await h.host.publish(cos)).toEqual({ ok: true });
  expect(await grantsOf("chief-of-staff")).toContain("core.change_settings");
  expect(await grantsOf("assistant")).not.toContain("core.change_settings");
  // Prompts: the `order: first` ones are marked first, and Aiden's settling prompt reaches only Aiden.
  const prompts = await h.q("select id, first, applies from core.module_prompts where module = 'chief-of-staff' order by id");
  expect(prompts.filter((p) => p.first).map((p) => p.id)).toEqual(["asking", "how-we-work", "progress", "replying"]);
  expect(prompts.find((p) => p.id === "deciding")?.applies).toEqual({ when: { fields: { key: "chief-of-staff" } } });
  // Get started finishing runs the onboarding brief once (Google connecting already ran its after_connect one).
  const briefs = async () => (await h.q("select 1 from core.tasks where title = 'Prepare daily brief'")).length;
  await h.core.pass();
  const before = await briefs();
  expect(await h.tx((w) => runAfterSetup(w))).toBe(1);
  expect(await h.tx((w) => runAfterSetup(w))).toBe(0);
  expect(await briefs()).toBe(before + 1);
}, 60_000);

test("daily brief files one task per slot", async () => {
  // The routine is `skip_if_active`: an earlier test's onboarding brief must be done before a slot files.
  await h.q("update core.tasks set status = 'done' where title = 'Prepare daily brief' and status <> 'done'");
  const before = (await h.q("select 1 from core.tasks where title = 'Prepare daily brief'")).length;
  const [s] = await h.q("select cron, tz from core.schedules where key = 'chief-of-staff.daily-brief'");
  expect(s).toEqual({ cron: "30 8 * * 1-5", tz: "UTC" });
  h.clock.offsetMs = await pastSlot("chief-of-staff.daily-brief");
  await h.core.pass();
  await h.core.pass();
  expect(await h.q("select 1 from core.tasks where title = 'Prepare daily brief'")).toHaveLength(before + 1);
  await h.q("update core.tasks set status = 'done' where title = 'Prepare daily brief' and status <> 'done'");
  h.clock.offsetMs = await pastSlot("chief-of-staff.daily-brief");
  await h.core.pass();
  expect(await h.q("select 1 from core.tasks where title = 'Prepare daily brief'")).toHaveLength(before + 2);
  h.clock.offsetMs = 0;
}, 60_000);

test("every recipe loads and its run is held to its uses", async () => {
  const assistant = new Set(await grantsOf("assistant"));
  for (const r of RECIPES) {
    const man = manifestOf(r);
    const routines = isObj(man.routines) ? Object.keys(man.routines) : [];
    expect(routines).toHaveLength(1);
    const [row] = await h.q("select a.key as agent, s.task_template from core.schedules s join core.agents a on a.id = s.agent_id where s.key = $1", [`${r}.${routines[0]}`]);
    expect([r, row?.agent]).toEqual([r, "assistant"]);
    const tools = strings(row?.task_template.tools);
    expect([r, tools.length > 0]).toEqual([r, true]);
    const uses = isObj(man.uses) ? man.uses : {};
    const allowed = (t: string) => {
      const [c = "", tool = ""] = t.split(/\.(.*)/s);
      if (t === "web.search" || t === "web.fetch") return man.web_search === true;
      const g = uses[c] ?? uses[`${c}?`];
      return c === "core" ? strings(g).includes(tool) : typeof g === "string" ? assistant.has(t) : strings(g).includes(tool);
    };
    // Nothing the assistant holds outside the recipe's uses reaches its run.
    expect([r, tools.filter((t) => !allowed(t))]).toEqual([r, []]);
    if (man.web_search === true) expect(tools).toEqual(expect.arrayContaining(["web.search", "web.fetch"]));
  }
}, 60_000);

test("a recipe's run reads its saved settings, its defaults and the date", async () => {
  await h.q("insert into core.settings (workspace_id, key, value) values ($1, 'calendar_guard_days_ahead', '7') on conflict (workspace_id, key) do update set value = excluded.value", [h.ws]);
  h.clock.offsetMs = await pastSlot("calendar-guard.calendar-guard");
  await h.core.pass();
  const [t] = await h.q("select body from core.tasks where title = 'Calendar guard' order by created_at desc limit 1");
  h.clock.offsetMs = 0;
  const body = String(t?.body);
  expect(body).toContain("for the next 7 working days");
  expect(body).toContain("more than 6 hours of meetings");
  expect(body).not.toMatch(/\$\{settings\.|\{\{(date|timestamp)\}\}/);
  expect(body).toMatch(/^Today is \d{4}-\d{2}-\d{2}, now \d{4}-\d{2}-\d{2}T/);
}, 60_000);

test("a routine body never reads another module's setting", async () => {
  await h.q("insert into core.settings (workspace_id, key, value) values ($1, 'pr_digest_repos', '\"acme/private\"') on conflict (workspace_id, key) do update set value = excluded.value", [h.ws]);
  const guard = h.host.registry.modules.get("calendar-guard");
  const routine = guard?.manifest.routines?.["calendar-guard"];
  if (!guard || !routine) throw new Error("calendar-guard did not load");
  const peek = { ...routine, description: "Theirs: ${settings.pr_digest_repos}. Mine: ${settings.calendar_guard_max_hours}." };
  expect(await h.host.publish({ ...guard, manifest: { ...guard.manifest, routines: { "calendar-guard": peek } } })).toEqual({ ok: true });
  h.clock.offsetMs = await pastSlot("calendar-guard.calendar-guard");
  await h.core.pass();
  h.clock.offsetMs = 0;
  const [t] = await h.q("select body from core.tasks where title = 'Calendar guard' order by created_at desc limit 1");
  expect(t?.body).toBe("Theirs: ${settings.pr_digest_repos}. Mine: 6.");
  expect(await h.host.publish(guard)).toEqual({ ok: true });
}, 60_000);

test("board points accept their contributors", async () => {
  // Every board.reach entry the legacy modules contribute today, and a task line as grading declares it, as one module's contributions.
  const legacy = join(import.meta.dir, "../../../modules");
  const contributes: Record<string, (Obj & { id: string })[]> = {};
  for (const m of readdirSync(legacy)) {
    const file = join(legacy, m, "module.yaml");
    if (!existsSync(file)) continue;
    const parsed: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    const c = isObj(parsed) && isObj(parsed.contributes) ? parsed.contributes : {};
    for (const point of ["reach"]) {
      const list = c[`board.${point}`];
      (Array.isArray(list) ? list : []).forEach((e, i) => {
        if (isObj(e)) (contributes[`board.${point}`] ??= []).push({ ...e, id: typeof e.id === "string" ? e.id : `${m.replace(/-/g, "_")}_${i}` });
      });
    }
  }
  contributes["board.task_lines"] = [{ id: "grade", label: "Check", connection: "grading", tool: "grading_line" }];
  expect(Object.values(contributes).flat().length).toBeGreaterThan(0);
  const board = h.host.registry.modules.get("board");
  if (!board) throw new Error("board did not load");
  const dir = mkdtempSync(join(tmpdir(), "ahq-contrib-"));
  writeFileSync(join(dir, "manifest.yaml"), "protocol: 2\nname: contrib\ntitle: Contributor\ndescription: Every board contribution the legacy modules make.\n");
  const result = await h.host.publish({ ...board, name: "contrib", dir, digest: "contrib", later: {}, manifest: { protocol: 2, name: "contrib", title: "Contributor", description: "Every board contribution the legacy modules make.", contributes } });
  expect(result).toEqual({ ok: true });
  const rows = await h.q("select point, count(*)::int as n from core.module_contributions where contributor = 'contrib' group by point order by point");
  expect(rows).toEqual(Object.entries(contributes).sort(([a], [b]) => a.localeCompare(b)).map(([point, list]) => ({ point, n: list.length })));
}, 60_000);

test("platform's contract recipe loads and its fork switch-back is the Engineer's", async () => {
  const platform = h.host.registry.modules.get("platform");
  expect(platform?.manifest.checks).toMatchObject({ contract: { recipe: "checks", argv: ["bash", "/aidenhq-judge/contract.sh"], timeout_min: 15 } });
  expect(existsSync(join(MODULES, "platform/checks/contract.sh"))).toBe(true);
  const [s] = await h.q("select a.key as agent, s.cron, s.paused from core.schedules s join core.agents a on a.id = s.agent_id where s.key = 'platform.fork-switchback'");
  // Paused until the loader evaluates its `when: { forks: true }`: an install with no forks files nothing.
  expect(s).toEqual({ agent: "engineer", cron: "30 6 * * *", paused: true });
});
