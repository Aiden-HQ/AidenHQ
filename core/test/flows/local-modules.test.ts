import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { checkLocalModules } from "../../scripts/check-local-modules.ts";
import { appSources } from "../../src/modhost/index.ts";
import { loginPool } from "../../src/store/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { testDecl } from "../sources-fixture.ts";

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
    const pool = await loginPool(w.db.url, await w.host.apps.login(app), w.host.apps.password(app), 1);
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
