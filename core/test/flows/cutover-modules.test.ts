import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { existsSync, mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { census, importModuleStores, pgDumpSchema, type ModuleImports, type StepCtx } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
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
async function setup(result: unknown) {
  const w = await world();
  const mini = buildLegacyMini({ stores: [INTAKE] });
  mini.insert(INTAKE, "meta", { k: "cursor", v: "7" });
  open = { w, mini };
  const dir = mkdtempSync(join(tmpdir(), "legacy-stage-"));
  const calls: Call[] = [];
  const seen: string[][] = [];
  const modules: ModuleImports = {
    files: (m) => (m === "intake" ? [INTAKE] : undefined),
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
  counts: { pending: 3, outbox: 1 },
  cursors: [{ source: "mail", account: "a@x.test", scope: "inbox", cursor: { kind: "token", token: "h1" }, liveSince: "2026-11-01T00:00:00Z", everyMs: 60_000, historyDays: 7, retire: "keep" }],
  dropped: [{ table: "counts", why: "derived tallies" }],
  obligations: [{ legacyRef: "p1", key: "pending:p1", state: "pending.queued", file: INTAKE }, { legacyRef: "o1", key: "outbox:o1", state: "outbox", file: INTAKE }],
};

describe("cutover module imports", () => {
  test("a module's legacy import is staged, run with the id maps, and its result carried", async () => {
    const s = await setup(RESULT);
    const counts = await importModuleStores(s.ctx);
    expect(counts).toEqual({ legacy: 4, imported: 4, dropped: { "intake.counts": 1 } });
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

  test("a module that fails stops the import by name", async () => {
    const s = await setup(RESULT);
    s.ctx.modules = { ...s.ctx.modules!, invoke: async () => ({ error: "bad_input", why: "the file is not a store" }) };
    await expect(importModuleStores(s.ctx)).rejects.toThrow("intake");
  });

  test("a store whole to a module keeps its indexes, and stores named by directory are declared by directory", async () => {
    const s = await setup(RESULT);
    // A store under `data/apps/` belongs to the apps platform whole; a manifest names the directory.
    const APP = "data/apps/crm/app.db";
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(s.mini.root, "data/apps/crm"), { recursive: true });
    const db = new DatabaseSync(join(s.mini.root, APP));
    db.exec("create table notes (id integer primary key, n text); create index notes_n on notes (n); insert into notes values (1, 'a')");
    db.close();
    writeFileSync(join(s.mini.root, "data/apps/crm/readme.txt"), "not a store");
    const seenIdx: string[] = [];
    s.ctx.modules = {
      ...s.ctx.modules!,
      files: (m) => (m === "intake" ? [INTAKE] : m === "apps-platform" ? ["data/apps/"] : undefined),
      stage: (m) => ({ dir: s.dir, at: "/legacy" }),
      invoke: async (module, input) => {
        if (module === "apps-platform") {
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

  test("module stores with no module host stop the import", async () => {
    const s = await setup(RESULT);
    delete s.ctx.modules;
    await expect(importModuleStores(s.ctx)).rejects.toThrow("no module host");
  });

  test("a store its module declares no importer for stops the import", async () => {
    const s = await setup(RESULT);
    s.ctx.modules = { ...s.ctx.modules!, files: () => [] };
    await expect(importModuleStores(s.ctx)).rejects.toThrow("declares no legacy_import");
  });

  test("a cursor for another module's source is refused", async () => {
    const s = await setup(RESULT);
    await s.w.q("update core.source_schemas set module = 'other' where source = 'mail'");
    await expect(importModuleStores(s.ctx)).rejects.toThrow("belongs to other");
    expect(existsSync(join(s.dir, "intake"))).toBe(false);
  });

  test("a store handed to a module that declares no legacy_import fails the census", async () => {
    const s = await setup(RESULT);
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [] : [INTAKE]) });
    expect(found.unclassified).toContainEqual({ store: INTAKE, table: "legacy_import:intake" });
    expect((await census(s.ctx.src, { declares: () => [INTAKE] })).unclassified.filter((u) => u.table.startsWith("legacy_import:"))).toEqual([]);
  });

  test("a module's JSON state file is census-checked, staged as it is, and a retired one is dropped", async () => {
    const s = await setup(RESULT);
    const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
    const put = (rel: string, text: string) => {
      mkdirSync(join(s.mini.root, rel, ".."), { recursive: true });
      writeFileSync(join(s.mini.root, rel), text);
    };
    put("data/modules/ship/ship/state.json", '{"records":{}}');
    put("data/modules/fleet-steward/steward/state.json", "{}");
    put("data/modules/other/other/state.json", "{}");
    const found = await census(s.ctx.src, { declares: (m) => (m === "intake" ? [INTAKE] : undefined) });
    // Ship owns its file and declares nothing; the Steward's is retired by design; an unmapped one is named.
    expect(found.unclassified).toContainEqual({ store: "data/modules/ship/ship/state.json", table: "legacy_import:ship" });
    expect(found.unclassified).toContainEqual({ store: "data/modules/other/other/state.json", table: "*" });
    expect(found.unclassified.filter((u) => u.store.includes("fleet-steward"))).toEqual([]);
    const staged: string[] = [];
    s.ctx.modules = {
      ...s.ctx.modules!,
      files: (m) => (m === "intake" ? [INTAKE] : m === "ship" ? ["data/modules/ship/ship/state.json"] : undefined),
      stage: () => ({ dir: s.dir, at: "/legacy" }),
      invoke: async (module, input) => {
        if (module === "ship") staged.push(readFileSync(join(s.dir, module, "data/modules/ship/ship/state.json"), "utf8"));
        void input;
        return { ok: true, value: { counts: {} } };
      },
    };
    await importModuleStores(s.ctx);
    expect(staged).toEqual(['{"records":{}}']);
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
