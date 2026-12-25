import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSandbox, devSandbox } from "../../src/modhost/index.ts";
import { checkMissingSkills, checkNextRelease, checkRefusedModules, type AddedModule, type NextRelease } from "../../src/lifecycle/index.ts";
import { createAgent, type IncidentPort } from "../../src/work/index.ts";
import { world } from "../fixture.ts";
import { fixtures, hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
const extra: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of extra.splice(0)) await c.close();
  await h?.close();
  h = undefined;
});

// The probe module (a worker and its tools) alone in its own official folder, with optional extra manifest text.
function probeDir(manifestExtra = ""): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-probe-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  if (manifestExtra) appendFileSync(join(root, "probe", "manifest.yaml"), manifestExtra);
  return root;
}

// The owner turns a module (the probe) on or off in settings, as the board does.
async function save(w: HostWorld, on: boolean, module = "probe") {
  const subject = { kind: "module" as const, module };
  const cur = (await w.core.settings.read(w.ws, [subject]))[0];
  const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
  if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
}

// A module revision whose code went live but whose follow-up steps (apps, bindings, tools) failed is finished by the next
// converge pass: its digest already runs, so it is not published a second time.
test("a revision whose follow-up step failed once is finished by the next converge", async () => {
  h = await hostWorld({ dirs: { official: probeDir() } });
  const w = h;
  await save(w, false);
  await until("the module stops", async () => (w.host.registry.modules.has("probe") ? undefined : true));

  // The bindings step reads the saved accounts: with that table away, the revision's code goes live and the step throws.
  await w.db.owner.pool.query("alter table core.connection_accounts rename to connection_accounts_away");
  let back = false;
  const restore = async () => {
    if (!back) await w.db.owner.pool.query("alter table core.connection_accounts_away rename to connection_accounts");
    back = true;
  };
  try {
    await save(w, true);
    await until("the revision's code is live", async () => (w.host.registry.modules.has("probe") ? true : undefined));
    // sleep: past the failed pass, which retries only after its delay, so no state shows it has run
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    await restore();
  }

  // The same digest already runs; the next pass finishes the steps and reports the module.
  expect(await w.host.converge()).toEqual({ changed: ["probe"], retry: false });
  expect(await w.host.converge()).toEqual({ changed: [], retry: false });
}, 60_000);

// The host's sandbox with a slow start: a launch `held` picks (by its worker's number) waits for the gate file before it connects.
function slowSandbox(held: (worker: string) => boolean, gate: string): NonNullable<Parameters<typeof hostWorld>[0]>["sandbox"] {
  const detected = detectSandbox();
  const base = "sandbox" in detected ? detected.sandbox : devSandbox();
  return {
    ...base,
    spawnArgs: (r: Parameters<typeof base.spawnArgs>[0]) => {
      const spawned = base.spawnArgs(r);
      if (!held(r.rw?.[0]?.from.split("/").pop() ?? "")) return spawned;
      return {
        argv: ["/bin/sh", "-c", 'while [ ! -e "$1" ]; do sleep 0.02; done; shift; exec "$@"', "sh", gate, ...spawned.argv],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...spawned.env },
      };
    },
  };
}

// A start where one module's code cannot load starts the shared worker once more without it. On a slow host that second
// worker is late: nothing runs yet that it could replace, so the start routes it and calls wait, rather than refusing
// every module beside it and failing the start (which restarts the kernel, on the same slow host).
test("a worker that is late at a start refuses no module that loads, and the module that cannot load is still refused", async () => {
  const root = probeDir();
  mkdirSync(join(root, "broke", "src"), { recursive: true });
  writeFileSync(
    join(root, "broke", "manifest.yaml"),
    "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: broke\ntitle: Broke\ndescription: A module whose code cannot load.\nworker: { entry: src/main.ts }\nconnections:\n  broke:\n    transport: { kind: worker }\n    tools: { read: [look] }\n",
  );
  writeFileSync(join(root, "broke", "src", "main.ts"), 'throw new Error("cannot load");\n');
  const gate = join(mkdtempSync(join(tmpdir(), "ahq-late-")), "open");
  // The second worker connects only after the start has stopped waiting for it.
  h = await hostWorld({ dirs: { official: root }, sandbox: slowSandbox((n) => n === "1", gate), livenessMs: 2_000 });
  const w = h;
  expect([...w.host.registry.refused.keys()]).toEqual(["broke"]);
  expect(w.host.registry.refused.get("broke")).toContain("cannot load");
  expect(await w.q("select status, problem from core.connections where name = 'probe'")).toEqual([{ status: "connected", problem: null }]);
  expect(await w.q("select 1 from events.log where workspace_id = $1 and kind = 'connection.status' and body->>'module' = 'probe' and body->>'status' = 'problem'", [w.ws])).toEqual([]);
  writeFileSync(gate, "");
  await until("the late worker answers", async () => "ok" in (await probe(w, [])), 40_000);
}, 90_000);

