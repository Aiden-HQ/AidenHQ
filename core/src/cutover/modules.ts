import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { Cursor } from "@aidenhq/core-sdk";
import { z } from "zod";
import { KIND, listed, leave, twice } from "./idmap.ts";
import pg from "pg";
import { jsonFiles, readOnlyPg, readOnlySqlite, sqliteFiles } from "./legacy.ts";
import { importSourceState, type SourceScopeState } from "./cursors.ts";
import { declares, importStop, JSON_STATE, moduleOwners, OWED_BY_PORT } from "./map.ts";
import { enqueueRoutineWork } from "../work/index.ts";
import type { Counts, ModuleImports, StepCtx } from "./step.ts";

// Module legacy state (plan Task 7). A module that carries state out of a legacy store declares `legacy_import: { files }` in
// its manifest and answers the op `legacy_import:<module>`. The importer copies each declared file into a directory the
// module's worker reads (read-only), calls the op with the staged paths and the legacy-to-new id maps, and carries what
// comes back: counts, source cursors, dropped tables with their reasons, and owed items. A re-run changes nothing, because
// the op is idempotent and every owed item is keyed.

/** One op per module, named `legacy_import:<module>` (the module host's `legacy_import` namespace, runtime/sources.ts). */
export const legacyImportOp = (module: string) => `legacy_import:${module}`;

const Result = z.object({
  counts: z.record(z.string(), z.object({ read: z.number().int().nonnegative(), carried: z.number().int().nonnegative(), skipped: z.record(z.string(), z.number().int().nonnegative()).default({}) })),
  cursors: z
    .array(
      z.object({
        source: z.string(),
        account: z.string(),
        scope: z.string(),
        cursor: Cursor,
        liveSince: z.coerce.date(),
        everyMs: z.number().int().nonnegative(),
        historyDays: z.number().int().nonnegative(),
        retire: z.enum(["keep", "purge"]),
      }),
    )
    .default([]),
  dropped: z.array(z.object({ table: z.string(), why: z.string() })).default([]),
  notes: z.array(z.string()).default([]),
  work: z.array(z.object({ agent: z.string(), routine: z.string(), key: z.string(), body: z.unknown() })).default([]),
  obligations: z.array(z.object({ legacyRef: z.string(), key: z.string(), state: z.string(), file: z.string(), dueAt: z.coerce.date().optional() })).default([]),
});

const ROWID = "__aidenhq_rowid";

/**
 * A self-contained snapshot of the tables a module owns in one legacy store, read through a read-only connection (so
 * committed WAL data is included) and holding nothing of the store's other tables.
 */
export function snapshot(from: string, to: string, tables: string[] | "all"): void {
  // A JSON state file is staged as it is.
  if (from.endsWith(".json")) return copyFileSync(from, to);
  const src = readOnlySqlite(from);
  // A store the module owns whole is copied with its whole schema (indexes, views, triggers), WAL data included.
  if (tables === "all") {
    try {
      src.exec(`vacuum into '${to.replaceAll("'", "''")}'`);
    } finally {
      src.close();
    }
    return;
  }
  const dest = new DatabaseSync(to);
  try {
    const defs = z.array(z.object({ name: z.string(), sql: z.string() })).parse(src.prepare("select name, sql from sqlite_master where type = 'table' and name not like 'sqlite_%'").all());
    const chosen = defs.filter((d) => tables.includes(d.name));
    // Every table first and no foreign-key checks while rows go in, so a child created before its parent copies as it was. One
    // transaction for the whole copy: the kernel is blocked while it runs, and a slow disk is then waited on once, not per table.
    dest.exec("pragma foreign_keys = off");
    dest.exec("begin");
    for (const t of chosen) dest.exec(t.sql);
    for (const t of chosen) {
      const info = z.array(z.object({ name: z.string(), hidden: z.number() })).parse(src.prepare(`select name, hidden from pragma_table_xinfo('${t.name.replaceAll("'", "''")}')`).all());
      // Each row keeps its rowid (references to a row by it still resolve), under the first alias no column of its own shadows.
      const id = /without\s+rowid/i.test(t.sql) || /^create\s+virtual/i.test(t.sql) ? undefined : ["rowid", "_rowid_", "oid"].find((a) => !info.some((c) => c.name.toLowerCase() === a));
      let alias = ROWID;
      while (info.some((c) => c.name === alias)) alias += "_";
      const read = src.prepare(`select ${id ? `${id} as "${alias}", ` : ""}* from "${t.name}"`);
      // Integers beyond JavaScript's safe range copy exactly.
      read.setReadBigInts(true);
      const rows = read.all();
      const first = rows[0];
      if (!first) continue;
      // A generated column is computed again by the copied table's own definition, and SQLite refuses a value for one.
      const generated = new Set(info.filter((c) => c.hidden === 2 || c.hidden === 3).map((c) => c.name));
      const cols = Object.keys(first).filter((c) => !generated.has(c));
      const names = cols.map((c) => (c === alias && id ? id : `"${c}"`));
      const insert = dest.prepare(`insert into "${t.name}" (${names.join(", ")}) values (${cols.map(() => "?").join(", ")})`);
      for (const r of rows) insert.run(...cols.map((c) => z.union([z.null(), z.number(), z.bigint(), z.string(), z.instanceof(Uint8Array)]).parse(r[c])));
    }
    dest.exec("commit");
  } finally {
    src.close();
    dest.close();
  }
}

