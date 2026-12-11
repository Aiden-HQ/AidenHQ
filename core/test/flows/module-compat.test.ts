import { expect, test } from "bun:test";
import { checkNextRelease, checkRefusedModules, type AddedModule, type NextRelease } from "../../src/lifecycle/index.ts";
import { createAgent, type IncidentPort } from "../../src/work/index.ts";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// 2026-12-10: core-2026.12.10.22 moved the module API to 2 and refused the instance's `library` module (its manifest said
// `core: ^1.0.0`), which only reached the owner's digest as an fyi. A local module the core refuses, or that the release waiting
// to install would refuse, is now the fleet's incident with its fix, closed once it loads and fits.
const fresh = sharedWorld(() => world());

test("a refused local module, and one the waiting release would refuse, are the settler's incidents until fixed", async () => {
  const w = await fresh();
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const run: IncidentPort = (_ws, fn) => w.tx(fn);
  const owner = (sql: string, p: unknown[] = []) => w.db.owner.pool.query(sql, [w.ws, ...p]);
  const stale = "core: this module works with module API ^1.0.0, and this AidenHQ provides 2.1.0: once the module works with module API 2, set `core: ^2.0.0` in its manifest.yaml";
  await owner(
    `insert into core.modules (workspace_id, name, tier, digest, state, why) values
       ($1, 'library', 'local', 'd', 'refused', $2),
       ($1, 'vendor-kit', 'third-party', 'd', 'refused', 'build failed: cannot find splitFeed'),
       ($1, 'kit', 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has'),
       ($1, 'probe', 'official', 'd', 'refused', 'probe is an official module''s name, and the local module at /srv/probe uses it too: official names are reserved, so rename that module'),
       ($1, 'velocity', 'local', 'd', 'loaded', null),
       ($1, 'fresh', 'local', 'd', 'refused', 'pinned: loading')`,
    [stale],
  );
  const next: NextRelease = { release: "core-2026.12.11", api: "3.0.0" };
  const refusals = () => checkRefusedModules({ store: w.core.store, ws: w.ws, run });
  const waiting = (added: AddedModule[], n: NextRelease | undefined = next) => checkNextRelease({ ws: w.ws, run, added, ...(n ? { next: n } : {}) });
  const velocity: AddedModule = { name: "velocity", tier: "local", core: "^2.0.0" };
  const tasks = async () =>
    (await w.db.owner.pool.query(
      `select m.marker, t.status, t.assignee_agent_id, t.title, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
        where t.workspace_id = $1 and m.marker like 'incident:core:modules|%' order by m.marker, t.number`,
      [w.ws],
    )).rows;

  await refusals();
  await waiting([velocity]);
  // One per local module (the official kit is the product's bug, filed elsewhere; a pin still loading is no problem).
  let all = await tasks();
  expect(all.map((t) => t.marker)).toEqual(["incident:core:modules|next-api:velocity", "incident:core:modules|refused:library"]);
  for (const t of all) expect(t).toMatchObject({ status: "open", assignee_agent_id: steward });
  const library = all.find((t) => t.marker.endsWith("refused:library"));
  expect(library?.title).toBe("The local module library is refused at load");
  // The exact fix: the loader's own reason, and the one way a local module's files change (a reviewed change that pins it).
  expect(library?.body).toContain("set `core: ^2.0.0` in its manifest.yaml");
  expect(library?.body).toContain("library_change");
  expect(library?.body).toContain("runs only once a reviewed write pins it (`code.pin_module`");
  const ahead = all.find((t) => t.marker.endsWith("next-api:velocity"));
  expect(ahead?.title).toBe("The local module velocity will be refused after the update to core-2026.12.11");
  expect(ahead?.body).toContain("provides module API 3.0.0");
  // A range the running kernel still loads: it can be pinned before the update.
  expect(ahead?.body).toContain("set `core: ^2.0.0 || ^3.0.0`");
  // A third-party module, and a folder using an official name, only the owner can replace or rename: news, once a day.
  const news = async () => (await w.db.owner.pool.query("select body->>'text' as text from events.log where workspace_id = $1 and kind = 'notice.owner' and body->>'kind' = 'info' order by position", [w.ws])).rows.map((r) => String(r.text));
  expect(await news()).toEqual([
    "The local module using the official name probe is refused at load: official names are reserved, so rename that module. Its reason is on the probe page in Modules.",
    "The third-party module vendor-kit is refused at load, so its agents, skills and tools are off. A version of it made for this AidenHQ fixes it (Library), or turn it off there. Its reason is on the vendor-kit page in Modules.",
  ]);
  // Repeat passes are nothing new, and one pass never closes the other's incidents.
  await refusals();
  await waiting([velocity]);
  expect((await tasks()).length).toBe(2);
  expect((await news()).length).toBe(2);
  expect((await w.db.owner.pool.query("select count(*)::int as n from core.comments where workspace_id = $1 and kind = 'notice'", [w.ws])).rows[0]?.n).toBe(0);

  // The library is fixed (a reviewed change pinned it and it loads); velocity's range now covers the next API. Each incident
  // closes on the next pass.
  await owner("update core.modules set state = 'loaded', why = null where workspace_id = $1 and name = 'library'");
  await refusals();
  await waiting([{ ...velocity, core: "^2.0.0 || ^3.0.0" }]);
  all = await tasks();
  expect(all.map((t) => t.status)).toEqual(["done", "done"]);
  // The same refusal, word for word, coming back after the fix is a new task, not a replay of the closed one.
  await owner("update core.modules set state = 'refused', why = $2 where workspace_id = $1 and name = 'library'", [stale]);
  await refusals();
  expect((await tasks()).filter((t) => t.marker.endsWith("refused:library")).map((t) => t.status)).toEqual(["done", "open"]);
  // A range that names the new major at a later minor still misses it: the fix keeps the running major's terms.
  await waiting([{ name: "later", tier: "local", core: "^2.0.0 || ^3.1.0" }]);
  expect((await tasks()).find((t) => t.marker.endsWith("next-api:later") && t.status === "open")?.body).toContain("set `core: ^2.0.0 || ^3.0.0`");
  // A release within the running major never refuses a module that loads now.
  await waiting([{ name: "minor", tier: "local", core: "^2.1.0" }], { release: "core-2026.12.12", api: "2.0.0" });
  expect((await tasks()).filter((t) => t.marker.includes("next-api:") && t.status === "open")).toEqual([]);
  // The local modules never reached the owner.
  expect((await news()).length).toBe(2);
});
