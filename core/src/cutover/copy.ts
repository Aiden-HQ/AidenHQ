import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { APPS_REGISTRY, GATE_ACCOUNTS } from "./apps.ts";
import { readOnlySqlite, sqliteFiles, stateFiles, withSqlite } from "./legacy.ts";
import { STORE_PREFIXES } from "./map.ts";
import { RUN_DAYS } from "./runs.ts";
import { instanceDir } from "./settings.ts";
import { STORAGE } from "./tasks.ts";
import { LEGACY_VAPID } from "./vault.ts";

// `aidenhq import --stage-copy`: what the import reads, copied out of the legacy checkout by legacy's own user (the held
// kernel runs as another uid and cannot read legacy's private stores). Each SQLite store is a consistent snapshot (`vacuum
// into`, through its WAL), so a store a live writer still holds copies whole. The copy carries legacy's layout, so every
// import step reads it as it would read the checkout.

const DAY = 86_400_000;
/** Files the import steps read by path, relative to the legacy root. */
const FILES = ["data/kernel/auth/auth.secret", "data/applied-product", LEGACY_VAPID, "config/paperclip.yaml", "config/grants/grants.json", "config/modules.json", APPS_REGISTRY, GATE_ACCOUNTS];
/** Folders the import steps read whole: the agents' memory files and Paperclip's attachments. */
const DIRS = ["data/kernel/memory", STORAGE];

/** A store the map drops whole (Paperclip's runtime homes, the scanner's cache) is never read, so never copied. */
const read = (rel: string) => {
  const whole = STORE_PREFIXES.find((p) => rel.startsWith(p.prefix))?.fate;
  return !whole || whole.fate === "module" || whole.fate === "import";
};

function copy(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

type CopyOpts = { from: string; to: string; logsFrom?: string; logsTo?: string; now: Date };

export async function stageCopy(o: CopyOpts): Promise<{ stores: number; files: number; logs: number }> {
  // A copy that lands in (or holds) the checkout would replace legacy's own stores: refuse before touching anything.
  const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
  for (const [a, b] of [[o.to, o.from], [o.from, o.to], ...(o.logsTo && o.logsFrom ? [[o.logsTo, o.logsFrom], [o.logsTo, o.from]] : [])] as const)
    if (inside(resolve(a), resolve(b))) throw new Error(`the copy's destination ${a} overlaps ${b}`);
  // The copy holds legacy's private stores: nothing in it is readable by anyone but its owner (the verb hands it to the kernel).
  process.umask(0o077);
  const out = { stores: 0, files: 0, logs: 0 };
  for (const rel of sqliteFiles(o.from).filter(read)) {
    const to = join(o.to, rel);
    mkdirSync(dirname(to), { recursive: true });
    // A retried copy replaces what an interrupted one left (`vacuum into` refuses an existing file).
    rmSync(to, { force: true });
    const db = readOnlySqlite(join(o.from, rel));
    try {
      db.exec(`vacuum into '${to.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
    out.stores++;
  }
  for (const rel of [...stateFiles(o.from), ...FILES]) {
    if (!existsSync(join(o.from, rel))) continue;
    copy(join(o.from, rel), join(o.to, rel));
    out.files++;
  }
  for (const rel of DIRS) {
    if (!existsSync(join(o.from, rel))) continue;
    cpSync(join(o.from, rel), join(o.to, rel), { recursive: true });
    out.files++;
  }
  // The instance checkout's two files the settings step reads, under the copy's own `instance` folder.
  const instance = instanceDir(o.from);
  if (instance) {
    for (const f of ["instance.yaml", "apps.yaml"]) if (existsSync(join(instance, f))) copy(join(instance, f), join(o.to, "instance", f));
    writeFileSync(join(o.to, ".env"), "AIDENHQ_INSTANCE_DIR=instance\n");
  }
  // The runner log of every job in the run-history window (a day more, so a job at the edge still finds its log). A log
  // already copied at the same size is kept: an earlier stage's copy is reused.
  if (o.logsFrom && o.logsTo) {
    const since = o.now.getTime() - (RUN_DAYS + 1) * DAY;
    const logs = await withSqlite(o.from, ["data/kernel/kernel.db"], async (dbs) => dbs.get("data/kernel/kernel.db")?.rows(z.object({ log: z.string() }), "select log from jobs where at >= ?", since) ?? []);
    mkdirSync(o.logsTo, { recursive: true });
    for (const { log } of logs.filter((l) => l.log)) {
      const from = join(o.logsFrom, basename(log));
      const to = join(o.logsTo, basename(log));
      if (!existsSync(from)) continue;
      if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
      copyFileSync(from, to);
      out.logs++;
    }
  }
  return out;
}