// A worker silent too long before it connects is killed and started again; the start's question went with the first one.
test("a worker restarted before it answered the start is asked again, and its module is not refused", async () => {
  const gate = join(mkdtempSync(join(tmpdir(), "ahq-late-")), "open");
  let launches = 0;
  // The first worker's first process (its arguments are made twice before it runs) never connects.
  h = await hostWorld({ dirs: { official: probeDir() }, sandbox: slowSandbox((n) => n === "0" && ++launches <= 2, gate), livenessMs: 2_000 });
  expect([...h.host.registry.refused.keys()]).toEqual([]);
  expect(await probe(h, [])).toEqual({ ok: true, value: [] });
}, 60_000);

// The start tries a module that failed once more: what stands is how the last try ended, so a passing fault never fails the start.
test("a module whose first publish fails at a start and whose second succeeds is live, and the start stands", async () => {
  h = await hostWorld({ dirs: { official: probeDir() } });
  const w = h;
  // A sequence keeps its count when the failed publish rolls back, so the trigger refuses the first write only.
  await w.db.owner.pool.query(`create sequence public.publish_faults;
    create function public.fail_once() returns trigger language plpgsql security definer as $$ begin
      if new.name = 'probe' and nextval('public.publish_faults') = 1 then raise exception 'a passing fault'; end if; return new; end $$;
    create trigger fail_once before insert or update on core.modules for each row execute function public.fail_once()`);
  const again = await w.restart();
  extra.push(again);
  expect((await w.db.owner.pool.query("select last_value::int as n from public.publish_faults")).rows[0]?.n).toBeGreaterThan(1);
  expect(again.modules?.registry.modules.has("probe")).toBe(true);
}, 60_000);

// A module that declares a board page: when its code is staged (at start, turned on, or a new revision), the module host
// refuses it unless it serves `page:<id>`, so a page can't go live that 502s in its frame.
test("a module declaring a page nothing serves is refused when its code is staged, at start as live; one that serves it stages", async () => {
  const root = probeDir(`pages:\n  probe: { title: Probe, icon: list, order: 10, connection: probe, tools: [peek] }\n`);
  h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000 });
  const w = h;
  expect(w.host.registry.modules.has("probe")).toBe(false);
  expect(w.host.registry.refused.get("probe")).toContain("serves no page:probe");
  expect((await w.q("select state from core.modules where name = 'probe'"))[0]?.state).toBe("refused");

  const main = join(root, "probe", "src", "main.ts");
  writeFileSync(main, readFileSync(main, "utf8").replace("ops: { source:", 'ops: { page: () => ({ contents: [{ uri: "ui://probe/page", mimeType: "text/html;profile=mcp-app", text: "<p>probe</p>" }] }), source:'));
  const fixed = await w.restart();
  extra.push(fixed);
  const host = fixed.modules;
  const fm = host?.registry.modules.get("probe");
  if (!host || !fm) throw new Error("the probe module did not load");
  // Turned off, then staged again as a publish stages it.
  const { bundle: _c, ...fixedBare } = fm;
  const down = await host.workers.stage([fixedBare]);
  expect(down.refused.size).toBe(0);
  await down.commit(new Set(["probe"]));
  const up = await host.workers.stage([fm]);
  expect(up.refused.size).toBe(0);
  await up.abort();
}, 90_000);

