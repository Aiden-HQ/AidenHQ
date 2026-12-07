import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { declares as covers, DRAINED, EVENT_RELEASES, importStop, JSON_STATE, moduleOwners, READER, REQUESTER_KINDS, STORE_PREFIXES, STORES, WAREHOUSE_IGNORED, WAREHOUSE_SCHEMAS } from "./map.ts";
import { JOB_STATES } from "./runs.ts";
import { openSqlite, readOnlyPg, jsonFiles, sqliteFiles, type LegacySources, type Sqlite } from "./legacy.ts";

/** What stops the cutover: a store handed to a module that does not import it, a value the import cannot map, an undelivered queue (`why`). */
export type Unclassified = { store: string; table: string; why?: string };
/**
 * What no official module owns, kept untouched in the archive: a whole store or file, the named `tables` of a store the map
 * names, or (`local`) a local module's whole data folder.
 */
export type Archived = { rel: string; tables?: string[]; local?: true };
export type Owed = { store: string; state: string; count: number };
export type Census = { unclassified: Unclassified[]; archive: Archived[]; obligations: Owed[] };

const Count = z.object({ n: z.number() });
const Name = z.object({ name: z.string() });

// Every owed state the plan's state table names, counted where it lives, so verification can compare the totals with
// what the import stages carried.
// `table`: the one an install may never have made (a count of it is then none).
const OWED: { store: string; state: string; sql: string; table?: string }[] = [
  ...["review", "owner", "approved", "claimed", "unknown"].map((s) => ({ store: "data/kernel/kernel.db", state: `records.${s}`, sql: `select count(*) n from records where state = '${s}'` })),
  { store: "data/kernel/kernel.db", state: "wakes.open", sql: "select count(*) n from wakes where state = 'open'" },
  { store: "data/kernel/kernel.db", state: "wakes.claimed", sql: "select count(*) n from wakes where state = 'claimed'" },
  { store: "data/kernel/kernel.db", state: "wait_parks", sql: "select count(*) n from wait_parks" },
  { store: "data/kernel/kernel.db", state: "wait_holds", sql: "select count(*) n from wait_holds" },
  { store: "data/kernel/kernel.db", state: "owner_notify.unsent", sql: "select count(*) n from owner_notify where taken is null or taken < (cast(strftime('%s', 'now') as integer) * 1000 - 120000)" },
  // The owner channel's queues: a message still in either is owed to the owner (a sent one is deleted).
  { store: "data/kernel/kernel.db", state: "channel_outbox", table: "channel_outbox", sql: "select count(*) n from channel_outbox" },
  { store: "data/modules/owner-channel/notify/notify.sqlite", state: "waiting", sql: "select count(*) n from waiting" },
  { store: "data/modules/owner-channel/notify/notify.sqlite", state: "digest", sql: "select count(*) n from kv, json_each(kv.v) where kv.k = 'digest:queue' and json_valid(kv.v) and json_type(kv.v) = 'array'" },
  { store: "data/kernel/kernel.db", state: "summons.claimed", sql: "select count(*) n from summons where state = 'claimed'" },
  { store: "data/kernel/kernel.db", state: "summon_lines.pending", sql: "select count(*) n from summon_lines where state = 'pending'" },
  { store: "data/board/board.sqlite", state: "scheduled_moves", sql: "select count(*) n from scheduled_moves" },
  // A lane wake not yet done is owed (legacy re-fires a fired, unfinished one on start); the owner channel's older lane
  // has no `done_at`, so there it is owed until it fires.
  { store: "data/modules/chat-lane/lane/lane.sqlite", state: "lane_owed.open", sql: "select count(*) n from lane_owed where done_at is null" },
  { store: "data/modules/chat-lane/lane/lane.sqlite", state: "lane_wakes.open", sql: "select count(*) n from lane_wakes where done_at is null" },
  { store: "data/modules/owner-channel/slack-live/lane.sqlite", state: "lane_owed.open", sql: "select count(*) n from lane_owed where done_at is null" },
  { store: "data/modules/owner-channel/slack-live/lane.sqlite", state: "lane_wakes.open", sql: "select count(*) n from lane_wakes where fired_at is null" },
  { store: "data/modules/intake/intake/intake.db", state: "pending.queued", sql: "select count(*) n from pending where state = 'queued'" },
  { store: "data/modules/intake/intake/intake.db", state: "pending.offered", sql: "select count(*) n from pending where state = 'offered'" },
  { store: "data/modules/intake/intake/intake.db", state: "outbox", sql: "select count(*) n from outbox" },
  // The source adapters' queues and sends legacy still owed (its own `dead` rows were given up). Modules report each as an
  // obligation of the same state.
  ...["data/modules/telegram/telegram-live/telegram-live.sqlite", "data/modules/whatsapp/whatsapp-live/whatsapp-live.sqlite", "data/modules/linear/linear-sync/linear-sync.sqlite", "data/modules/notion/notion-sync/notion-sync.sqlite"].map((store) => ({ store, state: "outbox", sql: "select count(*) n from outbox where dead = 0" })),
  ...["data/modules/telegram/telegram-live/telegram-live.sqlite", "data/modules/whatsapp/whatsapp-live/whatsapp-live.sqlite"].flatMap((store) => ["sending", "unknown"].map((s) => ({ store, state: `writes.${s}`, sql: `select count(*) n from writes where state = '${s}'` }))),
  // The Slack source's events not yet in the kernel's log (its `replay:` marks are owed too, under the same event ids).
  { store: "data/modules/slack/slack-live/slack-live.sqlite", state: "outbox", sql: "select count(*) n from outbox where target = 'kernel' and dead = 0" },
  { store: "data/modules/telegram/telegram-live/telegram-live.sqlite", state: "agent_pending.open", sql: "select count(*) n from agent_pending where final_message_id is null and error is null" },
];

