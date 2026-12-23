import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutoverPart, census, importModuleStores, pgDumpSchema, postReport, type ModuleImports, type StepCtx } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { syncRoutineSubscription, Selector } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";

setDefaultTimeout(30_000);
const INTAKE = "data/modules/intake/intake/intake.db";

let open: { w: World; mini: LegacyMini } | undefined;
afterEach(async () => {
  open?.mini.close();
  await open?.w.close();
  open = undefined;
});

type Call = { module: string; input: { files: { rel: string; path: string }[]; idmap: { tasks: Record<string, string>; agents: Record<string, string> } } };

// A module host that answers `legacy_import` with a scripted result, recording what the op was handed.
async function setup(result: unknown, extra: string[] = []) {
  const w = await world({ parts: { cutover: cutoverPart } });
  const mini = buildLegacyMini({ stores: [INTAKE, ...extra] });
  mini.insert(INTAKE, "meta", { k: "cursor", v: "7" });
  open = { w, mini };
  const dir = mkdtempSync(join(tmpdir(), "legacy-stage-"));
  const calls: Call[] = [];
  const seen: string[][] = [];
  const modules: ModuleImports = {
    modules: () => [],
    files: (m) => (m === "intake" ? [INTAKE] : undefined),
    warehouse: () => ({}),
    stage: (m) => (m === "intake" ? { dir, at: "/legacy" } : undefined),
    invoke: async (module, input) => {
      calls.push({ module, input: input as Call["input"] });
      // What the worker sees: only the tables the module owns, with their rows, WAL data included.
      const db = new DatabaseSync(join(dir, module, INTAKE), { readOnly: true });
      seen.push(db.prepare("select name from sqlite_master where type = 'table' order by name").all().map((r) => String(r.name)));
      seen.push(db.prepare("select k from meta").all().map((r) => String(r.k)));
      db.close();
      return { ok: true, value: result };
    },
  };
  const agent = await w.agent("ada");
  const task = await w.task(agent);
  await w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2), ($1, 'agent', 'pc-ada', $3)", [w.ws, task, agent]);
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'mail', 'intake', 'src_mail', now()) on conflict do nothing", [w.ws]);
  const ctx: StepCtx = { store: w.core.store, owner: w.db.owner, ws: w.ws, src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: w.db.url }, stage: "tail", now: () => new Date(), dumpSchema: pgDumpSchema, settings: createSettings(w.core.store, NO_MODULES), modules };
  return { w, mini, ctx, calls, seen, dir, task, agent };
}

const RESULT = {
  counts: { pending: { read: 3, carried: 2, skipped: { "refs not readable": 1 } }, outbox: { read: 1, carried: 1 } },
  cursors: [{ source: "mail", account: "a@x.test", scope: "inbox", cursor: { kind: "token", token: "h1" }, liveSince: "2026-11-01T00:00:00Z", everyMs: 60_000, historyDays: 7, retire: "keep" }],
  dropped: [{ table: "counts", why: "derived tallies" }],
  notes: ["an input the cutover did not stage"],
  obligations: [{ legacyRef: "p1", key: "pending:p1", state: "pending.queued", file: INTAKE }, { legacyRef: "o1", key: "outbox:o1", state: "outbox", file: INTAKE }],
};

