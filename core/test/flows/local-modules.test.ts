import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSources, checkLocalModules } from "../../src/modhost/index.ts";
import { loginPool } from "../../src/store/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { testDecl } from "../fixtures/source-world.ts";

// Phase 3b Task 13, product side: synthetic look-alikes of the instance's local app modules (a dashboard app with its own
// agent, sources and actions; an app another module's agent runs, with per-agent api paths and member paths) load as
// local modules. core/scripts/check-local-modules.ts runs the same static checks on the real ones.

const LOCAL = join(fixtures, "local");
let h: HostWorld | undefined;
afterAll(async () => {
  await h?.close();
}, 30_000);

test("the local app modules pass the checker", () => {
  expect(checkLocalModules(LOCAL, join(import.meta.dir, "../../modules"))).toEqual({ modules: ["app-local", "app-local-api"], apps: ["app-local/tracker", "app-local-api/planner-board"], problems: [] });
});

test("the checker names what the loader would refuse: a skill's ungranted tool, and two local modules naming each other's agents", () => {
  const dir = mkdtempSync(join(tmpdir(), "local-check-"));
  const put = (path: string, text: string) => (mkdirSync(join(dir, path, ".."), { recursive: true }), writeFileSync(join(dir, path), text));
  const agent = (key: string, extra: string) => `  ${key}:\n    name: ${key}\n    description: a synthetic agent\n${extra}`;
  // keeper's routine runs as feeder's agent; feeder's agent reports to keeper's: a cycle.
  put("keeper/manifest.yaml", `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: keeper\ntitle: Keeper\ndescription: d\nagents:\n${agent("keeper", "    skills: [keeper.post]\n    connections:\n      slack_bot: [slack_post]\n")}routines:\n  feed:\n    title: Feed\n    agent: feeder\n    description: d\n    schedules:\n      - schedule: "0 * * * *"\n`);
  put("keeper/agents/keeper/AGENTS.md", "# keeper\n");
  put("keeper/skills/post/SKILL.md", "---\nname: post\ndescription: d\ntools: [ slack_bot.slack_post, glean.search ]\n---\nbody\n");
  put("feeder/manifest.yaml", `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: feeder\ntitle: Feeder\ndescription: d\nagents:\n${agent("feeder", "    reports_to: keeper\n")}`);
  put("feeder/agents/feeder/AGENTS.md", "# feeder\n");
  const r = checkLocalModules(dir, join(import.meta.dir, "../../modules"));
  expect(r.problems).toContain("keeper: agent keeper lists skill keeper.post, which calls glean.search: grant keeper that tool under connections, or drop the skill");
  expect(r.problems.filter((p) => p.includes("each name the other's agents")).map((p) => p.split(":")[0])).toEqual(["feeder", "keeper"]);
  expect(r.problems.some((p) => p.includes("slack_bot.slack_post"))).toBe(false);
});

test("each local module loads and its apps read their declared sources", async () => {
  h = await hostWorld({
    livenessMs: 5_000,
    dirs: { local: LOCAL },
    sources: { loaded: [{ module: "app-local", connection: "tracker", decl: testDecl() }], calls: { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) }, vault: { get: () => undefined, put: () => undefined } },
  });
  const w = h;
  expect(await w.q("select name, tier, state from core.modules where workspace_id = $1 and tier = 'local' order by name", [w.ws])).toEqual([
    { name: "app-local", tier: "local", state: "loaded" },
    { name: "app-local-api", tier: "local", state: "loaded" },
  ]);
  expect(await w.q("select name, module, owner from core.apps where workspace_id = $1 and enabled order by name", [w.ws])).toEqual([
    { name: "planner-board", module: "app-local-api", owner: "tracker-analyst" },
    { name: "tracker", module: "app-local", owner: "tracker-analyst" },
  ]);
  // The skill one module ships reaches the agents of both that list it.
  expect(await w.q("select key, skills from core.agents where workspace_id = $1 and module like 'app-local%' order by key", [w.ws])).toEqual([
    { key: "planner", skills: ["app-local.score"] },
    { key: "tracker-analyst", skills: ["app-local.score"] },
  ]);
  // The tracker's login reads its declared source; the plan board's declares none and reads nothing there.
  const read = async (app: string) => {
    const pool = await loginPool(w.db.url, await w.host.apps.login(app), await w.host.apps.password(app), 1);
    try {
      return (await pool.query("select count(*)::int as n from src_test.messages")).rows[0]?.n;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      await pool.end();
    }
  };
  expect(await read("tracker")).toBe(0);
  expect(String(await read("planner-board"))).toContain("permission denied");
  // Its source stays required ingest while the app is enabled.
  expect(await w.tx((x) => appSources(x.tx, w.ws))).toEqual(["test"]);
}, 60_000);

