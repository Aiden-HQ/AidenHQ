// The pre-upgrade dump on disk: generations behind a pointer. Each dump is a folder `gen-<stamp>-<rand>/` holding the database
// (`db`: a `pg_dump -Fd` folder, or the single `-Fc` file of a backup adopted from an older updater), its roles (`roles.sql`) and its
// record (`release.json`). The file `current` names the generation every reader uses: it is switched only after the generation is
// whole and fsynced, so a crash mid-dump never leaves it naming a partial one. A folder with no pointer but the older layout
// (`pre-upgrade.dump`, `pre-upgrade.roles.sql`, `pre-upgrade.dump.release`) reads as that one dump.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CoreManifest } from "./decide.ts";
import { fsyncPath, writeWhole } from "./durable.ts";

export const POINTER = "current";
/** The retained generations, one per line, newest first (see `retained`). Only this updater writes and reads it. */
const GENERATIONS = "generations";
/** How many pre-upgrade dump generations an update keeps (the owner's `backup` keeps one). */
export const KEEP = 3;
/** The owner's `backup`, a dumps folder of its own beside the update's dump: an update never replaces it. */
export const backupDirOf = (dumps: string) => join(dumps, "backup");
const GEN = /^gen-[0-9A-Za-z-]+$/;
/** The layout before generations; read when no pointer exists, removed once a generation is published. */
const LEGACY = { dump: "pre-upgrade.dump", roles: "pre-upgrade.roles.sql", record: "pre-upgrade.dump.release" } as const;
const LEGACY_FILES: readonly string[] = Object.values(LEGACY);

/** What a dump's record says: the release whose database it is, the digest of the dump (`dumpDigest`) and of its roles file, and
 *  the master key's fingerprint. */
export const DumpRecord = z.object({ from: CoreManifest.nullable(), sha256: z.string(), roles: z.string().optional(), key: z.string().optional() });
export type DumpRecord = z.infer<typeof DumpRecord>;

/** One dump's three paths. `name` is the generation's folder name; null for the older single-file layout. */
export type Generation = { name: string | null; dump: string; roles: string; record: string };

/** sha256 hex of a file, streamed (a dump can be large). */
export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) h.update(chunk);
  return h.digest("hex");
}

/** A dump's digest: a single file's sha256 (as older records hold), or for a `-Fd` folder the sha256 of its sorted
 *  `<name> <sha256>` lines. A folder holding anything but plain files is refused. */
export async function dumpDigest(path: string): Promise<string> {
  if (!statSync(path).isDirectory()) return sha256File(path);
  const lines: string[] = [];
  for (const f of readdirSync(path).sort()) {
    if (!lstatSync(join(path, f)).isFile()) throw new Error(`the dump folder ${path} holds ${f}, which is not a file`);
    lines.push(`${f} ${await sha256File(join(path, f))}\n`);
  }
  return createHash("sha256").update(lines.join("")).digest("hex");
}

const inGen = (dir: string, name: string): Generation => ({ name, dump: join(dir, name, "db"), roles: join(dir, name, "roles.sql"), record: join(dir, name, "release.json") });

/** The dump `dir` holds: the generation its pointer names (or `name`, one of the retained generations), else the older layout's
 *  files, else null. A pointer that names a missing generation is an error, never a fallback. Both present: the newer one. A dump
 *  here only ever deletes the older layout's files after its pointer is written, so files newer than the pointer were written by an
 *  updater from before generations (a release installed for a restore, whose own updater knows only that layout). */
export function generationIn(dir: string, name?: string): Generation | null {
  if (name !== undefined) {
    if (!GEN.test(name)) throw new Error(`"${name.slice(0, 80)}" is not a dump generation name`);
    // Only a published, retained generation: a folder a crash left before `current` switched was never committed.
    if (!retained(dir).includes(name)) throw new Error(`${dir} has no retained generation ${name} (\`list-dumps\` shows them)`);
    return inGen(dir, name);
  }
  const pointer = join(dir, POINTER);
  const legacy = join(dir, LEGACY.dump);
  if (existsSync(pointer) && !(existsSync(legacy) && statSync(legacy).mtimeMs > statSync(pointer).mtimeMs)) {
    const name = readFileSync(pointer, "utf8").trim();
    if (!GEN.test(name)) throw new Error(`${pointer} names "${name.slice(0, 80)}", which is not a dump generation`);
    const g = inGen(dir, name);
    if (!existsSync(g.dump)) throw new Error(`${pointer} names ${name}, which has no dump`);
    return g;
  }
  if (existsSync(legacy)) return { name: null, dump: legacy, roles: join(dir, LEGACY.roles), record: join(dir, LEGACY.record) };
  return null;
}

/** The generations `dir` retains, newest first, the current one always first. The order is recorded, never inferred: `generations`
 *  lists the names (written before `current` at each publication), and is reconciled with the committed pointer on every read. An
 *  entry ahead of `current` was never published (a crash between the two writes) and is dropped; a name whose folder is gone is
 *  dropped (an older updater swept it, or published a generation the list does not name: it is then simply `[current]`). Folder
 *  names, mtimes and the clock are never compared. */