describe("cutover module imports", () => {
  test("a module's legacy import is staged, run with the id maps, and its result carried", async () => {
    const s = await setup(RESULT);
    const counts = await importModuleStores(s.ctx);
    expect(counts).toEqual({
      legacy: 4,
      imported: 3,
      dropped: { "intake.pending: refs not readable": 1, "intake.counts": 1 },
      kinds: { "intake.pending": { legacy: 3, imported: 2, dropped: { "refs not readable": 1 } }, "intake.outbox": { legacy: 1, imported: 1, dropped: {} } },
    });
    const [call] = s.calls;
    expect(call?.module).toBe("intake");
    expect(call?.input.files).toEqual([{ rel: INTAKE, path: `/legacy/intake/${INTAKE}` }]);
    expect(call?.input.idmap.tasks["pc-task"]).toBe(s.task);
    expect(call?.input.idmap.agents["pc-ada"]).toBe(s.agent);
    // The file was there while the op ran, and the staging is gone after.
    expect(s.seen[0]).toContain("meta");
    expect(s.seen[0]).toContain("markers");
    expect(s.seen[1]).toEqual(["cursor"]);
    expect(existsSync(join(s.dir, "intake"))).toBe(false);
    const [acct] = await s.w.q("select live, live_since from core.source_accounts where source = 'mail'");
    expect(acct.live).toBe(false);
    const [scope] = await s.w.q("select state, live, next_at from core.source_scopes where source = 'mail'");
    expect([scope.state, scope.live]).toEqual(["live", { kind: "token", token: "h1" }]);
    expect((await s.w.q("select disposition, legacy_state, store from cutover.obligations where key like 'import:module:intake:%' order by key")).map((r) => [r.disposition, r.legacy_state, r.store])).toEqual([["module", "outbox", INTAKE], ["module", "pending.queued", INTAKE]]);
    expect((await s.w.q("select why from cutover.report where kind = 'module-table'"))[0].why).toBe("dropped: derived tallies");
    // A note is listed apart, so it never reads as a dropped table.
    expect((await s.w.q("select why from cutover.report where kind = 'module-note'"))[0].why).toBe("an input the cutover did not stage");
  });

  test("legacy state imports and re-imports idempotently", async () => {
    const s = await setup(RESULT);
    await importModuleStores(s.ctx);
    const rows = async () => (await s.w.q("select (select count(*)::int from cutover.obligations) o, (select count(*)::int from core.source_scopes) s, (select count(*)::int from core.source_accounts) a, (select count(*)::int from cutover.report) r"))[0];
    const first = await rows();
    await importModuleStores(s.ctx);
    expect(await rows()).toEqual(first);
    expect(s.calls).toHaveLength(2);
  });

  test("an empty source keeps a feed scope's cursor; a scope that walks history starts over", async () => {
    const s = await setup({ ...RESULT, cursors: [
      { ...RESULT.cursors[0], scope: "feed", historyDays: 0 },
      { ...RESULT.cursors[0], scope: "inbox", historyDays: 7 },
    ] });
    // The applied schema holds a data table with no rows: nothing of the source was carried.
    await s.w.db.owner.pool.query("create schema src_mail; create table src_mail.message (id text primary key); grant usage on schema src_mail to aidenhq_app; grant select on src_mail.message to aidenhq_app");
    await importModuleStores(s.ctx);
    const scopes = await s.w.q("select scope, state, live from core.source_scopes order by scope");
    expect(scopes.map((r) => [r.scope, r.state])).toEqual([["feed", "live"], ["inbox", "starting"]]);
    expect(scopes[0].live).toEqual({ kind: "token", token: "h1" });
    expect(scopes[1].live).toBeNull();
  });

  test("a source one of whose tables stayed behind reads its history again, though its other tables came", async () => {
    const s = await setup({ ...RESULT, cursors: [{ ...RESULT.cursors[0], scope: "inbox", historyDays: 7 }] });
    await s.w.db.owner.pool.query("create schema src_mail; create table src_mail.message (id text primary key); insert into src_mail.message values ('m1'); grant usage on schema src_mail to aidenhq_app; grant select on src_mail.message to aidenhq_app");
    await s.w.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'left_behind', 'tail.warehouse: src_mail.thread', 'broke', 'tail')", [s.w.ws]);
    await importModuleStores(s.ctx);
    expect((await s.w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["starting"]);
  });

  const left = (s: { w: { q: (sql: string) => Promise<Record<string, unknown>[]> } }) => s.w.q("select ref, why from cutover.report where kind = 'left_behind' order by ref");

  test("a module that fails is left behind by name, tried twice, and the move goes on", async () => {
    let tries = 0;
    const s = await setup(RESULT);
    s.ctx.modules = { ...s.ctx.modules!, invoke: async () => (tries++, { error: "bad_input", why: "the file is not a store" }) };
    expect(await importModuleStores(s.ctx)).toEqual({ legacy: 0, imported: 0, dropped: {} });
    expect(tries).toBe(2);
    expect(await left(s)).toEqual([{ ref: "tail.modules: intake", why: "module intake's legacy import failed (bad_input): the file is not a store" }]);
  });

  test("a store whole to a module keeps its indexes, and stores named by directory are declared by directory", async () => {
    const s = await setup(RESULT);
    // A store under `data/modules/monitoring/` belongs to that module whole; a manifest names the directory.
    const APP = "data/modules/monitoring/grafana/grafana.db";
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(s.mini.root, "data/modules/monitoring/grafana"), { recursive: true });
    const db = new DatabaseSync(join(s.mini.root, APP));
    db.exec("create table notes (id integer primary key, n text); create index notes_n on notes (n); insert into notes values (1, 'a')");
    db.close();
    writeFileSync(join(s.mini.root, "data/modules/monitoring/grafana/readme.txt"), "not a store");
    const seenIdx: string[] = [];
    s.ctx.modules = {
      ...s.ctx.modules!,
      modules: () => [],
      files: (m) => (m === "intake" ? [INTAKE] : m === "monitoring" ? ["data/modules/monitoring/"] : undefined),
      stage: (m) => ({ dir: s.dir, at: "/legacy" }),
      invoke: async (module, input) => {
        if (module === "monitoring") {
          const f = z.object({ files: z.array(z.object({ rel: z.string() })) }).parse(input).files[0];
          const d = new DatabaseSync(join(s.dir, module, f?.rel ?? ""), { readOnly: true });
          seenIdx.push(...d.prepare("select name from sqlite_master where type = 'index' and name = 'notes_n'").all().map((r) => String(r.name)));
          d.close();
        }
        return { ok: true, value: { counts: {} } };
      },
    };
    await importModuleStores(s.ctx);
    expect(seenIdx).toEqual(["notes_n"]);
  });

  test("a legacy warehouse table a module claims is missing: it is left behind when legacy's source was set up, and not when it never was", async () => {
    const s = await setup(RESULT);
    s.ctx.modules = { ...s.ctx.modules!, warehouse: () => ({ intake: ["src_gone.verdict"] }) };
    // Legacy never set the source up: there is nothing to have lost.
    await importModuleStores(s.ctx);
    await s.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'gone', 'intake', 'src_gone', now())", [s.w.ws]);
    // A schema provisioned before the source's writer ever ran is empty: nothing to have lost either.
    await s.w.db.owner.pool.query("create schema src_gone");
    await importModuleStores(s.ctx);
    await s.w.db.owner.pool.query("create table src_gone.finding (id text primary key)");
    await importModuleStores(s.ctx);
    expect(String((await left(s))[0]?.why)).toContain("module intake's legacy source src_gone.verdict is missing from legacy's warehouse, whose src_gone schema holds the source's other tables");
  });

  test("module stores with no module host stop the import", async () => {
    const s = await setup(RESULT);
    delete s.ctx.modules;
    await expect(importModuleStores(s.ctx)).rejects.toThrow("no module host");
  });

  test("a store its module declares no importer for is left behind", async () => {
    const s = await setup(RESULT);
    s.ctx.modules = { ...s.ctx.modules!, files: () => [] };
    await importModuleStores(s.ctx);
    expect(String((await left(s))[0]?.why)).toContain("declares no legacy_import");
  });

  test("a store or directory a loaded module declares that legacy lacks is listed, one row each, and the move goes on", async () => {
    const s = await setup(RESULT);
    s.ctx.modules = {
      ...s.ctx.modules!,
      modules: () => ["intake", "ship", "monitoring"],
      stage: () => ({ dir: s.dir, at: "/legacy" }),
      invoke: async () => ({ ok: true, value: { counts: {} } }),
      files: (m) => (m === "intake" ? [INTAKE] : m === "ship" ? ["data/modules/ship/ship/state.json"] : m === "monitoring" ? ["data/modules/monitoring/"] : undefined),
    };
    await importModuleStores(s.ctx);
    const rows = async () => (await s.w.q("select ref, why from cutover.report where kind = 'source-absent' order by ref")).map((r) => [r.ref, r.why]);
    const why = (m: string) => `module ${m} declares it; legacy has no data for it, so nothing was imported`;
    expect(await rows()).toEqual([["data/modules/monitoring/", why("monitoring")], ["data/modules/ship/ship/state.json", why("ship")]]);
    // The owner's post names the kind in words.
    expect(await postReport(s.w.core.store)).toContain("2 module sources legacy had no data for");
    // An empty directory holds no data either; a repeat lists the same rows, and a source restored since is no longer listed.
    mkdirSync(join(s.mini.root, "data/modules/monitoring"), { recursive: true });
    await importModuleStores(s.ctx);
    expect(await rows()).toHaveLength(2);
    mkdirSync(join(s.mini.root, "data/modules/ship/ship"), { recursive: true });
    writeFileSync(join(s.mini.root, "data/modules/ship/ship/state.json"), "{}");
    await importModuleStores(s.ctx);
    expect(await rows()).toEqual([["data/modules/monitoring/", why("monitoring")]]);
  });

  test("a cursor for another module's source is refused", async () => {
    const s = await setup(RESULT);
    await s.w.q("update core.source_schemas set module = 'other' where source = 'mail'");
    await importModuleStores(s.ctx);
    expect(String((await left(s))[0]?.why)).toContain("belongs to other");
    expect(existsSync(join(s.dir, "intake"))).toBe(false);
  });

  test("a store handed to a module that declares no legacy_import fails the census", async () => {
    const s = await setup(RESULT);
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [] : [INTAKE]) });
    expect(found.unclassified).toContainEqual({ store: INTAKE, table: "legacy_import:intake" });
    expect((await census(s.ctx.src, { declares: () => [INTAKE] })).unclassified.filter((u) => u.table.startsWith("legacy_import:"))).toEqual([]);
  });

  test("a module's JSON state file is census-checked and staged as it is for the module that declares it", async () => {
    const s = await setup(RESULT);
    const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
    const put = (rel: string, text: string) => {
      mkdirSync(join(s.mini.root, rel, ".."), { recursive: true });
      writeFileSync(join(s.mini.root, rel), text);
    };
    put("data/modules/ship/ship/state.json", '{"records":{}}');
    put("data/modules/fleet-steward/steward/state.json", "{}");
    put("data/modules/other/other/state.json", "{}");
    const STEWARD = "data/modules/fleet-steward/steward/state.json";
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [INTAKE] : m === "fleet-steward" ? [STEWARD] : undefined) });
    // Ship owns its file and declares nothing; the Steward declares its own; an unmapped one is archived.
    expect(found.unclassified).toContainEqual({ store: "data/modules/ship/ship/state.json", table: "legacy_import:ship" });
    expect(found.archive).toContainEqual({ rel: "data/modules/other/" });
    expect(found.unclassified.filter((u) => u.store.includes("fleet-steward"))).toEqual([]);
    const staged: string[] = [];
    s.ctx.modules = {
      ...s.ctx.modules!,
      modules: () => [],
      files: (m) => (m === "intake" ? [INTAKE] : m === "ship" ? ["data/modules/ship/ship/state.json"] : m === "fleet-steward" ? [STEWARD] : undefined),
      stage: () => ({ dir: s.dir, at: "/legacy" }),
      invoke: async (module, input) => {
        if (module === "ship") staged.push(readFileSync(join(s.dir, module, "data/modules/ship/ship/state.json"), "utf8"));
        if (module === "fleet-steward") staged.push(readFileSync(join(s.dir, module, STEWARD), "utf8"));
        void input;
        return { ok: true, value: { counts: {} } };
      },
    };
    await importModuleStores(s.ctx);
    expect(staged.sort()).toEqual(['{"records":{}}', "{}"]);
  });

  test("ship and maintainer state is census-checked like any module's: a module with no declared import is named and left behind", async () => {
    const s = await setup(RESULT);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    for (const m of ["ship", "maintainer"]) {
      mkdirSync(join(s.mini.root, `data/modules/${m}/${m}`), { recursive: true });
      writeFileSync(join(s.mini.root, `data/modules/${m}/${m}/state.json`), "{}");
    }
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [INTAKE] : undefined) });
    expect(found.unclassified).toContainEqual({ store: "data/modules/ship/ship/state.json", table: "legacy_import:ship" });
    expect(found.unclassified).toContainEqual({ store: "data/modules/maintainer/maintainer/state.json", table: "legacy_import:maintainer" });
    const both = ["data/modules/maintainer/maintainer/state.json", "data/modules/ship/ship/state.json"];
    expect((await census(s.ctx.src, { declares: (m) => (m === "intake" ? [INTAKE] : both.filter((f) => f.includes(`/${m}/`))) })).unclassified.filter((u) => u.table.startsWith("legacy_import:"))).toEqual([]);
    await importModuleStores(s.ctx);
    expect((await left(s)).map((r) => r.ref)).toEqual(["tail.modules: maintainer", "tail.modules: ship"]);
  });

  test("the Slack store is staged whole for the Slack module, the owner's pairing with it (for the DM it was made in)", async () => {
    const SLACK = "data/modules/slack/slack-live/slack-live.sqlite";
    const s = await setup(RESULT, [SLACK]);
    s.mini.insert(SLACK, "pair_owner", { id: 1, user_id: "U0OWNER", channel: "D1", paired_at: 1 });
    s.mini.insert(SLACK, "kv", { k: "bind:C0BOUND01", v: "{}" });
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [INTAKE] : m === "slack" ? [SLACK] : undefined) });
    expect(found.unclassified.filter((u) => u.store === SLACK)).toEqual([]);
    const { DatabaseSync } = await import("node:sqlite");
    const tables: string[] = [];
    s.ctx.modules = {
      ...s.ctx.modules!,
      modules: () => [],
      files: (m) => (m === "intake" ? [INTAKE] : m === "slack" ? [SLACK] : undefined),
      stage: () => ({ dir: s.dir, at: "/legacy" }),
      invoke: async (module) => {
        if (module === "slack") {
          const db = new DatabaseSync(join(s.dir, module, SLACK), { readOnly: true });
          tables.push(...db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all().map((r) => String(r.name)));
          db.close();
        }
        return { ok: true, value: { counts: {} } };
      },
    };
    await importModuleStores(s.ctx);
    expect(tables).toContain("kv");
    expect(tables).toContain("pair_owner");
  });

  test("work a module's backlog needs is filed on its event routine as an external input of its own routine", async () => {
    const s = await setup({ ...RESULT, work: [{ agent: "ada", routine: "intake.intake-work", key: "import:judgment", body: { kind: "intake.judgment", text: "Judge." } }, { agent: "ada", routine: "intake.missing", key: "import:x", body: {} }] });
    s.ctx.work = { engine: s.w.core.engine, now: () => new Date(), attests: () => false };
    const sched = z.string().parse((await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, null, null, $4, 'intake', 'intake.intake-work', false) returning id", [s.w.ws, s.agent, JSON.stringify({ title: "Intake" }), new Date(8.64e15)]))[0]?.id);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "intake.intake-work", agent: s.agent, filter: Selector.parse({ connection: "intake", kind: ["work"] }), schedule: sched }));
    await importModuleStores(s.ctx);
    const inputs = await s.w.q("select authority, body from core.inputs where key = 'import:module:intake:ada:import:judgment'");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ authority: "external", body: { kind: "subscriber", module: "intake", body: { kind: "intake.judgment" } } });
    // Verify's history check owns the filed input and the routine task the filing made through this obligation.
    const [owed] = await s.w.q("select o.store, o.task_id::text as task, i.task_id::text as input_task from cutover.obligations o join core.inputs i on i.key = o.key where o.key = 'import:module:intake:ada:import:judgment'");
    expect(owed).toMatchObject({ store: "module:intake" });
    expect(owed?.task).toBe(owed?.input_task);
    // A routine that does not exist is listed, never thrown on; a second import files nothing again.
    expect((await s.w.q("select ref, why from cutover.report where kind = 'module-work'")).map((r) => r.ref)).toEqual(["intake:import:x"]);
    await importModuleStores(s.ctx);
    expect(await s.w.q("select 1 from core.inputs where key = 'import:module:intake:ada:import:judgment'")).toHaveLength(1);
  });

  test("a module's import never files work on another module's routine", async () => {
    const s = await setup({ ...RESULT, work: [{ agent: "ada", routine: "other.watch", key: "import:y", body: {} }] });
    s.ctx.work = { engine: s.w.core.engine, now: () => new Date(), attests: () => false };
    const sched = z.string().parse((await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, paused) values ($1, $2, $3, null, null, $4, 'other', 'other.watch', false) returning id", [s.w.ws, s.agent, JSON.stringify({ title: "Other" }), new Date(8.64e15)]))[0]?.id);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "other.watch", agent: s.agent, filter: Selector.parse({ connection: "other", kind: ["work"] }), schedule: sched }));
    await importModuleStores(s.ctx);
    expect(await s.w.q("select 1 from core.inputs where key = 'import:y'")).toHaveLength(0);
    expect((await s.w.q("select why from cutover.report where kind = 'module-work'")).map((r) => String(r.why))).toEqual(["not filed: no event routine other.watch of module intake for agent ada"]);
  });

  test("owed outbox rows of every source adapter are counted for verification", async () => {
    const s = await setup(RESULT);
    const TG = "data/modules/telegram/telegram-live/telegram-live.sqlite";
    const m = buildLegacyMini({ stores: [TG] });
    try {
      m.insert(TG, "outbox", { target: "warehouse", payload: "{}", created_at: 1, dead: 0 });
      m.insert(TG, "outbox", { target: "kernel", payload: "{}", created_at: 1, dead: 1 });
      const owed = (await census({ ...s.ctx.src, root: m.root })).obligations;
      expect(owed).toContainEqual({ store: TG, state: "outbox", count: 1 });
    } finally {
      m.close();
    }
  });
});