type IdmapCtx = Pick<StepCtx, "owner" | "ws"> & { src: Pick<StepCtx["src"], "pcSchema"> };
async function idmaps(ctx: IdmapCtx): Promise<{ tasks: Record<string, string>; numbers: Record<string, string>; agents: Record<string, string>; markers: Record<string, string>; keys: Record<string, string>; identifiers: Record<string, string> }> {
  const { rows } = await ctx.owner.pool.query("select kind, legacy_id, new_id from cutover.idmap where workspace_id = $1 and kind in ($2, $3)", [ctx.ws, KIND.task, KIND.agent]);
  const of = (kind: string) => Object.fromEntries(rows.filter((r) => r.kind === kind).map((r) => [String(r.legacy_id), String(r.new_id)]));
  const tasks = of(KIND.task);
  // The task numbers modules key their own rows by (Intake's markers), by legacy id.
  const n = await ctx.owner.pool.query("select id::text, number::text from core.tasks where workspace_id = $1 and id = any($2::uuid[])", [ctx.ws, Object.values(tasks)]);
  const number = new Map(n.rows.map((r) => [String(r.id), String(r.number)]));
  const numbers = Object.fromEntries(Object.entries(tasks).flatMap(([legacy, id]) => (number.has(id) ? [[legacy, number.get(id) ?? ""]] : [])));
  // The markers the imported tasks carry, with each task's number (a marker's task may be long closed).
  const m = await ctx.owner.pool.query("select k.marker, t.number::text from core.task_markers k join core.tasks t on t.workspace_id = k.workspace_id and t.id = k.task_id where k.workspace_id = $1 and k.task_id = any($2::uuid[])", [ctx.ws, Object.values(tasks)]);
  // Every agent's new id by its key: legacy module stores named agents by key.
  const k = await ctx.owner.pool.query("select key, id::text from core.agents where workspace_id = $1", [ctx.ws]);
  // Each carried task's legacy identifier (Paperclip's, or its company prefix and number), as legacy module files named tasks.
  if (!/^[a-z_][a-z0-9_]*$/.test(ctx.src.pcSchema)) throw new Error(`not a schema name: ${ctx.src.pcSchema}`);
  const pc = `"${ctx.src.pcSchema}"`;
  // The import reads Paperclip's restored dump; an import with no Paperclip tables (no tasks to name) has no identifiers.
  const dump = (await ctx.owner.pool.query("select to_regclass($1) is not null as has", [`${pc}.issues`])).rows[0]?.has === true;
  const ids = dump && Object.keys(tasks).length
    ? await ctx.owner.pool.query(`select i.id::text, coalesce(i.identifier, c.issue_prefix || '-' || i.issue_number) as identifier from ${pc}.issues i join ${pc}.companies c on c.id = i.company_id where i.id::text = any($1::text[])`, [Object.keys(tasks)])
    : { rows: [] };
  const identifiers = Object.fromEntries(ids.rows.flatMap((r) => (tasks[String(r.id)] ? [[String(r.identifier), tasks[String(r.id)] ?? ""]] : [])));
  return { tasks, numbers, agents: of(KIND.agent), markers: Object.fromEntries(m.rows.map((r) => [String(r.marker), String(r.number)])), keys: Object.fromEntries(k.rows.map((r) => [String(r.key), String(r.id)])), identifiers };
}