test("official names are reserved: a local module using one refuses the name loudly, never silently skipped", async () => {
  const local = mkdtempSync(join(tmpdir(), "local-clash-"));
  mkdirSync(join(local, "probe"));
  writeFileSync(join(local, "probe", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: probe\ntitle: Mine\ndescription: The owner's own module, named like an official one.\n");
  const w = await hostWorld({ dirs: { local } });
  try {
    const [row] = await w.q("select tier, state, why from core.modules where workspace_id = $1 and name = 'probe'", [w.ws]);
    expect(row).toMatchObject({ tier: "official", state: "refused" });
    expect(String(row?.why)).toContain(`probe is an official module's name, and the local module at ${join(local, "probe")} uses it too: official names are reserved, so rename that module`);
    expect(w.host.registry.modules.has("probe")).toBe(false);
  } finally {
    await w.close();
  }
}, 60_000);

test("local modules pinned before manifests named their version still load, as 1.0.0 (the library included)", async () => {
  const local = mkdtempSync(join(tmpdir(), "local-unversioned-"));
  for (const name of ["library", "notes"]) {
    mkdirSync(join(local, name));
    writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A local module written before version and core.\n`);
  }
  const w = await hostWorld({ dirs: { local } });
  try {
    expect(await w.q("select name, state, version from core.modules where workspace_id = $1 and tier = 'local' order by name", [w.ws])).toEqual([
      { name: "library", state: "loaded", version: "1.0.0" },
      { name: "notes", state: "loaded", version: "1.0.0" },
    ]);
  } finally {
    await w.close();
  }
}, 60_000);

// Module API 3 on an install whose local modules were written for module API 2: each one that has a mechanical translation
// loads untouched; one that sets what module API 3 refuses is refused with its fix named, and the rest keep running.
test("module API 2 local modules load through their translation; one with an untranslatable field is refused, naming its fix", async () => {
  const local = mkdtempSync(join(tmpdir(), "local-api2-"));
  const put = (name: string, body: string) => (mkdirSync(join(local, name)), writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2\nversion: 1.4.0\ncore: ^2.6.0\nname: ${name}\ntitle: ${name}\ndescription: A module written for module API 2.\n${body}`));
  put(
    "old-kit",
    [
      "connections:",
      "  old_api:",
      "    transport: { kind: http, base: https://api.example.com, auth: { header: authorization, secret: old_api_key, prefix: 'Bearer ' } }",
      "    tools: { read: [items, secret_items], named: [secret_items], write: [post] }",
      "    sends: { post: { none: a note to the module's own vendor account } }",
      "  old_mcp:",
      "    transport: { kind: mcp, url: https://mcp.example.com/mcp, auth: none }",
      "    tools: { read: [search] }",
      "settings:",
      "  old_paused: { title: Paused, default: false, editable: true }",
      "calls:",
      "  as: old-bot",
      "  paused_by: old_paused",
      "  old_api: [post]",
      "agents:",
      "  old-bot: { name: Old bot, internal: true, connections: { old_api: write, old_mcp: read } }",
      "routines:",
      "  daily:",
      "    title: Daily",
      "    agent: old-bot",
      "    description: Runs daily.",
      "    wake: live",
      "    webhook: true",
      "    schedules: [{ schedule: '0 9 * * *' }]",
      "",
    ].join("\n"),
  );
  mkdirSync(join(local, "old-kit", "agents", "old-bot"), { recursive: true });
  writeFileSync(join(local, "old-kit", "agents", "old-bot", "AGENTS.md"), "# Old bot\n");
  put("old-recipe", "requires: [old-kit]\nkind: recipe\nneeds: [old_mcp?]\nuses: { old_mcp: read }\nsample: A daily digest.\nroutines:\n  digest:\n    title: Digest\n    agent: old-bot\n    description: d\n    schedules: [{ schedule: '0 8 * * *' }]\n");
  put("old-bad", "settings:\n  Mode: { title: Mode }\n");
  const w = await hostWorld({ dirs: { local } });
  try {
    const rows = await w.q("select name, state, why from core.modules where workspace_id = $1 and tier = 'local' order by name", [w.ws]);
    expect(rows.map((r) => [r.name, r.state, r.state === "refused" ? r.why : null])).toEqual([["old-bad", "refused", expect.stringContaining("Mode isn't a setting key")], ["old-kit", "loaded", null], ["old-recipe", "loaded", null]]);
    const kit = w.host.registry.modules.get("old-kit")?.manifest;
    expect(kit?.connections?.old_api?.transport).toMatchObject({ auth: { kind: "header", secret: "old_api_key" } });
    expect(kit?.connections?.old_mcp?.transport).toMatchObject({ auth: { kind: "none" } });
    expect(kit?.calls).toEqual({ as: "old-bot", paused_by: "old_paused", tools: { old_api: ["post"] } });
    expect(w.host.registry.modules.get("old-recipe")?.manifest.recipe).toMatchObject({ needs: ["old_mcp?"], uses: { old_mcp: "read" } });
  } finally {
    await w.close();
  }
}, 60_000);

test("turning an official module on while an unpinned third-party folder's manifest takes its name keeps it refused", async () => {
  const tp = mkdtempSync(join(tmpdir(), "tp-clash-"));
  writeFileSync(join(tp, "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: probe\ntitle: Theirs\ndescription: A third-party module named like an official one.\n");
  const w = await hostWorld({ dirs: { thirdParty: [tp] } });
  try {
    const why = async () => String((await w.q("select why from core.modules where workspace_id = $1 and name = 'probe'", [w.ws]))[0]?.why);
    expect(await why()).toContain("probe is an official module's name, and the third-party module");
    // Turned on while the host runs, the module is read again: the live read finds the same clash.
    const subject = { kind: "module" as const, module: "probe" };
    const saved = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: true }, base: (await w.core.settings.read(w.ws, [subject]))[0]?.rev ?? 0 }], "board");
    expect(saved).not.toMatchObject({ kind: "refused" });
    await w.host.converge();
    expect(await why()).toContain("probe is an official module's name, and the third-party module");
  } finally {
    await w.close();
  }
}, 60_000);
