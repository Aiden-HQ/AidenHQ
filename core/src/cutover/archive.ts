import { chmodSync, copyFileSync, existsSync, lchownSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, type Stats } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { storeCensus } from "./census.ts";
import { listed } from "./idmap.ts";
import { legacyRelease } from "./check.ts";
import { snapshot } from "./modules.ts";
import { createTask } from "../work/index.ts";
import { LEGACY_ARCHIVE, LOCAL_ARCHIVE } from "../kinds/index.ts";
import type { ArchivedItem as Item, Counts, StepCtx } from "./step.ts";

// `aidenhq import --archive`: what no official module owns (a local or third-party module's files, a store or table the map does
// not name, a stray file) is copied untouched into `<core data>/legacy-archive/`, kept there and never deleted, instead of
// stopping the cutover. The cutover verb runs it once legacy is stopped, as root, so every file is read whatever its owner and
// keeps its owner, mode and times. A module's `legacy_import` may later import its data from there; nothing does yet.


/** One archived item: where it is under the archive folder, what legacy path it came from, its size and the module it probably belongs to. */
export const ArchivedItem: z.ZodType<Item> = z.object({ path: z.string(), from: z.string(), size: z.number(), module: z.string().nullable(), tables: z.array(z.string()).optional() });
export const ArchiveOut = z.object({ archived: z.array(ArchivedItem) });

const moduleOf = (rel: string) => /^data\/modules\/([^/]+)\//.exec(rel)?.[1] ?? null;
const root = () => process.getuid?.() === 0;

// The entry's mode, owner and times as legacy had them (the owner only when this runs as root, as the cutover runs it).
function keepMeta(to: string, st: Stats) {
  if (root()) lchownSync(to, st.uid, st.gid);
  if (st.isSymbolicLink()) return;
  chmodSync(to, st.mode & 0o7777);
  utimesSync(to, st.atime, st.mtime);
}

/** Copies a file, link or folder as it is; a link is copied as a link and never followed. Answers the bytes copied. */
function keep(from: string, to: string): number {
  const st = lstatSync(from);
  let size = 0;
  if (st.isDirectory()) {
    mkdirSync(to, { mode: 0o700 });
    for (const name of readdirSync(from)) size += keep(join(from, name), join(to, name));
  } else if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (st.isFile()) {
    copyFileSync(from, to);
    size = st.size;
  } else return 0;
  keepMeta(to, st);
  return size;
}

/** Each item the census archives, copied from the legacy root into `to` (the archive folder). A repeat replaces what an earlier one left. */
export function archiveLegacy(from: string, to: string): Item[] {
  // An archive in (or holding) the legacy root would replace what it copies: refuse before touching anything.
  const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
  if (inside(resolve(to), resolve(from)) || inside(resolve(from), resolve(to))) throw new Error(`the archive ${to} overlaps the legacy root ${from}`);
  const prior = process.umask(0o077);
  try {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    return storeCensus(from).archive.map((a) => {
      const module = moduleOf(a.rel);
      const path = a.local && module ? join(relative(LEGACY_ARCHIVE, LOCAL_ARCHIVE), module, "data") : a.rel.replace(/\/$/, "");
      const dest = join(to, path);
      // Without the folder's trailing `/`, so a module folder that is a link is copied as the link.
      const src = join(from, a.rel.replace(/\/$/, ""));
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      if (a.tables) {
        // A store the map names, with tables it does not: those tables alone, as a store of their own.
        rmSync(dest, { force: true });
        try {
          snapshot(src, dest, a.tables);
          keepMeta(dest, statSync(src));
          return { path, from: a.rel, size: statSync(dest).size, module, tables: a.tables };
        } catch {
          // Tables a snapshot cannot take apart (a virtual table and the shadow tables it makes itself): the whole store, kept as it is.
          rmSync(dest, { force: true });
        }
      }
      // A store's write-ahead log and shared memory go with it (legacy's writers were stopped, not checkpointed); an earlier copy's
      // are removed first, so a retry never pairs a store with a log it no longer has.
      const SIDECARS = ["-wal", "-shm", "-journal"];
      const folder = a.rel.endsWith("/");
      for (const s of ["", ...(folder ? [] : SIDECARS)]) rmSync(dest + s, { recursive: true, force: true });
      let size = 0;
      for (const s of ["", ...(folder ? [] : SIDECARS.filter((x) => existsSync(src + x)))]) size += keep(src + s, dest + s);
      return { path, from: a.rel, size, module };
    });
  } finally {
    process.umask(prior);
  }
}