test("the owner turns a running module off and on again, its code, tools and subscriptions following without a restart, and a module off at start starts when the owner turns it on", async () => {
  h = await hostWorld({ dirs: { official: probeDir(`subscribes:\n  probe: { handler: on_note, filter: { resource: "*", kind: [note] } }\n`) }, livenessMs: 30_000 });
  const w = h;
  const state = async () => ({
    loaded: w.host.registry.modules.has("probe"),
    worker: w.host.workers.workerOf("probe") ?? null,
    tools: (await w.q("select count(*)::int as n from core.tools where workspace_id = $1 and connection = 'probe'", [w.ws]))[0]?.n,
    subs: (await w.q("select handler from core.subscriptions where workspace_id = $1 and module = 'probe'", [w.ws])).map((r) => r.handler),
  });
  const on = { loaded: true, worker: "official", subs: ["on_note"] };
  expect(await state()).toMatchObject(on);
  expect((await state()).tools).toBeGreaterThan(0);

  await save(w, false);
  await until("the module stops", async () => {
    const s = await state();
    return !s.loaded && s.worker === null && s.tools === 0 && s.subs.length === 0;
  });
  expect(await probe(w, [])).toMatchObject({ error: "refused" });

  await save(w, true);
  await until("the module starts again", async () => {
    const s = await state();
    return s.loaded && s.worker === "official" && s.tools > 0 && s.subs.length === 1;
  });
  expect(await probe(w, [])).toMatchObject({ ok: true });

  // A module off at start starts when the owner turns it on: the first kernel's off is what the next start finds.
  const subject = { kind: "module" as const, module: "probe" };
  await save(w, false);
  await until("the module stops", async () => !w.host.registry.modules.has("probe"));
  // The next start finds it off: its code is never read into the registry.
  const second = await w.restart();
  extra.push(second);
  const host = second.modules;
  if (!host) throw new Error("the module host did not start");
  expect(host.registry.modules.has("probe")).toBe(false);
  const now = (await second.settings.read(w.ws, [subject]))[0];
  await second.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: true }, base: now?.rev ?? 0 }], "board");
  const subs = async () => (await w.q("select handler from core.subscriptions where workspace_id = $1 and module = 'probe'", [w.ws])).map((x) => x.handler);
  await until("the module starts", async () => host.workers.workerOf("probe") === "official" && host.registry.modules.has("probe") && (await subs()).length === 1);
  const r = await host.workers.invoke("probe", "tool:probe.run", { steps: [] }, 10_000, { bound: { connection: "probe", account: "default" } });
  expect(r).toMatchObject({ ok: true });
  expect(await subs()).toEqual(["on_note"]);
}, 90_000);

// 2026-12-23: turning on the browser on a clean server saved the switch and started nothing until the kernel next restarted.
test("a module with a service of its own, off at start, runs once turned on, and the updater hears of it at once", async () => {
  const enabled: string[][] = [];
  let broken = true;
  const root = mkdtempSync(join(tmpdir(), "ahq-browser-"));
  cpSync(new URL("../../modules/browser", import.meta.url).pathname, join(root, "browser"), { recursive: true });
  h = await hostWorld({
    dirs: { official: root },
    updater: { status: async () => ({}), config: async (c) => (enabled.push(c.foreign_enabled), broken && c.foreign_enabled.length ? { revision: c.revision, state: "failed", detail: "its image could not be pulled" } : { revision: c.revision, state: "applied" }) },
  });
  const w = h;
  await until("the updater has the first state", async () => enabled.length > 0 || undefined);
  expect(w.host.registry.modules.has("browser")).toBe(false);
  await save(w, true, "browser");
  await until("the updater is told to run it", async () => enabled.at(-1)?.includes("browser") || undefined);
  expect(w.host.registry.modules.has("browser")).toBe(true);
  // A service that can't start is said once, however often it is tried again.
  const alerts = async () => (await w.q("select body->>'text' as text from events.log where workspace_id = $1 and source = 'core' and source_id like 'host-failed:%'", [w.ws])).map((r) => r.text);
  await until("the owner is told", async () => (await alerts()).length > 0 || undefined);
  const tries = enabled.length;
  await w.q("select pg_notify('core_settings', $1)", [w.ws]);
  await until("it is tried again", async () => enabled.length > tries || undefined);
  broken = false;
  await w.q("select pg_notify('core_settings', $1)", [w.ws]);
  const failed = enabled.length;
  await until("it is taken", async () => enabled.length > failed || undefined);
  expect(await alerts()).toEqual([expect.stringContaining("its image could not be pulled")]);
}, 60_000);

// 2026-12-10: core-2026.12.10.22 moved the module API to 2 and refused the instance's `library` module (its manifest said
// `core: ^1.0.0`), which only reached the owner's digest as an fyi. A local module the core refuses, or that the release waiting
// to install would refuse, is now the fleet's incident with its fix, closed once it loads and fits.
const fresh = sharedWorld(() => world());