/** Whether the map names this store, and the fate of each table it holds. */
function fatesOf(store: string) {
  const tables = STORES[store];
  if (tables) return { tables };
  const whole = STORE_PREFIXES.find((p) => store.startsWith(p.prefix));
  return whole ? { whole: whole.fate } : undefined;
}

function unknownTables(db: Sqlite): Archived[] {
  const fates = fatesOf(db.path);
  if (!fates || "whole" in fates) return [];
  const tables = db.tables().filter((t) => !(t in fates.tables));
  return tables.length ? [{ rel: db.path, tables }] : [];
}

// Values inside stores that the import branches on: an unknown one is a schema drift the map must name first.
function valueCensus(dbs: Map<string, Sqlite>): Unclassified[] {
  const out: Unclassified[] = [];
  const kernel = dbs.get("data/kernel/kernel.db");
  if (kernel) {
    const kinds = kernel.rows(z.object({ kind: z.string().nullable() }), "select distinct json_extract(requester, '$.kind') kind from records");
    for (const { kind } of kinds) if (!REQUESTER_KINDS.some((k) => k === kind)) out.push({ store: kernel.path, table: `records.requester:${kind ?? "null"}` });
    // Run history maps each job state to a finished attempt or owed work; a state it does not know stops the cutover.
    for (const { state } of kernel.rows(z.object({ state: z.string() }), "select distinct state from jobs")) if (!(state in JOB_STATES)) out.push({ store: kernel.path, table: `jobs.state:${state}` });
  }
  const events = dbs.get("data/kernel/events.db");
  if (events) {
    for (const { release } of events.rows(z.object({ release: z.string() }), "select distinct release from events"))
      if (!EVENT_RELEASES.some((r) => r === release)) out.push({ store: events.path, table: `events.release:${release}` });
    for (const { reader } of events.rows(z.object({ reader: z.string() }), "select reader from readers"))
      if (!READER.test(reader)) out.push({ store: events.path, table: `readers:${reader}` });
  }
  return out;
}