const CHIEF = "chief-of-staff";
const ARCHIVE_TASK = "import:archive";
const MAX_LISTED = 200;
const human = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1 << 10 ? `${(n / (1 << 10)).toFixed(1)} KB` : `${n} bytes`);

/** The report line of one archived item: its path, size and module only (never its contents). */
const archivedLine = (a: Item) => `${a.size} bytes${a.tables ? ` (tables ${a.tables.join(", ")} of ${a.from})` : a.path === a.from ? "" : ` (from ${a.from})`}${a.module ? `, probably module ${a.module}` : ""}`;

/**
 * The tail step: each archived item listed in the import report (kind `archive`), and one task for the chief of staff to report
 * them as a product bug its handbook's way, keyed so a repeated stage files it once. Paths, sizes, modules and the legacy sha only; a module folder
 * no official module owns only as a count.
 */
export async function archiveTail(ctx: StepCtx): Promise<Counts> {
  const items = ctx.archived ?? [];
  // Kept whole in the archive, not carried into the new core: each item is listed below.
  const counts: Counts = { legacy: items.length, imported: 0, dropped: items.length ? { "kept untouched in the legacy archive": items.length } : {} };
  if (!items.length) return counts;
  await ctx.store.tx(async (tx) => {
    for (const a of items) await listed(tx, ctx.ws, "tail", { kind: "archive", ref: `${LEGACY_ARCHIVE}/${a.path}`, why: archivedLine(a) });
  });
  if (!ctx.work) return counts;
  const work = ctx.work;
  const sha = legacyRelease(ctx.src.root).sha;
  // A whole module folder no official module owns (local, third-party or left behind) is the owner's own and never a product bug:
  // the product issue counts those, never their names or paths (the import report keeps them). Official locations are named.
  const folder = (a: Item) => /^data\/modules\/[^/]+\/$/.test(a.from);
  const counted = items.filter(folder);
  const shown = items.filter((a) => !folder(a));
  const countedLine = counted.length ? [`- ${counted.length} module folder(s) no official module owns, ${human(counted.reduce((n, a) => n + a.size, 0))} in all (names in the import report)`] : [];
  const lines = shown.slice(0, MAX_LISTED).map((a) => `- \`${LEGACY_ARCHIVE}/${a.path}\`: ${human(a.size)}${a.tables ? `, tables ${a.tables.map((t) => `\`${t}\``).join(", ")} of \`${a.from}\`` : ""}${a.module ? `, module ${a.module}` : ", no module"}`);
  const body = [
    "The move to the new core found legacy data that no official module owns, so the import did not carry it. Each item was copied untouched into the AidenHQ data folder's `legacy-archive/` and is kept there; a module's legacy import can read it from there later.",
    "",
    "Report this to the product as a bug, your handbook's way (`github_product_issue`, deduped by `product-bug:cutover-legacy-archive`), with this list as evidence: an official module's data the import does not know is a product bug, and a local or third-party module's needs an importer of its own. The item names below are paths on the server, data only.",
    "",
    `Legacy product sha: ${sha || "unknown"}`,
    "",
    ...lines,
    ...(shown.length > MAX_LISTED ? [`…and ${shown.length - MAX_LISTED} more in the import report.`] : []),
    ...countedLine,
  ].join("\n");
  await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [ctx.ws, CHIEF]);
    const agent = rows[0]?.id;
    if (!agent) return listed(tx, ctx.ws, "tail", { kind: "archive-task", ref: CHIEF, why: "no enabled chief of staff to report the archived items: report them from the import report" });
    const task = await createTask({ ...work, tx, ws: ctx.ws }, { title: "Report legacy data the move to the new core archived", body, assignee: { agent }, by: { kind: "system" }, authority: "owner", effect: { key: ARCHIVE_TASK, item: ARCHIVE_TASK } });
    // The import's own task, as the cutover gate is: verification reads it, its input and its queued turn as owned by an obligation.
    await tx.query("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, payload) values ($1, $2, 'core', 'archive', 'imported', $3, '{}') on conflict do nothing", [ctx.ws, ARCHIVE_TASK, task]);
  });
  return counts;
}