const Row = z.object({ row: z.string() });
/**
 * Stages each named legacy warehouse table that exists as a read-only file in the module's slot (`<dir>/warehouse/<table>`: one
 * JSON row a line in a SQLite table `rows`, times in ISO and UTC), so no row travels in the worker call. A table the new core also
 * has is the warehouse copy's (`warehouseTail`), never handed over. Answers each staged table's path as the worker sees it, and
 * the tables missing from a schema that holds other tables in legacy's warehouse (`absent`) and every table legacy's warehouse lacks (`missing`).
 */
async function stageWarehouse(owner: StepCtx["owner"], url: string | null, tables: readonly string[], dir: string, at: string): Promise<{ staged: Record<string, string>; absent: string[]; missing: string[] }> {
  const out: Record<string, string> = {};
  const absent: string[] = [];
  const missing: string[] = [];
  if (!tables.length) return { staged: out, absent, missing };
  // The warehouse copy's own test (`targetOf`): a table, plain or partitioned, of that name.
  const copied = async (schema: string, name: string) => Boolean((await owner.pool.query("select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p')", [schema, name])).rowCount);
  // No legacy warehouse: legacy has no data for any table it declares.
  if (url === null) {
    for (const t of tables) {
      const [schema = "", name = ""] = t.split(".");
      if (!(await copied(schema, name))) missing.push(t);
    }
    return { staged: out, absent, missing };
  }
  const wh = readOnlyPg(url, { timezone: "UTC", datestyle: "ISO" });
  try {
    for (const t of tables) {
      const [schema = "", name = ""] = t.split(".");
      if (await copied(schema, name)) continue;
      const qual = `${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(name)}`;
      const [has] = await wh.rows(z.object({ ok: z.boolean() }), "select to_regclass($1) is not null as ok", [qual]);
      if (!has?.ok) {
        missing.push(t);
        // Its schema holds other tables: the source was set up (its writer makes its tables together), and this one is gone.
        const [set] = await wh.rows(z.object({ ok: z.boolean() }), "select exists (select 1 from pg_tables where schemaname = $1) as ok", [schema]);
        if (set?.ok) absent.push(t);
        continue;
      }
      mkdirSync(join(dir, "warehouse"), { recursive: true });
      const db = new DatabaseSync(join(dir, "warehouse", t));
      try {
        db.exec("create table rows (row text not null)");
        const insert = db.prepare("insert into rows (row) values (?)");
        db.exec("begin");
        for (const r of await wh.rows(Row, `select to_jsonb(x)::text as row from ${qual} x`)) insert.run(r.row);
        db.exec("commit");
      } finally {
        db.close();
      }
      out[t] = `${at}/warehouse/${t}`;
    }
    return { staged: out, absent, missing };
  } finally {
    await wh.end();
  }
}

/**
 * A module's declared warehouse tables, staged. A table of the module's own source missing from a source legacy set up: its rows
 * went somewhere the import cannot see, so the import stops rather than carry nothing and call it done. A source never set up (no
 * schema, or an empty one) has none.
 */
async function stageModuleWarehouse(ctx: Pick<StepCtx, "owner" | "ws">, url: string | null, module: string, tables: readonly string[], dir: string, at: string): Promise<{ staged: Record<string, string>; missing: string[] }> {
  const { staged, absent, missing } = await stageWarehouse(ctx.owner, url, tables, dir, at);
  const own = new Set((await ctx.owner.pool.query("select schema from core.source_schemas where workspace_id = $1 and module = $2", [ctx.ws, module])).rows.map((r) => String(r.schema)));
  const lost = absent.filter((t) => own.has(t.split(".")[0] ?? ""));
  if (lost.length) throw new Error(`module ${module}'s legacy source ${lost.join(", ")} is missing from legacy's warehouse, whose ${lost.map((t) => t.split(".")[0]).join(", ")} schema holds the source's other tables: nothing of it can be carried`);
  return { staged, missing };
}

/** One row per source a module declares that legacy has no data for: the move does not stop (the module may never have run), but the owner sees it. */
async function listAbsent(ctx: Pick<StepCtx, "store" | "ws">, module: string, refs: readonly string[]): Promise<void> {
  if (!refs.length) return;
  await ctx.store.tx(async (tx) => {
    for (const ref of refs) await listed(tx, ctx.ws, "tail", { kind: "source-absent", ref, why: `module ${module} declares it; legacy has no data for it, so nothing was imported` });
  });
}