// A store the map hands to a module must be one that module's manifest declares in `legacy_import.files` (plan Task 7), or
// nobody carries it.
function undeclared(dbs: Map<string, Sqlite>, declares?: (module: string) => readonly string[] | undefined): Unclassified[] {
  if (!declares) return [];
  return [...dbs.keys()].flatMap((store) =>
    moduleOwners(store)
      .filter((o) => !covers(declares(o.module), store))
      .map((o) => ({ store, table: importStop(o.module) })),
  );
}

// A JSON state file handed to a module must be declared like a store, and an event queue must be empty.
function jsonCensus(root: string, folders: string[], declares?: (module: string) => readonly string[] | undefined): Unclassified[] {
  const named = jsonFiles(root, (d) => folders.includes(d)).filter((f) => f in JSON_STATE);
  const undrained = drained(root).flatMap((d) =>
    d.count === undefined ? [{ store: d.store, table: "*", why: "is not the queue legacy writes there: check it by hand" }]
    : d.count ? [{ store: d.store, table: "*", why: `holds ${d.count} event(s) legacy has not delivered yet: let it deliver them, then check again` }] : [],
  );
  return [...undrained, ...(declares ? named.flatMap((store) => moduleOwners(store).filter((o) => !covers(declares(o.module), store)).map((o) => ({ store, table: importStop(o.module) }))) : [])];
}

const named = (rel: string) => fatesOf(rel) !== undefined || rel in JSON_STATE;
// Every legacy path the map names, as written: a module folder none of them falls under is no official module's.
const MAPPED = [...Object.keys(STORES), ...Object.keys(JSON_STATE), ...Object.keys(DRAINED), ...STORE_PREFIXES.map((p) => p.prefix)];
/** Each `data/modules/<name>/` folder the map names nothing in (a local or third-party module's): archived whole, never walked. */
function unownedModules(root: string): string[] {
  const dir = join(root, "data/modules");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    // A folder that is a link counts too: it is archived as the link it is.
    .filter((e) => (e.isDirectory() || (e.isSymbolicLink() && statSync(join(dir, e.name), { throwIfNoEntry: false })?.isDirectory() === true)) && !MAPPED.some((m) => m.startsWith(`data/modules/${e.name}/`)))
    .map((e) => `data/modules/${e.name}/`)
    .sort();
}
// Legacy's compiled catalog marks each module's tier; a local module's folder is archived under its own name.
const Catalog = z.array(z.object({ name: z.string(), tier: z.string().optional() }));
function localModules(root: string): string[] {
  const file = join(root, "config/modules.json");
  if (!existsSync(file)) return [];
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  return (Catalog.safeParse(v).data ?? []).filter((m) => m.tier === "local" && /^[a-z0-9][a-z0-9_-]*$/.test(m.name)).map((m) => m.name);
}

/**
 * What no official module owns: a module folder the map names nothing in (whole, whatever its files), a store or JSON file the
 * map does not name (by path, or by a folder it drops or hands over whole), and a table a named store holds that the map does
 * not name. The cutover keeps each untouched in the archive (archive.ts); a module's `legacy_import` may read it from there later.
 */