export function retained(dir: string): string[] {
  const g = generationIn(dir);
  if (!g?.name) return [];
  const file = join(dir, GENERATIONS);
  const listed = existsSync(file) ? readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => GEN.test(l)) : [];
  const at = listed.indexOf(g.name);
  const older = at < 0 ? listed : listed.slice(at + 1);
  return [g.name, ...older.filter((n, i) => n !== g.name && older.indexOf(n) === i && existsSync(inGen(dir, n).dump))];
}

/** The retained generations with the release each one is a dump of and when it was made, newest first (`restore-dump --list`). */
export function listGenerations(dir: string): { name: string; release: string | null; at: string }[] {
  return retained(dir).map((name) => {
    const rec = readRecord(inGen(dir, name));
    const t = /^gen-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-/.exec(name);
    return { name, release: rec?.from?.release ?? null, at: t ? `${t[1]}-${t[2]}-${t[3]}T${t[4]}:${t[5]}:${t[6]}Z` : "" };
  });
}

/** The generation's record, or null when it has none (only the older layout's dumps may lack one). */
export function readRecord(g: Generation): DumpRecord | null {
  return existsSync(g.record) ? DumpRecord.parse(JSON.parse(readFileSync(g.record, "utf8"))) : null;
}

/** The dump and its roles file are the ones the record was written for: checked before anything is dropped. */
export async function checkGeneration(g: Generation, rec: DumpRecord): Promise<void> {
  if ((await dumpDigest(g.dump)) !== rec.sha256) throw new Error("the dump on disk is not the one its release record was written for");
  if (rec.roles !== undefined && (!existsSync(g.roles) || (await sha256File(g.roles)) !== rec.roles)) throw new Error("the roles file on disk is not the one its release record was written for: the dump and its roles are from different backups");
}

/** A new, empty generation folder in `dir` (not yet named by the pointer). */
export function newGeneration(dir: string, now = new Date()): Generation {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `gen-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`;
  mkdirSync(join(dir, name), { mode: 0o700 });
  return inGen(dir, name);
}

/** The generation made durable (every file in it and in its `db` folder, both folders and `dir`), then named by the pointer, the
 *  newest of the `keep` retained; then the older ones beyond `keep` and the older layout's files go. `keep` is the caller's
 *  retention, never a default: an update's dump keeps `KEEP`, the owner's backup keeps one. */
export function publish(dir: string, g: Generation, keep: number): void {
  if (!g.name) throw new Error("only a generation can be published");
  const gen = join(dir, g.name);
  if (statSync(g.dump).isDirectory()) for (const f of readdirSync(g.dump)) fsyncPath(join(g.dump, f));
  for (const f of readdirSync(gen)) fsyncPath(join(gen, f));
  fsyncPath(gen);
  fsyncPath(dir);
  // The list first (the previous retained ones behind the new, none dropped yet), then the pointer: a crash between the two leaves a
  // list whose head is not committed, which `retained` discards.
  writeWhole(join(dir, GENERATIONS), `${[g.name, ...retained(dir)].join("\n")}\n`, { mode: 0o600 });
  writeWhole(join(dir, POINTER), `${g.name}\n`, { mode: 0o600 });
  sweep(dir, keep);
}

/** What no reader uses: every generation beyond the newest `keep` (a dump cut short, one evicted, one a crash left unpublished), the
 *  older layout's files when a generation is current, the pointer when they are, and their leftovers. The current generation is
 *  always among the kept. */
export function sweep(dir: string, keep: number): void {
  if (!existsSync(dir)) return;
  const current = generationIn(dir);
  const all = retained(dir);
  const kept = all.slice(0, Math.max(1, keep));
  // Folders first (what frees room on a full disk), then the list: a name whose folder is gone is dropped by `retained` anyway.
  for (const f of readdirSync(dir)) {
    const stale =
      (GEN.test(f) && !kept.includes(f)) ||
      (kept.length > 0 && LEGACY_FILES.includes(f)) ||
      (current !== null && current.name === null && f === POINTER) ||
      (!current?.name && f === GENERATIONS) ||
      [`${LEGACY.dump}.partial`, `${LEGACY.roles}.partial`, `${LEGACY.record}.tmp`, `${POINTER}.tmp`, `${GENERATIONS}.tmp`].includes(f);
    if (stale) rmSync(join(dir, f), { recursive: true, force: true });
  }
  if (current?.name && kept.length !== all.length) writeWhole(join(dir, GENERATIONS), `${kept.join("\n")}\n`, { mode: 0o600 });
}

/** Another folder's dump (a backup being restored), copied in as this folder's newest generation and published. `release`: the
 *  manifest this server runs that dump on, recorded in place of the backup's (a dev build's local image ids are its own host's). */
export function adopt(dir: string, from: Generation, keep: number, release?: CoreManifest): Generation {
  const g = newGeneration(dir);
  try {
    cpSync(from.dump, g.dump, { recursive: true });
    for (const [src, dst] of [[from.roles, g.roles], [from.record, g.record]] as const) if (existsSync(src)) cpSync(src, dst);
    const rec = release ? readRecord(g) : null;
    if (rec) writeWhole(g.record, `${JSON.stringify({ ...rec, from: release })}\n`, { mode: 0o600 });
    publish(dir, g, keep);
  } catch (e) {
    // Left in place once the pointer names it (only the sweep after failed); otherwise never published, so it goes.
    if (generationIn(dir)?.name !== g.name) rmSync(join(dir, g.name ?? ""), { recursive: true, force: true });
    throw e;
  }
  return g;
}