/** Runs every loaded module's `legacy_import` over snapshots of the legacy tables it owns and the warehouse tables it declares. */
export async function importModuleStores(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  // Each module's tables, by store, from every SQLite store the install has.
  const owned = new Map<string, { rel: string; tables: string[] | "all" }[]>();
  for (const rel of [...sqliteFiles(ctx.src.root), ...jsonFiles(ctx.src.root).filter((f) => f in JSON_STATE)])
    for (const o of moduleOwners(rel)) owned.set(o.module, [...(owned.get(o.module) ?? []), { rel, tables: o.tables }]);
  const claimed = ctx.modules?.warehouse() ?? {};
  // This scan's rows replace an earlier run's: a source restored since is no longer listed.
  await ctx.store.tx((tx) => tx.query("delete from cutover.report where workspace_id = $1 and kind = 'source-absent'", [ctx.ws]));
  const present = [...sqliteFiles(ctx.src.root), ...jsonFiles(ctx.src.root)];
  for (const module of ctx.modules?.modules() ?? [])
    await listAbsent(ctx, module, (ctx.modules?.files(module) ?? []).filter((f) => !present.some((p) => declares([f], p))));
  if (!owned.size && !Object.keys(claimed).length) return counts;
  const port = ctx.modules;
  if (!port) throw new Error(`the legacy stores of ${[...owned.keys()].join(", ")} need their modules' legacy_import, and no module host was given to the import`);
  const maps = await idmaps(ctx);
  const importModule = async (module: string, counts: Counts): Promise<void> => {
    const all = owned.get(module) ?? [];
    const tables = claimed[module] ?? [];
    const stage = port.stage(module);
    const declared = port.files(module);
    // A module whose port has not landed its importer: its stores are listed as owed, never thrown on (the census stops the cutover by name).
    let stores = all;
    if (OWED_BY_PORT[module]) {
      const missing = stage ? all.filter((s) => !declares(declared, s.rel)) : all;
      if (missing.length) {
        await ctx.store.tx(async (tx) => {
          for (const s of missing) await listed(tx, ctx.ws, "tail", { kind: "module-store", ref: s.rel, why: `${importStop(module)}: not imported` });
        });
        stores = all.filter((s) => !missing.includes(s));
        if (!stores.length && !tables.length) return;
      }
    }
    // A store a module owns and has no importer for would be carried by nobody: stop, naming both.
    // A module the new core has but is not running (switched off, or refused at load) imports nothing now: its stores stay in
    // legacy's data and are listed. One the new core has no row for at all is a stop, as below.
    const off = !stage && (await ctx.store.pool.query("select 1 from core.modules where workspace_id = $1 and name = $2 and not (enabled and state = 'loaded')", [ctx.ws, module])).rowCount;
    if (off) {
      await ctx.store.tx(async (tx) => {
        for (const ref of [...stores.map((s) => s.rel), ...tables]) await listed(tx, ctx.ws, "tail", { kind: "module-store", ref, why: `module ${module} is not loaded: not imported (the store stays in legacy's data)` });
      });
      counts.dropped.module_off = (counts.dropped.module_off ?? 0) + stores.length + tables.length;
      return;
    }
    for (const s of stores) if (!declares(declared, s.rel)) throw new Error(`module ${module} owns legacy store ${s.rel} but declares no legacy_import for it`);
    if (!stage) throw new Error(`module ${module} is not loaded: its legacy stores cannot be imported`);
    const dir = join(stage.dir, module);
    try {
      rmSync(dir, { recursive: true, force: true });
      const files = stores.map((s) => {
        mkdirSync(dirname(join(dir, s.rel)), { recursive: true });
        snapshot(join(ctx.src.root, s.rel), join(dir, s.rel), s.tables);
        return { rel: s.rel, path: `${stage.at}/${module}/${s.rel}` };
      });
      const { staged: warehouse, missing } = await stageModuleWarehouse(ctx, ctx.src.warehouseUrl, module, tables, dir, `${stage.at}/${module}`);
      await listAbsent(ctx, module, missing);
      const out = await port.invoke(module, { files, idmap: maps, warehouse });
      if (!("ok" in out)) throw new Error(`module ${module}'s legacy import failed (${out.error}): ${out.why}`);
      const r = Result.parse(out.value);
      for (const o of r.obligations) if (!files.some((f) => f.rel === o.file)) throw new Error(`module ${module} returned an owed item from ${o.file}, which it was not given`);
      for (const c of r.cursors) {
        const owner = await ctx.store.pool.query("select module from core.source_schemas where workspace_id = $1 and source = $2", [ctx.ws, c.source]);
        if (owner.rows[0]?.module !== module) throw new Error(`module ${module} returned a cursor for source ${c.source}, which belongs to ${String(owner.rows[0]?.module ?? "no module")}`);
      }
      // Each kind as the module accounted for it; verification fails a kind whose carried and skipped rows fall short of those read.
      const kinds = (counts.kinds ??= {});
      for (const [kind, c] of Object.entries(r.counts)) {
        kinds[`${module}.${kind}`] = { legacy: c.read, imported: c.carried, dropped: c.skipped };
        counts.legacy += c.read;
        counts.imported += c.carried;
        for (const [why, n] of Object.entries(c.skipped)) counts.dropped[`${module}.${kind}: ${why}`] = (counts.dropped[`${module}.${kind}: ${why}`] ?? 0) + n;
      }
      await ctx.store.tx(async (tx) => {
        for (const d of r.dropped) {
          counts.dropped[`${module}.${d.table}`] = (counts.dropped[`${module}.${d.table}`] ?? 0) + 1;
          await listed(tx, ctx.ws, "tail", { kind: "module-table", ref: `${module}.${d.table}`, why: `dropped: ${d.why}` });
        }
        if (r.notes.length) await listed(tx, ctx.ws, "tail", { kind: "module-note", ref: module, why: r.notes.join("; ") });
        for (const o of r.obligations)
          await tx.query(
            `insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, payload) values ($1, $2, $3, $4, 'module', $5) on conflict do nothing`,
            [ctx.ws, `import:module:${module}:${o.key}`, o.file, o.state, JSON.stringify({ legacyRef: o.legacyRef, dueAt: o.dueAt?.toISOString() ?? null })],
          );
        // Each account's cursors, not live until the cutover turns it on.
        const accounts = new Map<string, { source: string; account: string; liveSince: Date; scopes: SourceScopeState[] }>();
        for (const c of r.cursors) {
          const k = `${c.source}\u0000${c.account}`;
          const a = accounts.get(k) ?? { source: c.source, account: c.account, liveSince: c.liveSince, scopes: [] };
          a.liveSince = c.liveSince < a.liveSince ? c.liveSince : a.liveSince;
          a.scopes.push({ scope: c.scope, cursor: c.cursor, liveSince: c.liveSince, everyMs: c.everyMs, historyDays: c.historyDays, retire: c.retire });
          accounts.set(k, a);
        }
        for (const a of accounts.values()) await importSourceState(tx, ctx.ws, a, ctx.now());
      });
      // Work the module's backlog needs now (it is idempotent: the input is keyed). A routine that may not run is listed.
      for (const wk of r.work) {
        if (!ctx.work) throw new Error(`module ${module}'s legacy import files work for ${wk.agent}, and no work engine was given to the import`);
        const work = ctx.work;
        // Filed once per module, agent and key: the input's key is its obligation's, so verify owns the input and the routine
        // task the filing made (by the obligation's task).
        const key = `import:module:${module}:${wk.agent}:${wk.key}`;
        const why = await ctx.store.tx(async (tx) => {
          const refused = await enqueueRoutineWork({ ...work, tx, ws: ctx.ws }, { ...wk, key, module });
          if (refused) return refused;
          const { rows } = await tx.query("select i.task_id from core.inputs i join core.agents a on a.workspace_id = i.workspace_id and a.id = i.agent_id where i.workspace_id = $1 and i.key = $2 and a.key = $3", [ctx.ws, key, wk.agent]);
          await tx.query(
            `insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id) values ($1, $2, $3, 'work', 'module', $4) on conflict do nothing`,
            [ctx.ws, key, `module:${module}`, rows[0]?.task_id ?? null],
          );
          return undefined;
        });
        if (why) await ctx.store.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "module-work", ref: `${module}:${wk.key}`, why: `not filed: ${why}` }));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // One module whose import fails is left behind by name: it starts on the new core without its legacy data, and the others keep theirs.
  for (const module of new Set([...owned.keys(), ...Object.keys(claimed)])) {
    try {
      const one = await twice(async () => {
        const fresh: Counts = { legacy: 0, imported: 0, dropped: {} };
        await importModule(module, fresh);
        return fresh;
      });
      counts.legacy += one.legacy;
      counts.imported += one.imported;
      for (const [why, n] of Object.entries(one.dropped)) counts.dropped[why] = (counts.dropped[why] ?? 0) + n;
      if (one.kinds) counts.kinds = { ...counts.kinds, ...one.kinds };
    } catch (e) {
      await ctx.store.tx((tx) => leave(tx, ctx.ws, "tail", `tail.modules: ${module}`, e));
    }
  }
  return counts;
}

