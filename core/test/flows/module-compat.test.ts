import { expect, test } from "bun:test";
import { checkModuleCompat, type AddedModule, type NextRelease } from "../../src/lifecycle/index.ts";
import { createAgent, type IncidentPort } from "../../src/work/index.ts";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// 2026-12-10: core-2026.12.10.22 moved the module API to 2 and refused the instance's `library` module (its manifest said
// `core: ^1.0.0`), which only reached the owner's digest as an fyi. A module the install added that the core refuses, or that
// the release waiting to install would refuse, is now the fleet's incident with its fix, closed once it loads and fits.
const fresh = sharedWorld(() => world());

test("a refused local module, and one the waiting release would refuse, are the settler's incidents until fixed", async () => {
  const w = await fresh();
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const run: IncidentPort = (_ws, fn) => w.tx(fn);
  const owner = (sql: string, p: unknown[] = []) => w.db.owner.pool.query(sql, [w.ws, ...p]);
  await owner(
    `insert into core.modules (workspace_id, name, tier, digest, state, why) values
       ($1, 'library', 'local', 'd', 'refused', 'core: this module works with module API ^1.0.0, and this AidenHQ provides 2.1.0: once the module works with module API 2, set \`core: ^2.0.0\` in its manifest.yaml'),
       ($1, 'vendor-kit', 'third-party', 'd', 'refused', 'build failed: cannot find splitFeed'),
       ($1, 'kit', 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has'),
       ($1, 'probe', 'official', 'd', 'refused', 'probe is an official module''s name, and the local module at /srv/probe uses it too: official names are reserved, so rename that module'),
       ($1, 'velocity', 'local', 'd', 'loaded', null),
       ($1, 'fresh', 'local', 'd', 'refused', 'pinned: loading')`,
  );
  const added: AddedModule[] = [{ name: "velocity", tier: "local", core: "^2.0.0" }];
  const next: NextRelease = { release: "core-2026.12.11", api: "3.0.0" };
  const check = (o: { added?: AddedModule[]; next?: NextRelease } = {}) => checkModuleCompat({ store: w.core.store, ws: w.ws, run, added: o.added ?? added, ...(o.next ? { next: o.next } : {}) });
  const open = async () =>
    (await w.db.owner.pool.query(
      `select m.marker, t.status, t.assignee_agent_id, t.title, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
        where t.workspace_id = $1 and m.marker like 'incident:core:modules|%' order by m.marker`,
      [w.ws],
    )).rows;

  await check({ next });
  // One per module the install added (the official kit is the product's bug, filed elsewhere; a pin still loading is no problem).
  let tasks = await open();
  expect(tasks.map((t) => t.marker)).toEqual(["incident:core:modules|next-api:velocity", "incident:core:modules|refused:library", "incident:core:modules|refused:probe", "incident:core:modules|refused:vendor-kit"]);
  for (const t of tasks) expect(t).toMatchObject({ status: "open", assignee_agent_id: steward });
  const library = tasks.find((t) => t.marker.endsWith("refused:library"));
  expect(library?.title).toBe("The local module library is refused at load");
  // The exact fix: the loader's own reason, and the one way a local module's files change (a reviewed change that pins it).
  expect(library?.body).toContain("set `core: ^2.0.0` in its manifest.yaml");
  expect(library?.body).toContain("library_change");
  expect(library?.body).toContain("does not run until such a change pins it");
  expect(tasks.find((t) => t.marker.endsWith("refused:vendor-kit"))?.body).toContain("Tell the owner");
  const velocity = tasks.find((t) => t.marker.endsWith("next-api:velocity"));
  expect(velocity?.title).toBe("The local module velocity will be refused after the update to core-2026.12.11");
  expect(velocity?.body).toContain("provides module API 3.0.0");
  expect(velocity?.body).toContain("set `core: ^3.0.0`");
  // A repeat pass is nothing new.
  await check({ next });
  expect((await open()).length).toBe(4);
  expect((await w.db.owner.pool.query("select count(*)::int as n from core.comments where workspace_id = $1 and kind = 'notice'", [w.ws])).rows[0]?.n).toBe(0);

  // The library is fixed (a reviewed change pinned it and it loads); velocity's range now covers the next API; the third-party
  // module is turned off; the reserved name is renamed. Each incident closes on the next pass.
  await owner("update core.modules set state = 'loaded', why = null where workspace_id = $1 and name in ('library', 'probe')");
  await owner("update core.modules set enabled = false where workspace_id = $1 and name = 'vendor-kit'");
  await check({ next, added: [{ name: "velocity", tier: "local", core: "^2.0.0 || ^3.0.0" }] });
  tasks = await open();
  expect(tasks.map((t) => t.status)).toEqual(["done", "done", "done", "done"]);
  // Not a page: none of this reached the owner.
  expect((await w.db.owner.pool.query("select count(*)::int as n from events.log where workspace_id = $1 and kind = 'notice.owner'", [w.ws])).rows[0]?.n).toBe(0);
});