test("a refused local module, and one the waiting release would refuse, are the settler's incidents until fixed", async () => {
  const w = await fresh();
  const steward = await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const run: IncidentPort = (_ws, fn) => w.tx(fn);
  const owner = (sql: string, p: unknown[] = []) => w.db.owner.pool.query(sql, [w.ws, ...p]);
  const stale = "core: this module works with module API ^1.0.0, and this AidenHQ provides 2.3.0: once the module works with module API 2, set `core: ^2.0.0` in its manifest.yaml";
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
  const next: NextRelease = { release: "core-2026.12.11", api: "5.0.0" };
  const refusals = () => checkRefusedModules({ store: w.core.store, ws: w.ws, run });
  const waiting = (added: AddedModule[] | undefined, n: NextRelease | null = next, running?: string | null) =>
    checkNextRelease({ ws: w.ws, run, added, next: n ?? undefined, running });
  const velocity: AddedModule = { name: "velocity", tier: "local", core: "^3.0.0" };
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
  expect(ahead?.body).toContain("provides module API 5.0.0");
  // A range the running kernel still loads: it can be pinned before the update.
  expect(ahead?.body).toContain("set `core: ^3.0.0 || ^5.0.0`");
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
  await waiting([{ ...velocity, core: "^3.0.0 || ^5.0.0" }]);
  all = await tasks();
  expect(all.map((t) => t.status)).toEqual(["done", "done"]);
  // The same refusal, word for word, coming back after the fix is a new task, not a replay of the closed one.
  await owner("update core.modules set state = 'refused', why = $2 where workspace_id = $1 and name = 'library'", [stale]);
  await refusals();
  expect((await tasks()).filter((t) => t.marker.endsWith("refused:library")).map((t) => t.status)).toEqual(["done", "open"]);
  // A range that names the new major at a later minor still misses it: the fix keeps the running major's terms.
  const later: AddedModule = { name: "later", tier: "local", core: "^3.0.0 || ^5.1.0" };
  await waiting([later]);
  expect((await tasks()).find((t) => t.marker.endsWith("next-api:later") && t.status === "open")?.body).toContain("set `core: ^3.0.0 || ^5.0.0`");
  // A range for the major just before the new one still loads there, through its translation: nothing to fix ahead.
  await waiting([later, { name: "previous", tier: "local", core: "^3.0.0 || ^4.0.0" }]);
  expect((await tasks()).filter((t) => t.marker.endsWith("next-api:previous"))).toEqual([]);
  // A release within the running major never refuses a module that loads now.
  await waiting([later, { name: "minor", tier: "local", core: "^3.1.0" }], { release: "core-2026.12.12", api: "3.0.0" });
  expect((await tasks()).filter((t) => t.marker.includes("next-api:") && t.status === "open")).toEqual([]);
  // The local modules never reached the owner.
  expect((await news()).length).toBe(2);
});

test("a next-release module incident resolves only on positive evidence: a covering range or the recorded release running", async () => {
  const w = await fresh();
  await w.tx((x) => createAgent(x, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  const run: IncidentPort = (_ws, fn) => w.tx(fn);
  const velocity: AddedModule = { name: "velocity", tier: "local", core: "^1.0.0" };
  const next: NextRelease = { release: "core-2026.12.11.5", api: "5.0.0" };
  const waiting = (added: AddedModule[] | undefined, n: NextRelease | null = next, running?: string | null) =>
    checkNextRelease({ ws: w.ws, run, added, next: n ?? undefined, running });
  const rows = async () =>
    (await w.db.owner.pool.query(
      `select t.number, t.status, fx.result->'facts' as facts from core.tasks t
         join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
         join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
        where t.workspace_id = $1 and m.marker = 'incident:core:modules|next-api:velocity' order by t.number`,
      [w.ws],
    )).rows;

  await waiting([velocity]);
  const first = await rows();
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ status: "open", facts: { release: next.release } });

  // A check naming no release, or with no next, leaves the incident untouched; the next naming check is a repeat pass, no new task.
  await waiting([velocity], null);
  expect(await rows()).toEqual(first);
  await waiting([velocity]);
  expect(await rows()).toEqual(first);

  // An unavailable module list, or one omitting the module, leaves the incident open.
  await waiting(undefined);
  expect(await rows()).toEqual(first);
  await waiting(undefined, null);
  expect(await rows()).toEqual(first);
  await waiting([]);
  expect(await rows()).toEqual(first);
  await waiting([{ name: "other", tier: "local", core: "^1.0.0" }]);
  expect(await rows()).toEqual(first);

  // A newer waiting release within the running major wants nothing; only positive confirmation closes the incident:
  // the recorded release runs now, not an older release, a dev build, or no running release.
  const later: NextRelease = { release: "core-2026.12.12", api: "3.0.0" };
  await waiting([velocity], later, "core-2026.12.11.4");
  expect(await rows()).toEqual(first);
  await waiting([velocity], later, "dev-abcdef123456");
  expect(await rows()).toEqual(first);
  await waiting([velocity], later, null);
  expect(await rows()).toEqual(first);
  await waiting([velocity], later, next.release);
  expect((await rows()).map((r) => r.status)).toEqual(["done"]);

  // The recorded release running closes it even when no newer release is waiting, or the module list is unavailable.
  await waiting([velocity]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "open"]);
  await waiting([velocity], null, "core-2026.12.11.4");
  expect((await rows()).map((r) => r.status)).toEqual(["done", "open"]);
  await waiting([velocity], null, next.release);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done"]);
  await waiting([velocity]);
  await waiting(undefined, null, next.release);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done"]);

  // An incident opened by the previous version recorded no release fact: a naming check refreshes it, so the running release can close it.
  await waiting([velocity]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "open"]);
  await w.db.owner.pool.query(
    `update core.effects fx set result = jsonb_set(fx.result, '{facts}', '{}'::jsonb)
      where fx.workspace_id = $1 and fx.effect_key = 'incident-task:' || (
        select t.id::text from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
         where t.workspace_id = $1 and m.marker = 'incident:core:modules|next-api:velocity' and t.status = 'open' order by t.created_at desc limit 1)`,
    [w.ws],
  );
  expect((await rows()).at(-1)).toMatchObject({ status: "open", facts: {} });
  await waiting([velocity], null, next.release);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "open"]);
  await waiting([velocity]);
  expect((await rows()).at(-1)).toMatchObject({ status: "open", facts: { release: next.release } });
  await waiting([velocity], null, next.release);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "done"]);

  // A range for the previous major, which still loads through its translation, closes an open incident, as does a direct cover.
  await waiting([velocity]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "done", "open"]);
  await waiting([{ ...velocity, core: "^1.0.0 || ^4.0.0" }]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "done", "done"]);
  await waiting([velocity]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "done", "done", "open"]);
  await waiting([{ ...velocity, core: "^1.0.0 || ^5.0.0" }]);
  expect((await rows()).map((r) => r.status)).toEqual(["done", "done", "done", "done", "done", "done"]);
});