/**
 * One module's import of its declared legacy warehouse tables, run again on an install already moved (the kernel open): for a table
 * its cutover had no declaration for or did not stage, read from a copy of legacy's warehouse at `warehouseUrl`. Only a module whose
 * import reads warehouse tables alone, and only its counts and notes come back: carried cursors, work and owed items belong to the
 * cutover itself, so a module that returns any stops the run by name. The module's op is idempotent, as at the cutover.
 */
export async function reimportModuleWarehouse(ctx: IdmapCtx & { modules: ModuleImports; warehouseUrl: string }, module: string): Promise<{ counts: z.infer<typeof Result>["counts"]; notes: string[] }> {
  const tables = ctx.modules.warehouse()[module] ?? [];
  if (!tables.length) throw new Error(`module ${module} declares no legacy warehouse tables (or is not an official module)`);
  if (ctx.modules.files(module)?.length) throw new Error(`module ${module}'s legacy import also reads legacy files: only the cutover runs it`);
  const stage = ctx.modules.stage(module);
  if (!stage) throw new Error(`module ${module} is not loaded: its legacy warehouse tables cannot be imported`);
  const dir = join(stage.dir, module);
  try {
    rmSync(dir, { recursive: true, force: true });
    const { staged: warehouse } = await stageModuleWarehouse(ctx, ctx.warehouseUrl, module, tables, dir, `${stage.at}/${module}`);
    const out = await ctx.modules.invoke(module, { files: [], idmap: await idmaps(ctx), warehouse });
    if (!("ok" in out)) throw new Error(`module ${module}'s legacy import failed (${out.error}): ${out.why}`);
    const r = Result.parse(out.value);
    const owed = [r.cursors.length && "source cursors", r.work.length && "work", r.obligations.length && "owed items"].filter(Boolean);
    if (owed.length) throw new Error(`module ${module}'s legacy import returned ${owed.join(", ")}, which only the cutover carries`);
    // No verification follows a re-run: a kind that lost rows fails it here, by name.
    const short = Object.entries(r.counts).filter(([, c]) => c.read > c.carried + Object.values(c.skipped).reduce((a, b) => a + b, 0));
    if (short.length) throw new Error(`module ${module}'s legacy import read more rows than it carried or skipped: ${short.map(([k, c]) => `${k} read ${c.read}, carried ${c.carried}`).join("; ")}`);
    return { counts: r.counts, notes: [...r.notes, ...r.dropped.map((d) => `dropped ${d.table}: ${d.why}`)] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The module host as the import uses it: each loaded module's declared legacy files, its worker's read-only slot and its op.
 * `schemas` applies the loaded modules' source declarations (the kernel's own `hostSources`) so the warehouse pre-copy finds
 * the tables a served source's rows belong in.
 */
export function hostImports(host: { registry: { modules: Map<string, { tier: string; manifest: { legacy_import?: { files: string[]; warehouse?: string[] | undefined } | undefined; sources?: Record<string, { connection: string }> | undefined } }> }; workers: { legacyFor(module: string): { dir: string; at: string } | undefined; invoke(module: string, op: string, input: unknown, deadlineMs: number): Promise<{ ok: true; value: unknown } | { error: string; why: string }> } }, schemas?: () => Promise<void>): ModuleImports {
  return {
    modules: () => [...host.registry.modules].flatMap(([name, m]) => (m.manifest.legacy_import?.files.length ? [name] : [])),
    files: (module) => host.registry.modules.get(module)?.manifest.legacy_import?.files,
    // Only an official module's claim counts: a legacy table's rows go to the release's own module, never one from elsewhere.
    warehouse: () => Object.fromEntries([...host.registry.modules].flatMap(([name, m]) => (m.tier === "official" && m.manifest.legacy_import?.warehouse?.length ? [[name, m.manifest.legacy_import.warehouse]] : []))),
    // Only an official module's source declaration is applied: a local module cannot claim a schema the release serves.
    sources: () => Object.fromEntries([...host.registry.modules.values()].flatMap((m) => (m.tier === "official" ? Object.entries(m.manifest.sources ?? {}).map(([name, s]) => [name, s.connection]) : []))),
    stage: (module) => host.workers.legacyFor(module),
    // A module's whole legacy store can take a while to carry.
    invoke: (module, input) => host.workers.invoke(module, legacyImportOp(module), input, 15 * 60_000),
    ...(schemas ? { schemas } : {}),
  };
}