function archiveCensus(root: string, dbs: Map<string, Sqlite>, folders: string[]): Archived[] {
  const locals = new Set(localModules(root).map((m) => `data/modules/${m}/`));
  const skip = (d: string) => folders.includes(d);
  const files = [...sqliteFiles(root, skip), ...jsonFiles(root, skip)].filter((f) => !named(f) && !DRAINED[f]);
  return [
    ...folders.map((rel): Archived => (locals.has(rel) ? { rel, local: true } : { rel })),
    ...files.map((rel): Archived => ({ rel })),
    ...[...dbs.values()].flatMap(unknownTables),
  ].sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Each legacy event queue the map drops (`DRAINED`) with the events it still holds (undefined when the file is not that queue). */
function drained(root: string): { store: string; count: number | undefined }[] {
  return Object.entries(DRAINED).flatMap(([store, read]) => {
    const path = join(root, store);
    if (!existsSync(path)) return [];
    let v: unknown;
    try {
      v = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return [{ store, count: undefined }];
    }
    return [{ store, count: read(v)?.length }];
  });
}

/** The undelivered events of each legacy queue, as owed items no import carries: verification fails on any that is left. */
const drainedOwed = (root: string): Owed[] => drained(root).map((d) => ({ store: d.store, state: "outbox", count: d.count ?? 1 }));

function owedCounts(dbs: Map<string, Sqlite>): Owed[] {
  return OWED.flatMap((o) => {
    const db = dbs.get(o.store);
    if (!db) return [];
    const absent = o.table !== undefined && !db.tables().includes(o.table);
    return [{ store: o.store, state: o.state, count: absent ? 0 : (db.rows(Count, o.sql)[0]?.n ?? 0) }];
  });
}

/** The owed counts alone (no warehouse): what verification compares each store's obligations with. */
export function owedIn(root: string): Owed[] {
  const dbs = new Map<string, Sqlite>();
  try {
    for (const rel of sqliteFiles(root)) {
      const db = openSqlite(root, rel);
      if (db) dbs.set(rel, db);
    }
    return [...owedCounts(dbs), ...drainedOwed(root)];
  } finally {
    for (const db of dbs.values()) db.close();
  }
}

async function warehouseCensus(url: string): Promise<Unclassified[]> {
  const wh = readOnlyPg(url);
  try {
    const schemas = await wh.rows(Name, "select nspname as name from pg_namespace where nspname not like 'pg\\_%' and nspname <> 'information_schema'");
    const out: Unclassified[] = schemas
      .filter((s) => !WAREHOUSE_SCHEMAS.test(s.name) && !WAREHOUSE_IGNORED.some((i) => i === s.name))
      .map((s) => ({ store: "warehouse", table: `schema:${s.name}` }));
    // The reconciliation is keyed by primary key, so a `src_*` table without one cannot be carried (an `app_*` one is
    // copied whole).
    const keyless = await wh.rows(
      Name,
      `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and n.nspname ~ '^src_[a-z0-9_]+$' and not exists (select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'p')`,
    );
    return [...out, ...keyless.map((k) => ({ store: "warehouse", table: `no-primary-key:${k.name}` }))];
  } finally {
    await wh.end();
  }
}

/**
 * Lists every table of every legacy SQLite store, every event reader and release value, every record requester kind and
 * every warehouse schema, and diffs them against the map; and counts every owed state, for verification to compare.
 */
export async function census(src: LegacySources, o: { declares?(module: string): readonly string[] | undefined } = {}): Promise<Census> {
  const stores = storeCensus(src.root, o);
  return { ...stores, unclassified: [...stores.unclassified, ...(await warehouseCensus(src.warehouseUrl))] };
}

/** The census of the legacy root's files alone (every SQLite store and state file), without the warehouse. */
export function storeCensus(root: string, o: { declares?(module: string): readonly string[] | undefined } = {}): Census {
  const dbs = new Map<string, Sqlite>();
  try {
    // Only a store the map names is opened: one it does not is archived as it is, read or not, and a folder no official module
    // owns is not even walked (its service may have written files this user cannot read).
    const folders = unownedModules(root);
    for (const rel of sqliteFiles(root, (d) => folders.includes(d)).filter((r) => fatesOf(r) !== undefined)) {
      const db = openSqlite(root, rel);
      if (db) dbs.set(rel, db);
    }
    const unclassified = [...undeclared(dbs, o.declares), ...jsonCensus(root, folders, o.declares), ...valueCensus(dbs)];
    return { unclassified, archive: archiveCensus(root, dbs, folders), obligations: [...owedCounts(dbs), ...drainedOwed(root)] };
  } finally {
    for (const db of dbs.values()) db.close();
  }
}
