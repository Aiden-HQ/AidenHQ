import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreToolRows } from "../../src/settings/index.ts";
import { upsertToolRows } from "../../src/tool-rows/index.ts";
import { runAfterSetup } from "../../src/work/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { officialOnly } from "../official-load.ts";

// The declaration-only modules and the 14 recipes, loaded from core/modules/ as they ship, on a load of just those and the Google
// module whose tools their agents hold (`official-modules-load` loads the whole set), so each test proves the real manifest, handbook, skills and prompts load and run.

const MODULES = join(import.meta.dir, "../../modules");
const DECLARED = ["chief-of-staff", "open-loops", "engineering", "agent-builder", "memory", "model-tools", "board", "platform"];
const RECIPES = [
  "calendar-guard", "end-of-day-wrap", "inbox-zero", "jira-sprint-pulse", "meeting-prep", "one-on-one-prep", "overdue-tasks-nudge",
  "pr-digest", "release-notes-draft", "slack-catchup", "standup-draft", "topic-watch", "weekly-review", "doc-summaries",
];
const PORTED = [...DECLARED, ...RECIPES];
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const manifestOf = (m: string): Obj => {
  const parsed: unknown = Bun.YAML.parse(readFileSync(join(MODULES, m, "manifest.yaml"), "utf8"));
  if (!isObj(parsed)) throw new Error(`${m}: manifest is not a map`);
  return parsed;
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

let h: HostWorld;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: officialOnly([...PORTED, "apps-platform", "github", "google", "jira", "ship", "slack", "tasks"]) } });
  // The recipes' routines wait on the connections they need: no sign-in is made here, so every one reads as connected.
  await h.q("update core.connections set status = 'connected'");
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
  const dailyBrief = h.host.skills().get("chief-of-staff.daily-brief");
  expect(dailyBrief?.summary).toContain("daily brief");
  if (!dailyBrief) throw new Error("daily-brief skill did not load");
  expect(readFileSync(dailyBrief.file, "utf8")).toContain("`notify` (`kind: done`)");
  // The built-in connections are core tools now: no grant names them.
  const aidenGrants = await grantsOf("chief-of-staff");
  expect(aidenGrants).toContain("google_workspace.calendar_list_events");
  expect(aidenGrants.some((t) => /^(paperclip_tasks|owner_channel|fleet_steward)\./.test(t))).toBe(false);
  expect(await grantsOf("assistant")).toContain("google_workspace.gmail_send");
  // Aiden's settings change is a grant on the core's own tools, held once they are installed.
  await h.tx((w) => upsertToolRows(w.tx, coreToolRows()));
  const cos = h.host.registry.modules.get("chief-of-staff");
  if (!cos) throw new Error("chief-of-staff did not load");
  expect(await h.host.publish(cos)).toEqual({ ok: true });
  expect(await grantsOf("chief-of-staff")).toEqual(expect.arrayContaining(["core.change_settings", "core.change_authority"]));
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
    const recipe = isObj(man.recipe) ? man.recipe : {};
    const uses = isObj(recipe.uses) ? recipe.uses : {};
    const allowed = (t: string) => {
      const [c = "", tool = ""] = t.split(/\.(.*)/s);
      if (t === "web.search" || t === "web.fetch") return recipe.web_search === true;
      const g = uses[c] ?? uses[`${c}?`];
      return c === "core" ? strings(g).includes(tool) : typeof g === "string" ? assistant.has(t) : strings(g).includes(tool);
    };
    // Nothing the assistant holds outside the recipe's uses reaches its run.
    expect([r, tools.filter((t) => !allowed(t))]).toEqual([r, []]);
    if (recipe.web_search === true) expect(tools).toEqual(expect.arrayContaining(["web.search", "web.fetch"]));
  }
  expect((await h.q("select paused from core.schedules where key = 'inbox-zero.inbox-zero'"))[0]?.paused).toBe(false);
}, 60_000);

test("the owner-task recipes drain every Board bucket and start unpaused", async () => {
  for (const r of ["overdue-tasks-nudge", "end-of-day-wrap"]) {
    const [schedule] = await h.q("select paused, task_template from core.schedules where key = $1", [`${r}.${r}`]);
    expect([r, schedule?.paused]).toEqual([r, false]);
    const template = isObj(schedule?.task_template) ? schedule.task_template : {};
    const body = typeof template.body === "string" ? template.body : "";
    expect([r, body.includes("task_list")]).toEqual([r, true]);
    expect([r, body.includes("`bucket`")]).toEqual([r, true]);
    for (const bucket of ["triage", "today", "tomorrow", "later", "backlog"]) expect([r, bucket, body.includes(`\`${bucket}\``)]).toEqual([r, bucket, true]);
    expect([r, body.includes("`all: true`")]).toEqual([r, true]);
    expect([r, body.includes("`details: true`")]).toEqual([r, true]);
    expect([r, body.includes("`cursor`")]).toEqual([r, true]);
    expect([r, /\battention\s*:/.test(body)]).toEqual([r, false]);
  }
});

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
  // The board.reach kinds modules contribute (an address setting, an own app with its secret map), and a task line as grading declares it.
  const contributes: Record<string, (Obj & { id: string })[]> = {
    "board.reach": [
      { id: "contrib_address", label: "Email", kind: "address", setting: "google_agent_addresses" },
      { id: "contrib_app", label: "Own Slack app", kind: "app", setting: "slack_agent_apps", secret_map: "slack_agent_apps" },
    ],
  };
  contributes["board.task_lines"] = [{ id: "contrib_grade", label: "Check", connection: "grading", tool: "grading_line" }];
  expect(Object.values(contributes).flat().length).toBeGreaterThan(0);
  const board = h.host.registry.modules.get("board");
  if (!board) throw new Error("board did not load");
  const dir = mkdtempSync(join(tmpdir(), "ahq-contrib-"));
  writeFileSync(join(dir, "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: contrib\ntitle: Contributor\ndescription: Board contributions of every kind.\n");
  const result = await h.host.publish({ ...board, name: "contrib", dir, digest: "contrib", manifest: { protocol: 2, version: "1.0.0", core: "^3.0.0", name: "contrib", title: "Contributor", description: "Board contributions of every kind.", contributes } });
  expect(result).toEqual({ ok: true });
  const rows = await h.q("select point, count(*)::int as n from core.module_contributions where contributor = 'contrib' group by point order by point");
  expect(rows).toEqual(Object.entries(contributes).sort(([a], [b]) => a.localeCompare(b)).map(([point, list]) => ({ point, n: list.length })));
}, 60_000);

test("platform's contract recipe loads", async () => {
  const platform = h.host.registry.modules.get("platform");
  expect(platform?.manifest.checks).toMatchObject({ contract: { recipe: "checks", argv: ["bash", "/aidenhq-judge/contract.sh"], timeout_min: 15 } });
  expect(existsSync(join(MODULES, "platform/checks/contract.sh"))).toBe(true);
});