test("a module's tools are written as declared, again unchanged by the next start, and a tool it drops goes", async () => {
  h = await hostWorld({ dirs: { official: probeDir() } });
  const w = h;
  const rows = async () => w.q("select tool, access, signs, review, sends, fenced, owner_actions from core.tools where workspace_id = $1 and connection = 'probe' order by tool", [w.ws]);
  const first = await rows();
  expect(first.map((r) => [r.tool, r.access])).toEqual([["forward", "write"], ["guarded", "read"], ["hidden", "read"], ["note", "write"], ["peek", "read"], ["run", "read"]]);
  expect(first.find((r) => r.tool === "note")).toMatchObject({ review: "ai", sends: { none: "a test write with no message text" }, fenced: true, owner_actions: [] });
  expect(first.find((r) => r.tool === "forward")?.sends).toEqual({ refuse: "forwarding is not offered" });
  expect(first.find((r) => r.tool === "peek")?.sends).toBeNull();
  // A stale row, then the next start: the declared rows are as before and the one the module no longer declares is gone.
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'probe', 'dropped', 'read')", [w.ws]);
  await w.q("update core.tools set review = 'none' where workspace_id = $1 and connection = 'probe' and tool = 'note'", [w.ws]);
  const again = await w.restart();
  extra.push(again);
  expect(await rows()).toEqual(first);
});

test("a local module listing a skill no module has still loads without it, and is the settler's incident", async () => {
  const local = mkdtempSync(join(tmpdir(), "ahq-local-"));
  mkdirSync(join(local, "notes", "agents", "note-bot"), { recursive: true });
  writeFileSync(join(local, "notes", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: notes\ntitle: Notes\ndescription: Notes.\nagents:\n  note-bot:\n    name: Notes\n    skills: [gone.skill, also.optional?]\n");
  writeFileSync(join(local, "notes", "agents", "note-bot", "AGENTS.md"), "Keep notes.\n");
  h = await hostWorld({ dirs: { official: probeDir(), local } });
  const w = h;
  expect(await w.q("select state, why from core.modules where name = 'notes'")).toEqual([{ state: "loaded", why: null }]);
  expect(await w.q("select skills from core.agents where key = 'note-bot'")).toEqual([{ skills: [] }]);
  await checkMissingSkills({ store: w.core.store, ws: w.ws, run: w.core.incidents, modules: w.host.registry.modules.values(), skills: w.host.skills() });
  const [task] = await w.q("select t.title, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where m.marker = 'incident:core:modules|skills:notes'");
  expect(task?.title).toBe("The local module notes lists a skill no module has");
  expect(String(task?.body)).toContain("note-bot: gone.skill.");
}, 60_000);
